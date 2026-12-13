import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BOOT_CLUSTER, keepLevels, rememberedLevels, resetByRestart } from "../levelkeeper";
import { levelEntityId } from "../floorLevel";
import { registry } from "../registry";
import { callService } from "../ha";
import { executeOnDevice } from "../execute";

vi.mock("../ha", () => ({ getState: vi.fn(), getStates: vi.fn(), callService: vi.fn(async () => {}) }));
vi.mock("../execute", () => ({ executeOnDevice: vi.fn() }));
vi.mock("../audit", () => ({ audit: vi.fn() }));

/**
 * A Home Assistant restart resets 5th-floor floor levels to Off
 * (2026-12-11, 2026-12-13). The app notes the levels and puts them back.
 */

const levelZones = registry().devices.filter((d) => d.category === "floor_heating" && levelEntityId(d));
const [A, B, C] = levelZones;
const BOOT = "2026-12-13T14:05:15.480Z";
const LATER = "2026-12-13T15:54:02.000Z";

/** Every selector at `Off` with the boot stamp, except the overrides. */
function house(over: Record<string, [string, string]> = {}) {
  return levelZones.map((d) => {
    const [state, last_changed] = over[d.id] ?? ["Off", BOOT];
    return { entity_id: levelEntityId(d)!, state, last_changed } as never;
  });
}

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levelkeeper-test-"));
  process.env.FLOORLEVELS_PATH = path.join(dir, "floorlevels.json");
  vi.mocked(executeOnDevice).mockReset();
  vi.mocked(callService).mockClear();
});

describe("the map", () => {
  it("has enough level zones for a boot stamp to be recognisable", () => {
    expect(levelZones.length).toBeGreaterThanOrEqual(BOOT_CLUSTER);
  });
});

describe("keepLevels", () => {
  it("notes the levels it can read", async () => {
    await keepLevels(house({ [A.id]: ["Low", LATER], [B.id]: ["High", LATER] }));
    expect(rememberedLevels()).toMatchObject({ [A.id]: "low", [B.id]: "high", [C.id]: "off" });
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("puts back a level a restart reset, and keeps its note", async () => {
    await keepLevels(house({ [A.id]: ["Low", LATER] }));
    const r = await keepLevels(house()); // after a restart: everything Off, one stamp
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.id, c])).toEqual([[A.id, { command: "set_heat_level", level: "low" }]]);
    expect(r.restored).toHaveLength(1);
    expect(rememberedLevels()[A.id]).toBe("low");
    expect(vi.mocked(callService).mock.calls[0][1]).toBe("create");
  });

  it("leaves alone a floor a person switched off: its stamp is its own", async () => {
    await keepLevels(house({ [A.id]: ["Low", LATER] }));
    await keepLevels(house({ [A.id]: ["Off", "2026-12-13T16:30:00.000Z"] }));
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(rememberedLevels()[A.id]).toBe("off");
  });

  it("a failed restore keeps the note, so the next tick tries again", async () => {
    await keepLevels(house({ [A.id]: ["Low", LATER] }));
    vi.mocked(executeOnDevice).mockRejectedValueOnce(new Error("HA 500"));
    const r = await keepLevels(house());
    expect(r.failed).toHaveLength(1);
    expect(rememberedLevels()[A.id]).toBe("low");
  });

  it("an unreadable selector keeps its last note", async () => {
    await keepLevels(house({ [A.id]: ["High", LATER] }));
    await keepLevels(house({ [A.id]: ["unavailable", LATER] }));
    expect(rememberedLevels()[A.id]).toBe("high");
  });
});

describe("resetByRestart", () => {
  it("needs the boot stamp to be shared", () => {
    const lone = levelZones.map((d, i) => ({
      entity_id: levelEntityId(d)!, state: "Off", last_changed: new Date(Date.parse(BOOT) + i * 60_000).toISOString(),
    })) as never[];
    expect(resetByRestart(lone, { [A.id]: "low" })).toEqual([]);
    expect(resetByRestart(house(), { [A.id]: "low" }).map((x) => x.device.id)).toEqual([A.id]);
  });
});
