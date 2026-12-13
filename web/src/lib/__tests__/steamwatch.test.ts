import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  END_RISE, FRESH_MS, MAX_RUN_MS, MIRROR_ENTITY, SPENT_RESET_MS, START_RISE, VENT_ENTITY,
  _resetSteamwatchForTests, evaluateSteam, freshSteamwatch, loadSteamwatch, saveSteamwatch,
  steamDevices, steamSensorId, steamwatchAvailable, tickSteamwatch, type SteamwatchState,
} from "../steamwatch";
import { getState, getStates } from "../ha";
import { executeOnDevice } from "../execute";
import { audit } from "../audit";

vi.mock("../ha", () => ({ getState: vi.fn(), getStates: vi.fn(), callService: vi.fn() }));
vi.mock("../execute", () => ({ executeOnDevice: vi.fn() }));
vi.mock("../audit", () => ({ audit: vi.fn() }));

/**
 * Shower follower (owner, 2026-12-13): the Master Bathroom's humidity jumps →
 * vent and mirror defog on; back to normal → off, only what it switched on.
 */

const NOW = Date.parse("2026-12-13T18:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const HUM = "sensor.master_bathroom_shellyhtg3_9070695ae30c_humidity";
const SEEN = "sensor.master_bathroom_shellyhtg3_9070695ae30c_last_seen";

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steamwatch-test-"));
  process.env.STEAMWATCH_PATH = path.join(dir, "steamwatch.json");
  _resetSteamwatchForTests();
  vi.mocked(getState).mockReset();
  vi.mocked(getStates).mockReset();
  vi.mocked(executeOnDevice).mockReset();
  vi.mocked(audit).mockClear();
});

const IDLE: SteamwatchState = { ...freshSteamwatch(true), baseline: 50, lastSeen: iso(NOW - 3_600_000) };
const STEAM: SteamwatchState = { ...IDLE, phase: "steam", since: iso(NOW - 5 * 60_000), turnedOn: ["a"] };

describe("the map", () => {
  it("has the room's sensor, vent and mirror", () => {
    expect(steamSensorId()).toBe("9070695ae30c");
    expect(steamDevices().map((d) => d.entityId)).toEqual([VENT_ENTITY, MIRROR_ENTITY]);
    expect(steamwatchAvailable()).toBe(true);
  });
});

describe("evaluateSteam", () => {
  it("the first reading is a baseline, never an action", () => {
    const r = evaluateSteam({ humidity: 80, lastSeen: iso(NOW) }, freshSteamwatch(true), NOW);
    expect(r.action).toBeNull();
    expect(r.next.baseline).toBe(80);
  });

  it("starts on a fresh rise of START_RISE over the baseline", () => {
    const r = evaluateSteam({ humidity: 50 + START_RISE, lastSeen: iso(NOW - 60_000) }, IDLE, NOW);
    expect(r.action).toBe("start");
    expect(r.next).toMatchObject({ phase: "steam", baseline: 50, since: iso(NOW) });
  });

  it("a stale high reading starts nothing", () => {
    const r = evaluateSteam({ humidity: 90, lastSeen: iso(NOW - FRESH_MS - 1000) }, { ...IDLE, lastSeen: iso(NOW - FRESH_MS - 1000) }, NOW);
    expect(r.action).toBeNull();
    expect(r.next.phase).toBe("idle");
  });

  it("a small move only nudges the baseline, once per report", () => {
    const seen = iso(NOW - 60_000);
    const r = evaluateSteam({ humidity: 55, lastSeen: seen }, IDLE, NOW);
    expect(r.action).toBeNull();
    expect(r.next.baseline).toBe(51);
    expect(evaluateSteam({ humidity: 55, lastSeen: seen }, r.next, NOW).next).toBe(r.next);
  });

  it("stops when the air is back within END_RISE, and keeps the baseline", () => {
    const r = evaluateSteam({ humidity: 50 + END_RISE, lastSeen: iso(NOW) }, STEAM, NOW);
    expect(r).toMatchObject({ action: "stop", reason: "air cleared" });
    expect(r.next).toMatchObject({ phase: "idle", baseline: 50, turnedOn: [] });
  });

  it("holds while still steamy, and does not learn from the steam", () => {
    const r = evaluateSteam({ humidity: 75, lastSeen: iso(NOW) }, STEAM, NOW);
    expect(r.action).toBeNull();
    expect(r.next).toBe(STEAM);
  });

  it("stands down at the time limit even with the sensor silent", () => {
    const long = { ...STEAM, since: iso(NOW - MAX_RUN_MS) };
    const r = evaluateSteam({ humidity: null, lastSeen: null }, long, NOW);
    expect(r).toMatchObject({ action: "stop", reason: "time limit" });
    expect(r.next.phase).toBe("spent");
  });

  it("after a time-limit stop it will not start again until the air clears", () => {
    const spent: SteamwatchState = { ...IDLE, phase: "spent", since: iso(NOW - 60_000) };
    expect(evaluateSteam({ humidity: 80, lastSeen: iso(NOW) }, spent, NOW)).toMatchObject({ action: null, next: { phase: "spent" } });
    expect(evaluateSteam({ humidity: 52, lastSeen: iso(NOW) }, spent, NOW).next.phase).toBe("idle");
  });

  it("air that never clears becomes the new normal after SPENT_RESET_MS", () => {
    const spent: SteamwatchState = { ...IDLE, phase: "spent", since: iso(NOW - SPENT_RESET_MS) };
    expect(evaluateSteam({ humidity: 70, lastSeen: iso(NOW) }, spent, NOW).next).toMatchObject({ phase: "idle", baseline: 70 });
  });

  it("an unreadable sensor changes nothing when idle", () => {
    expect(evaluateSteam({ humidity: null, lastSeen: null }, IDLE, NOW).next).toBe(IDLE);
  });
});

