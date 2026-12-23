import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIRM_GENERATOR_MS, CONFIRM_GRID_MS, _resetPowerwatchForTests, evaluatePower, loadPowerwatch,
  powerStatus, refineSource, savePowerwatch, sourceFromStates, tickPowerwatch, type PowerwatchState,
} from "../powerwatch";

vi.mock("../audit", () => ({ audit: vi.fn() }));

/**
 * Grid or generator (owner, 2026-12-13): on the generator the A/C system is
 * dead, so every CoolMaster line is unavailable while the rest of the house
 * reads normally.
 */

const T0 = Date.parse("2026-12-13T14:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const s = (entity_id: string, state: string) => ({ entity_id, state }) as never;

const GENERATOR = [
  s("climate.l1_101", "unavailable"), s("climate.l1_202", "unavailable"),
  s("climate.ac_heating_a_c_gym", "off"), s("climate.daniel_s_eight_sleep_side_climate", "off"), s("light.x", "on"),
];
const GRID = [s("climate.l1_101", "off"), s("climate.l1_202", "unavailable"), s("climate.ac_heating_a_c_gym", "off")];

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "powerwatch-test-"));
  process.env.POWERWATCH_PATH = path.join(dir, "powerwatch.json");
  _resetPowerwatchForTests();
});

describe("sourceFromStates", () => {
  it("every CoolMaster line unavailable is the generator, whatever the Control4 thermostats say", () => {
    expect(sourceFromStates(GENERATOR)).toBe("generator");
  });
  it("one readable line is the grid", () => {
    expect(sourceFromStates(GRID)).toBe("grid");
  });
  it("no CoolMaster lines at all proves nothing", () => {
    expect(sourceFromStates([s("climate.ac_heating_a_c_gym", "unavailable"), s("light.x", "unavailable")])).toBeNull();
  });
});

const ON_GRID: PowerwatchState = { source: "grid", since: iso(T0 - 86_400_000), pending: null, pendingSince: null };
const ON_GEN: PowerwatchState = { source: "generator", since: iso(T0 - 3_600_000), pending: null, pendingSince: null };

describe("evaluatePower", () => {
  it("a first reading of grid is a baseline once it holds, never news", () => {
    const a = evaluatePower("grid", loadPowerwatch(), T0);
    expect(a.changedTo).toBeNull();
    const b = evaluatePower("grid", a.next, T0 + CONFIRM_GRID_MS);
    expect(b.changedTo).toBeNull();
    expect(b.next).toMatchObject({ source: "grid", since: iso(T0) });
  });

  it("a first reading of generator is reported once it holds", () => {
    const a = evaluatePower("generator", loadPowerwatch(), T0);
    expect(evaluatePower("generator", a.next, T0 + CONFIRM_GENERATOR_MS).changedTo).toBe("generator");
  });

  it("grid → generator only after it has held for CONFIRM_GENERATOR_MS, dated from first sight", () => {
    const a = evaluatePower("generator", ON_GRID, T0);
    expect(a).toMatchObject({ changedTo: null, next: { source: "grid", pending: "generator", pendingSince: iso(T0) } });
    expect(evaluatePower("generator", a.next, T0 + CONFIRM_GENERATOR_MS - 1000).changedTo).toBeNull();
    const c = evaluatePower("generator", a.next, T0 + CONFIRM_GENERATOR_MS);
    expect(c.changedTo).toBe("generator");
    expect(c.next).toEqual({ source: "generator", since: iso(T0), pending: null, pendingSince: null });
  });

  it("a blip that clears (a Home Assistant restart on grid power) is forgotten", () => {
    const a = evaluatePower("generator", ON_GRID, T0);
    const b = evaluatePower("grid", a.next, T0 + 60_000);
    expect(b).toMatchObject({ changedTo: null, next: ON_GRID });
  });

  it("generator → grid after CONFIRM_GRID_MS", () => {
    const a = evaluatePower("grid", ON_GEN, T0);
    expect(evaluatePower("grid", a.next, T0 + CONFIRM_GRID_MS).changedTo).toBe("grid");
  });

  it("unknown holds everything, a pending change included", () => {
    const a = evaluatePower("generator", ON_GRID, T0);
    expect(evaluatePower(null, a.next, T0 + 600_000).next).toBe(a.next);
  });
});

