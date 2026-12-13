import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BOILER_ENTITIES, loadLoadshed, rememberLevels, restoreLoads, saveLoadshed, shedLoads, shedSummary, shedTargets } from "../loadshed";
import { levelEntityId } from "../floorLevel";
import { callService } from "../ha";
import { executeOnDevice } from "../execute";
import { saunaConfigured, saunaStatus, saunaStop } from "../sauna";

vi.mock("../ha", () => ({ getState: vi.fn(), getStates: vi.fn(), callService: vi.fn() }));
vi.mock("../execute", () => ({ executeOnDevice: vi.fn() }));
vi.mock("../audit", () => ({ audit: vi.fn() }));
vi.mock("../sauna", () => ({ saunaConfigured: vi.fn(), saunaStatus: vi.fn(), saunaStop: vi.fn() }));

/**
 * On the generator the heavy electric heating goes off; with the grid it
 * comes back as it was, except the sauna (owner, 2026-12-13).
 */

const s = (entity_id: string, state: string) => ({ entity_id, state }) as never;
const targets = shedTargets();
const levelZone = targets.find((t) => t.device && levelEntityId(t.device))!;
const selector = levelEntityId(levelZone.device!)!;
const rail = targets.find((t) => t.device?.category === "towel_rail")!;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loadshed-test-"));
  process.env.LOADSHED_PATH = path.join(dir, "loadshed.json");
  vi.mocked(callService).mockReset();
  vi.mocked(executeOnDevice).mockReset();
  vi.mocked(saunaConfigured).mockReturnValue(false);
  vi.mocked(saunaStatus).mockReset();
  vi.mocked(saunaStop).mockReset();
});

describe("the map", () => {
  it("covers every floor zone, both towel rails and both boilers", () => {
    expect(targets.filter((t) => t.device?.category === "floor_heating")).toHaveLength(16);
    expect(targets.filter((t) => t.device?.category === "towel_rail")).toHaveLength(2);
    for (const b of BOILER_ENTITIES) expect(targets.some((t) => t.entityId === b)).toBe(true);
  });
});

describe("shedLoads", () => {
  it("switches off only what is on, and remembers a floor zone's level", async () => {
    const r = await shedLoads([s(selector, "High"), s(rail.entityId, "on"), s(BOILER_ENTITIES[0], "on"), s(BOILER_ENTITIES[1], "off")]);
    expect(r.done).toHaveLength(3);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.id, c.command])).toEqual([[levelZone.id, "turn_off"]]);
    expect(vi.mocked(callService).mock.calls.map(([, svc, data]) => [svc, (data as { entity_id: string }).entity_id]).sort()).toEqual(
      [["turn_off", rail.entityId], ["turn_off", BOILER_ENTITIES[0]]].sort(),
    );
    const st = loadLoadshed();
    expect(st.shed?.find((i) => i.id === levelZone.id)).toMatchObject({ level: "high" });
    expect(st.shed).toHaveLength(3);
  });

  it("stops a sauna that is heating", async () => {
    vi.mocked(saunaConfigured).mockReturnValue(true);
    vi.mocked(saunaStatus).mockResolvedValue({ poweredOn: true } as never);
    const r = await shedLoads([]);
    expect(saunaStop).toHaveBeenCalledTimes(1);
    expect(r.saunaStopped).toBe(true);
    expect(loadLoadshed().shed ?? []).toHaveLength(0);
  });

  it("leaves a sauna that is off alone", async () => {
    vi.mocked(saunaConfigured).mockReturnValue(true);
    vi.mocked(saunaStatus).mockResolvedValue({ poweredOn: false } as never);
    await shedLoads([]);
    expect(saunaStop).not.toHaveBeenCalled();
  });

  it("paused: nothing is touched", async () => {
    saveLoadshed({ enabled: false, shed: null, shedAt: null });
    const r = await shedLoads([s(rail.entityId, "on")]);
    expect(r.done).toEqual([]);
    expect(callService).not.toHaveBeenCalled();
  });

  it("one failure does not stop the rest, and is reported", async () => {
    vi.mocked(callService).mockRejectedValueOnce(new Error("knx down"));
    const r = await shedLoads([s(rail.entityId, "on"), s(BOILER_ENTITIES[0], "on")]);
    expect(r.failed).toHaveLength(1);
    expect(r.done).toHaveLength(1);
    expect(loadLoadshed().shed).toHaveLength(1);
  });
});