/** HA as the tick sees it: the sensor, and each switch's state. */
function house(humidity: string, seen: string, sw: Record<string, string>) {
  vi.mocked(getStates).mockResolvedValue([{ entity_id: HUM }, { entity_id: SEEN }] as never);
  vi.mocked(getState).mockImplementation(async (id: string) => {
    if (id === HUM) return { state: humidity, last_updated: seen } as never;
    if (id === SEEN) return { state: seen } as never;
    return { state: sw[id] ?? "off" } as never;
  });
}

describe("tickSteamwatch", () => {
  it("a shower switches on the vent and the mirror, and remembers both", async () => {
    saveSteamwatch(IDLE);
    house("72", iso(NOW - 30_000), {});
    await tickSteamwatch(NOW);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.entityId, c.command])).toEqual([
      [VENT_ENTITY, "turn_on"], [MIRROR_ENTITY, "turn_on"],
    ]);
    expect(loadSteamwatch()).toMatchObject({ phase: "steam", turnedOn: steamDevices().map((d) => d.id) });
  });

  it("leaves alone a mirror that was already on, at the start and at the end", async () => {
    saveSteamwatch(IDLE);
    house("72", iso(NOW - 30_000), { [MIRROR_ENTITY]: "on" });
    await tickSteamwatch(NOW);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d]) => d.entityId)).toEqual([VENT_ENTITY]);
    vi.mocked(executeOnDevice).mockClear();
    house("51", iso(NOW + 600_000), { [MIRROR_ENTITY]: "on", [VENT_ENTITY]: "on" });
    await tickSteamwatch(NOW + 600_000);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.entityId, c.command])).toEqual([[VENT_ENTITY, "turn_off"]]);
    expect(loadSteamwatch()).toMatchObject({ phase: "idle", turnedOn: [] });
  });

  it("does not switch off a vent someone already switched off", async () => {
    saveSteamwatch({ ...STEAM, turnedOn: steamDevices().map((d) => d.id) });
    house("50", iso(NOW), { [VENT_ENTITY]: "off", [MIRROR_ENTITY]: "on" });
    await tickSteamwatch(NOW);
    expect(vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.entityId, c.command])).toEqual([[MIRROR_ENTITY, "turn_off"]]);
  });

  it("paused: reads nothing, sends nothing", async () => {
    saveSteamwatch({ ...IDLE, enabled: false });
    house("90", iso(NOW), {});
    await tickSteamwatch(NOW);
    expect(getState).not.toHaveBeenCalled();
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("Home Assistant unreachable: nothing happens, nothing is forgotten", async () => {
    saveSteamwatch(IDLE);
    vi.mocked(getStates).mockRejectedValue(new Error("fetch failed"));
    await tickSteamwatch(NOW);
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(loadSteamwatch()).toEqual(IDLE);
  });
});