describe("refineSource — the generator's own controller settles the fingerprint", () => {
  it("no fresh reading: the fingerprint alone, with its hold", () => {
    expect(refineSource("generator", true, null)).toEqual({ seen: "generator", sure: false });
    expect(refineSource("grid", true, null)).toEqual({ seen: "grid", sure: false });
    expect(refineSource(null, false, null)).toEqual({ seen: null, sure: false });
  });
  it("engine stopped and Home Assistant answering is the grid, whatever the A/C gateway says", () => {
    expect(refineSource("generator", true, false)).toEqual({ seen: "grid", sure: true });
    expect(refineSource(null, true, false)).toEqual({ seen: "grid", sure: true });
  });
  it("engine stopped and Home Assistant unreachable proves nothing", () => {
    expect(refineSource(null, false, false)).toEqual({ seen: null, sure: false });
  });
  it("engine running and the A/C dead is the generator, at once", () => {
    expect(refineSource("generator", true, true)).toEqual({ seen: "generator", sure: true });
  });
  it("engine running while the A/C has power is a test run: still the grid, nothing hurried", () => {
    expect(refineSource("grid", true, true)).toEqual({ seen: "grid", sure: false });
    expect(refineSource(null, true, true)).toEqual({ seen: null, sure: false });
  });
});

describe("evaluatePower, sure", () => {
  it("changes on first sight, dated then", () => {
    const a = evaluatePower("generator", ON_GRID, T0, true);
    expect(a.changedTo).toBe("generator");
    expect(a.next).toEqual({ source: "generator", since: iso(T0), pending: null, pendingSince: null });
  });
  it("keeps the date of a change already pending", () => {
    const a = evaluatePower("generator", ON_GRID, T0);
    expect(evaluatePower("generator", a.next, T0 + 30_000, true).next.since).toBe(iso(T0));
  });
  it("no change is still no change", () => {
    expect(evaluatePower("grid", ON_GRID, T0, true)).toMatchObject({ changedTo: null, next: ON_GRID });
  });
});

