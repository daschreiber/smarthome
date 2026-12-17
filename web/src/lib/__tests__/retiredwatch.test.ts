import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RESEND_MS, _resetRetiredwatchForTests, retiredDevices, tickRetiredwatch } from "../retiredwatch";
import { RETIRED_ENTITIES, isRetired } from "../retired";
import { buildSceneStates, removeDevicesFromScenes, listScenes } from "../scenes";
import { getState, type HaState } from "../ha";
import { executeOnDevice } from "../execute";
import { audit } from "../audit";

vi.mock("../ha", () => ({ getState: vi.fn(), getStates: vi.fn(), callService: vi.fn() }));
vi.mock("../execute", () => ({ executeOnDevice: vi.fn() }));
vi.mock("../audit", () => ({ audit: vi.fn() }));

/**
 * Retired devices (owner, 2026-12-17): the Sauna room's A/C is broken for
 * good. Nothing switches it on; whenever it reads on, it is switched off.
 */

const C4 = "climate.ac_heating_a_c_sauna";
const UNIT = "climate.l1_103";
const NOW = Date.parse("2026-12-17T08:00:00Z");
const reads = (m: Record<string, string>) =>
  vi.mocked(getState).mockImplementation(async (e: string) =>
    (e in m ? ({ entity_id: e, state: m[e], attributes: {} } as HaState) : null));

beforeEach(() => {
  vi.clearAllMocks();
  _resetRetiredwatchForTests();
  process.env.SCENES_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "retired-")), "scenes.json");
});

describe("retired devices", () => {
  it("is the Sauna room's A/C, found in the registry", () => {
    expect(RETIRED_ENTITIES).toEqual([C4]);
    const [d] = retiredDevices();
    expect(d.room).toBe("Sauna");
    expect(d.kind).toBe("climate");
    expect(isRetired(d)).toBe(true);
  });

  it("switches it off when the thermostat reads on", async () => {
    reads({ [C4]: "cool", [UNIT]: "off" });
    await tickRetiredwatch(NOW);
    expect(executeOnDevice).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeOnDevice).mock.calls[0][1]).toEqual({ command: "turn_off" });
    expect(vi.mocked(audit).mock.calls[0][0]).toMatchObject({ user: "retiredwatch", command: "retired_off", ok: true });
  });

  it("switches it off when only the unit itself reads on", async () => {
    reads({ [C4]: "off", [UNIT]: "fan_only" });
    await tickRetiredwatch(NOW);
    expect(executeOnDevice).toHaveBeenCalledTimes(1);
  });

  it("sends nothing while it is off, unavailable or unreadable", async () => {
    reads({ [C4]: "off", [UNIT]: "unavailable" });
    await tickRetiredwatch(NOW);
    vi.mocked(getState).mockRejectedValue(new Error("fetch failed"));
    await tickRetiredwatch(NOW + 30_000);
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("does not repeat the command every tick while it still reads on", async () => {
    reads({ [C4]: "cool" });
    await tickRetiredwatch(NOW);
    await tickRetiredwatch(NOW + 30_000);
    await tickRetiredwatch(NOW + RESEND_MS - 1);
    expect(executeOnDevice).toHaveBeenCalledTimes(1);
    await tickRetiredwatch(NOW + RESEND_MS);
    expect(executeOnDevice).toHaveBeenCalledTimes(2);
  });

  it("acts at once when it is switched on again after reading off", async () => {
    reads({ [C4]: "cool" });
    await tickRetiredwatch(NOW);
    reads({ [C4]: "off" });
    await tickRetiredwatch(NOW + 30_000);
    reads({ [C4]: "heat" });
    await tickRetiredwatch(NOW + 60_000);
    expect(executeOnDevice).toHaveBeenCalledTimes(2);
  });

  it("removes its steps from stored scenes, once, and leaves the rest", async () => {
    const [d] = retiredDevices();
    fs.writeFileSync(process.env.SCENES_PATH!, JSON.stringify([{
      id: "pre_workout", name: "Pre-workout", room: null, createdBy: "u", createdAt: "x",
      states: [
        { deviceId: d.id, command: { command: "turn_on" } },
        { deviceId: d.id, command: { command: "set_temperature", temperature: 18 } },
        { deviceId: "gym__gym_lights", command: { command: "turn_on" } },
      ],
    }]));
    reads({ [C4]: "off" });
    await tickRetiredwatch(NOW);
    expect(listScenes()[0].states).toEqual([{ deviceId: "gym__gym_lights", command: { command: "turn_on" } }]);
    expect(removeDevicesFromScenes([d.id])).toBe(0);
  });

  it("is never captured into a new scene", () => {
    const [d] = retiredDevices();
    const states = new Map([[d.entityId, { entity_id: d.entityId, state: "cool", attributes: { temperature: 18 } } as unknown as HaState]]);
    expect(buildSceneStates([d], states)).toEqual([]);
  });
});