describe("a Home Assistant reboot that reset the levels (2026-12-13)", () => {
  it("sheds a zone whose selector reads Off but was Low on grid power, switches its stuck relay off, and restores Low", async () => {
    rememberLevels([s(selector, "Low")]);
    const r = await shedLoads([s(selector, "Off"), s(levelZone.entityId, "on")]);
    expect(r.done).toEqual([levelZone.label]);
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(vi.mocked(callService).mock.calls.map(([, svc, d]) => [svc, (d as { entity_id: string }).entity_id])).toEqual([["turn_off", levelZone.entityId]]);
    expect(loadLoadshed().shed).toEqual([expect.objectContaining({ id: levelZone.id, level: "low" })]);
    vi.mocked(executeOnDevice).mockClear();
    await restoreLoads([s(selector, "Off"), s(levelZone.entityId, "off")]);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([, c]) => c)).toEqual([{ command: "set_heat_level", level: "low" }]);
  });

  it("a relay on with its level at Off and no memory of a level is switched off and not restored", async () => {
    const r = await shedLoads([s(selector, "Off"), s(levelZone.entityId, "on")]);
    expect(r.done[0]).toMatch(/relay was on with its level at Off/);
    expect(loadLoadshed().shed ?? []).toHaveLength(0);
  });

  it("unreadable selectors do not wipe the memory", () => {
    rememberLevels([s(selector, "High")]);
    rememberLevels([s(selector, "unavailable")]);
    expect(loadLoadshed().levels?.[levelZone.id]).toBe("high");
  });
});

describe("restoreLoads", () => {
  it("puts back what was shed, the floor at its level, and forgets it", async () => {
    await shedLoads([s(selector, "Low"), s(rail.entityId, "on")]);
    vi.mocked(callService).mockClear();
    vi.mocked(executeOnDevice).mockClear();
    const r = await restoreLoads([s(selector, "Off"), s(rail.entityId, "off")]);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.id, c])).toEqual([[levelZone.id, { command: "set_heat_level", level: "low" }]]);
    expect(vi.mocked(callService).mock.calls.map(([, svc]) => svc)).toEqual(["turn_on"]);
    expect(r.done).toHaveLength(2);
    expect(loadLoadshed()).toMatchObject({ shed: null, shedAt: null });
  });

  it("leaves alone a floor someone set during the outage", async () => {
    await shedLoads([s(selector, "High")]);
    vi.mocked(executeOnDevice).mockClear();
    const r = await restoreLoads([s(selector, "Low")]);
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(r.done).toEqual([]);
    expect(loadLoadshed().shed).toBeNull();
  });

  it("never starts the sauna", async () => {
    vi.mocked(saunaConfigured).mockReturnValue(true);
    vi.mocked(saunaStatus).mockResolvedValue({ poweredOn: true } as never);
    await shedLoads([]);
    await restoreLoads([]);
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(callService).not.toHaveBeenCalled();
  });

  it("keeps what failed to come back, for the next try", async () => {
    await shedLoads([s(rail.entityId, "on")]);
    vi.mocked(callService).mockRejectedValueOnce(new Error("knx down"));
    const r = await restoreLoads([s(rail.entityId, "off")]);
    expect(r.failed).toHaveLength(1);
    expect(loadLoadshed().shed).toHaveLength(1);
  });
});

describe("shedSummary", () => {
  it("says what went off and that it returns", () => {
    expect(shedSummary("shed", { done: ["A", "B"], failed: [], saunaStopped: true })).toMatch(/Switched off to spare the generator: A, B\..*sauna.*come back on by themselves/);
  });
  it("says so when nothing was on", () => {
    expect(shedSummary("shed", { done: [], failed: [] })).toMatch(/nothing was switched off/);
  });
});