describe("tickPowerwatch", () => {
  const run = async (states: never[] | Error, now: number, engine: boolean | null = null) => {
    const notify = vi.fn(async (_subject: string, _text: string) => {});
    const notifyHouse = vi.fn(async (_title: string, _message: string) => {});
    const shed = vi.fn(async () => ({ done: ["Gym Underfloor heating"], failed: [] }));
    const restore = vi.fn(async () => ({ done: ["Gym Underfloor heating (low)"], failed: [] }));
    const keep = vi.fn(async () => ({}));
    await tickPowerwatch({
      states: async () => { if (states instanceof Error) throw states; return states; },
      notify, notifyHouse, shed, restore, keep, engine: () => engine, now: () => now,
    });
    return { notify, notifyHouse, shed, restore, keep };
  };

  it("tells the admins and the house once on the way down, and once on the way back", async () => {
    savePowerwatch(ON_GRID);
    expect((await run(GENERATOR, T0)).notify).not.toHaveBeenCalled();
    const down = await run(GENERATOR, T0 + CONFIRM_GENERATOR_MS);
    expect(down.notify).toHaveBeenCalledTimes(1);
    expect(down.notify.mock.calls[0][0]).toMatch(/generator/);
    expect(down.notifyHouse).toHaveBeenCalledTimes(1);
    expect(down.shed).toHaveBeenCalledTimes(1);
    expect(down.restore).not.toHaveBeenCalled();
    expect(down.notify.mock.calls[0][1]).toMatch(/Switched off to spare the generator: Gym Underfloor heating/);
    expect(powerStatus()).toEqual({ source: "generator", since: iso(T0) });
    expect((await run(GENERATOR, T0 + 3_600_000)).notify).not.toHaveBeenCalled();

    await run(GRID, T0 + 7_200_000);
    const up = await run(GRID, T0 + 7_200_000 + CONFIRM_GRID_MS);
    expect(up.notify.mock.calls[0][0]).toMatch(/grid/);
    expect(up.notify.mock.calls[0][1]).toMatch(/120 minutes on the generator/);
    expect(up.restore).toHaveBeenCalledTimes(1);
    expect(up.shed).not.toHaveBeenCalled();
    expect(up.notify.mock.calls[0][1]).toMatch(/Switched back on: Gym Underfloor heating \(low\)/);
    expect(powerStatus().source).toBe("grid");
  });

  it("keeps floor levels only while plainly on the grid", async () => {
    savePowerwatch(ON_GRID);
    expect((await run(GRID, T0)).keep).toHaveBeenCalledTimes(1);
    expect((await run(GENERATOR, T0 + 30_000)).keep).not.toHaveBeenCalled(); // in doubt
    savePowerwatch(ON_GEN);
    expect((await run(GENERATOR, T0)).keep).not.toHaveBeenCalled();
    expect((await run(GRID, T0)).keep).not.toHaveBeenCalled(); // not yet confirmed
  });

  it("engine running and the A/C dead: sheds on the first tick, and says the controller settled it", async () => {
    savePowerwatch(ON_GRID);
    const down = await run(GENERATOR, T0, true);
    expect(down.shed).toHaveBeenCalledTimes(1);
    expect(down.notify.mock.calls[0][1]).toMatch(/own controller reports its engine running/);
    expect(powerStatus()).toEqual({ source: "generator", since: iso(T0) });
  });

  it("engine stopped: back on the grid at once, without waiting for the A/C gateway", async () => {
    savePowerwatch(ON_GEN);
    const up = await run(GENERATOR, T0, false);
    expect(up.restore).toHaveBeenCalledTimes(1);
    expect(up.notify.mock.calls[0][0]).toMatch(/grid/);
    expect(up.notify.mock.calls[0][1]).toMatch(/engine has stopped/);
    expect(powerStatus().source).toBe("grid");
  });

  it("a broken A/C gateway on grid power no longer reads as the generator", async () => {
    savePowerwatch(ON_GRID);
    for (const t of [T0, T0 + CONFIRM_GENERATOR_MS, T0 + 2 * CONFIRM_GENERATOR_MS]) {
      const r = await run(GENERATOR, t, false);
      expect(r.shed).not.toHaveBeenCalled();
      expect(r.notify).not.toHaveBeenCalled();
    }
    expect(powerStatus().source).toBe("grid");
  });

  it("a test run on grid power changes nothing", async () => {
    savePowerwatch(ON_GRID);
    const r = await run(GRID, T0, true);
    expect(r.shed).not.toHaveBeenCalled();
    expect(powerStatus().source).toBe("grid");
  });

  it("Home Assistant unreachable: the source is held, nobody is told", async () => {
    savePowerwatch(ON_GEN);
    const r = await run(new Error("fetch failed"), T0);
    expect(r.notify).not.toHaveBeenCalled();
    expect(loadPowerwatch()).toEqual(ON_GEN);
  });

  it("a failed email does not lose the change", async () => {
    savePowerwatch({ ...ON_GRID, pending: "generator", pendingSince: iso(T0) });
    await tickPowerwatch({
      states: async () => GENERATOR,
      notify: async () => { throw new Error("resend down"); },
      notifyHouse: async () => {},
      shed: async () => { throw new Error("shed broke"); }, restore: async () => ({ done: [], failed: [] }), keep: async () => ({}),
      now: () => T0 + CONFIRM_GENERATOR_MS,
    });
    expect(powerStatus().source).toBe("generator");
  });
});
