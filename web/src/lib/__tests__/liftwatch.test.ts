import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BREAKER_COOLDOWN_MS, BREAKER_EDGES, BREAKER_WINDOW_MS, C4_ROOM_ENTITY, MAX_OFF_ATTEMPTS,
  TV_ENTITY, evaluateTvFollow, liftDownFromState, loadLiftwatch, offAttemptsAllowed, offDevice,
  TV_POWER_SCAN_MS, TV_POWER_FORGET_MS, discoverTvPowerCandidates, discoverTvPowerEntity, pickTvPower,
  resolveTvPowerCandidate, saveLiftwatch, tickLiftwatch, tvDevice, tvOnFromState, tvPowerAfterRead,
  tvPowerDevice, tvTruthEntity, type LiftwatchState,
  WALL_TV_ENTITY, wallTvDevice, wallTvOffOnLower,
} from "../liftwatch";
import { TV_LIFT_ENTITY } from "../sleepwatch";
import { getState, getStates, type HaState } from "../ha";
import { executeOnDevice } from "../execute";

vi.mock("../ha", () => ({ getState: vi.fn(), getStates: vi.fn() }));
vi.mock("../execute", () => ({ executeOnDevice: vi.fn() }));
vi.mock("../audit", () => ({ audit: vi.fn() }));

/**
 * The TV follower's contract (settled 2026-09-04): the ON side is an edge
 * on the TV's Cast receiver (the TV comes on exactly once per lowering; a
 * remote-control off mid-session is never fought); the OFF side is the
 * edge plus a bounded per-stow budget, sent to the TV's own Samsung
 * entity — discovered among HA's states, offered for a pick when several
 * match, pinned by env if wanted — with that entity as the power truth.
 * A circuit breaker takes the follower out of any lift feedback loop.
 * Unknown states hold; the first readable lift state after a restart is
 * a baseline, never an action.
 */

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "liftwatch-test-"));
  process.env.LIFTWATCH_PATH = path.join(dir, "liftwatch.json");
  delete process.env.SLEEPWATCH_LIFT_STATE;
  delete process.env.LIFTWATCH_OFF_ENTITY;
  delete process.env.LIFTWATCH_OFF_ATTEMPTS;
  delete process.env.LIFTWATCH_TV_ENTITY;
});

const NOW = 1_800_000_000_000;
const DOWN: LiftwatchState = { enabled: true, lastDown: true, offAttempts: 0 };
const UP: LiftwatchState = { enabled: true, lastDown: false };
const FRESH: LiftwatchState = { enabled: true, lastDown: null };

describe("edge detection", () => {
  it("up → down commands the TV on; down → up commands it off", () => {
    const on = evaluateTvFollow(true, null, UP, NOW);
    expect(on.action).toBe("tv_on");
    expect(on.next).toMatchObject({ lastDown: true, offAttempts: 0, edges: [NOW] });
    const off = evaluateTvFollow(false, null, DOWN, NOW);
    expect(off.action).toBe("tv_off");
    expect(off.next).toMatchObject({ lastDown: false, offAttempts: 1, edges: [NOW] });
  });

  it("the ON side never re-asserts: TV off by remote with the lift down stays off", () => {
    expect(evaluateTvFollow(true, false, DOWN, NOW).action).toBeNull();
  });

  it("unreadable relay state holds — never an invented edge, even with the TV readable", () => {
    for (const st of [DOWN, UP, FRESH]) {
      const d = evaluateTvFollow(null, true, st, NOW);
      expect(d.action).toBeNull();
      expect(d.next).toEqual(st);
    }
  });

  it("first readable state after a restart is a baseline, not an action", () => {
    const down = evaluateTvFollow(true, true, FRESH, NOW);
    expect(down.action).toBeNull();
    expect(down.next.lastDown).toBe(true);
    // ...and the NEXT movement acts normally.
    expect(evaluateTvFollow(false, true, down.next, NOW + 30_000).action).toBe("tv_off");
    const up = evaluateTvFollow(false, true, FRESH, NOW);
    expect(up.action).toBeNull();
    expect(up.next.lastDown).toBe(false);
  });
});

describe("off enforcement (the 2026-08-30 stranded-on TV)", () => {
  beforeEach(() => { process.env.LIFTWATCH_OFF_ATTEMPTS = String(MAX_OFF_ATTEMPTS); });

  it("by default the off is ONE command per stow — a toggle key is never retried blind", () => {
    delete process.env.LIFTWATCH_OFF_ATTEMPTS;
    expect(offAttemptsAllowed()).toBe(1);
    const edge = evaluateTvFollow(false, true, DOWN, NOW);
    expect(edge.action).toBe("tv_off");
    // Still reads on a tick later: no second command.
    expect(evaluateTvFollow(false, true, edge.next, NOW + 30_000).action).toBeNull();
    // A stranded-on TV after a restart still gets its ONE off (the
    // restart-hole cover survives at a budget of one) — and no second.
    const stranded = evaluateTvFollow(false, true, { ...UP, offAttempts: 0 }, NOW);
    expect(stranded.action).toBe("tv_off");
    expect(evaluateTvFollow(false, true, stranded.next, NOW + 30_000).action).toBeNull();
    // The env re-enables the enforcement, clamped to the ceiling.
    process.env.LIFTWATCH_OFF_ATTEMPTS = "9";
    expect(offAttemptsAllowed()).toBe(MAX_OFF_ATTEMPTS);
    process.env.LIFTWATCH_OFF_ATTEMPTS = "0";
    expect(offAttemptsAllowed()).toBe(1);
  });

  it("a budget spent on another off target does not block the new one (deploy transition)", () => {
    // State left by the Room Off build: stowed, three attempts spent on
    // the Control4 zone, TV still on. The Samsung's own budget is fresh.
    delete process.env.LIFTWATCH_OFF_ATTEMPTS;
    const stale: LiftwatchState = {
      enabled: true, lastDown: false, offAttempts: 3, offVia: C4_ROOM_ENTITY,
    };
    const d = evaluateTvFollow(false, true, stale, NOW);
    expect(d.action).toBe("tv_off");
    expect(d.next).toMatchObject({ offAttempts: 1, offVia: TV_ENTITY });
    // ...and that one is the only one at the default budget.
    expect(evaluateTvFollow(false, true, d.next, NOW + 30_000).action).toBeNull();
  });

  it("a TV still on with the lift up is switched off — no edge required", () => {
    // Baseline re-learned as "up" after a deploy, TV left playing inside
    // the ceiling. The tick after the baseline acts.
    const d = evaluateTvFollow(false, true, { ...UP, offAttempts: 0 }, NOW);
    expect(d.action).toBe("tv_off");
    expect(d.next.offAttempts).toBe(1);
  });

  it("enforcement stops after MAX_OFF_ATTEMPTS, and never fires on TV off/unknown", () => {
    let st: LiftwatchState = { ...DOWN };
    let t = NOW;
    for (let i = 0; i < MAX_OFF_ATTEMPTS; i++) {
      const d = evaluateTvFollow(false, true, st, t);
      expect(d.action).toBe("tv_off");
      st = d.next;
      t += 30_000;
    }
    expect(evaluateTvFollow(false, true, st, t).action).toBeNull();
    expect(evaluateTvFollow(false, false, { ...UP, offAttempts: 0 }, NOW).action).toBeNull();
    expect(evaluateTvFollow(false, null, { ...UP, offAttempts: 0 }, NOW).action).toBeNull();
  });

  it("the next lowering resets the attempt budget", () => {
    const spent: LiftwatchState = { enabled: true, lastDown: false, offAttempts: MAX_OFF_ATTEMPTS };
    const down = evaluateTvFollow(true, null, spent, NOW);
    expect(down.action).toBe("tv_on");
    expect(down.next.offAttempts).toBe(0);
    expect(evaluateTvFollow(false, true, down.next, NOW + 60_000).action).toBe("tv_off");
  });
});

describe("circuit breaker (the 2026-08-30 lift oscillation)", () => {
  /** Alternate the lift `n` times, one edge per tick. */
  const cycle = (st: LiftwatchState, n: number, from: number, stepMs = 30_000) => {
    const actions: string[] = [];
    let t = from;
    for (let i = 0; i < n; i++) {
      const d = evaluateTvFollow(!st.lastDown, true, st, t);
      actions.push(String(d.action));
      st = d.next;
      t += stepMs;
    }
    return { st, actions, t };
  };

  it("a human testing open/close twice is not a fault", () => {
    const { actions, st } = cycle({ ...UP, offAttempts: 0 }, 4, NOW);
    expect(actions).toEqual(["tv_on", "tv_off", "tv_on", "tv_off"]);
    expect(st.breakerUntil).toBeUndefined();
  });

  it("the sixth edge in five minutes trips it: one audit, then silence, tracking continues", () => {
    const r = cycle({ ...UP, offAttempts: 0 }, BREAKER_EDGES, NOW);
    expect(r.actions[BREAKER_EDGES - 1]).toBe("breaker_trip");
    expect(r.st.breakerUntil).toBe(r.t - 30_000 + BREAKER_COOLDOWN_MS);
    // More oscillation while open: no commands, no second trip, but the
    // baseline still follows the relay.
    const more = cycle(r.st, 3, r.t);
    expect(more.actions).toEqual(["null", "null", "null"]);
    expect(more.st.lastDown).toBe(!r.st.lastDown);
    expect(more.st.breakerUntil).toBe(r.st.breakerUntil);
  });

  it("closes by time: after the cooldown a normal edge acts again", () => {
    const r = cycle({ ...UP, offAttempts: 0 }, BREAKER_EDGES, NOW);
    const later = r.st.breakerUntil! + 1_000;
    // Old edges have aged out of the window, so this is an ordinary edge.
    const d = evaluateTvFollow(!r.st.lastDown, true, r.st, later);
    expect(d.action).toBe(r.st.lastDown ? "tv_off" : "tv_on");
    expect(d.next.edges).toEqual([later]);
  });

  it("edges older than the window don't count", () => {
    // Five edges spread over 40 minutes never accumulate to a trip.
    const r = cycle({ ...UP, offAttempts: 0 }, BREAKER_EDGES + 2, NOW, BREAKER_WINDOW_MS + 60_000);
    expect(r.actions).not.toContain("breaker_trip");
    expect(r.st.breakerUntil).toBeUndefined();
  });
});

describe("state mapping", () => {
  it('default household convention: relay "on" = lift down, "off" = stowed', () => {
    expect(liftDownFromState("on")).toBe(true);
    expect(liftDownFromState("off")).toBe(false);
  });

  it("SLEEPWATCH_LIFT_STATE flips the follower and Sleep sense together", () => {
    process.env.SLEEPWATCH_LIFT_STATE = "on";
    expect(liftDownFromState("on")).toBe(false);
    expect(liftDownFromState("off")).toBe(true);
  });

  it("anything but the two real relay states is unknown, not a position", () => {
    for (const s of ["unavailable", "unknown", "", undefined, null]) {
      expect(liftDownFromState(s)).toBeNull();
    }
  });

  it("TV power: powered states are on, off/standby off, the rest unknown", () => {
    for (const s of ["on", "playing", "paused", "idle", "buffering"]) {
      expect(tvOnFromState(s)).toBe(true);
    }
    expect(tvOnFromState("off")).toBe(false);
    expect(tvOnFromState("standby")).toBe(false);
    for (const s of ["unavailable", "unknown", undefined, null]) {
      expect(tvOnFromState(s)).toBeNull();
    }
  });
});

describe("tick", () => {
  beforeEach(() => {
    vi.mocked(getState).mockReset();
    vi.mocked(executeOnDevice).mockReset();
  });

  const states = (lift: string, tv: string) => async (id: string) =>
    ({ state: id === TV_LIFT_ENTITY ? lift : tv }) as never;

  it("a pause flipped while HA was being polled wins — no command, no un-pause", async () => {
    saveLiftwatch({ enabled: true, lastDown: false });
    vi.mocked(getState).mockImplementation(async (id: string) => {
      // The admin pauses (resetting the baseline, exactly as the API route
      // does) while the requests are in flight.
      if (id === TV_LIFT_ENTITY) {
        saveLiftwatch({ enabled: false, lastDown: null });
        return { state: "on" } as never;
      }
      return { state: "off" } as never;
    });
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(loadLiftwatch()).toEqual({ enabled: false, lastDown: null });
  });

  it("lift down → the Samsung's own turn_on (network wake — the path that works)", async () => {
    saveLiftwatch({ enabled: true, lastDown: false });
    vi.mocked(getState).mockImplementation(states("on", "off"));
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: TV_ENTITY }),
      { command: "turn_on" },
    );
    expect(loadLiftwatch()).toMatchObject({ enabled: true, lastDown: true, offAttempts: 0 });
  });

  it("lift up → one Samsung turn_off, the only path proven to reach the TV", async () => {
    saveLiftwatch({ enabled: true, lastDown: true, offAttempts: 0 });
    vi.mocked(getState).mockImplementation(states("off", "on"));
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: TV_ENTITY }),
      { command: "turn_off" },
    );
    expect(loadLiftwatch()).toMatchObject({ enabled: true, lastDown: false, offAttempts: 1 });
    // The TV still reads on next tick: nothing more is sent by default.
    vi.mocked(executeOnDevice).mockClear();
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("with the enforcement re-enabled, a stranded-on TV is cleaned up through the tick", async () => {
    process.env.LIFTWATCH_OFF_ATTEMPTS = "3";
    saveLiftwatch({ enabled: true, lastDown: false, offAttempts: 0 });
    vi.mocked(getState).mockImplementation(states("off", "on"));
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: TV_ENTITY }),
      { command: "turn_off" },
    );
  });

  it("LIFTWATCH_OFF_ENTITY redirects the off (e.g. Control4 Room Off); an unknown entity falls back to the TV", async () => {
    process.env.LIFTWATCH_OFF_ENTITY = C4_ROOM_ENTITY;
    expect(offDevice()?.entityId).toBe(C4_ROOM_ENTITY);
    process.env.LIFTWATCH_OFF_ENTITY = "media_player.does_not_exist";
    expect(offDevice()?.entityId).toBe(TV_ENTITY);
    delete process.env.LIFTWATCH_OFF_ENTITY;
    expect(offDevice()?.entityId).toBe(TV_ENTITY);
  });

  it("an open breaker sends nothing, even on a clean edge", async () => {
    saveLiftwatch({ enabled: true, lastDown: false, breakerUntil: Date.now() + 60_000 });
    vi.mocked(getState).mockImplementation(states("on", "off"));
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
    expect(loadLiftwatch().lastDown).toBe(true);
  });
});

describe("the wall Frame goes off when the lift lowers (owner request 2026-09-25)", () => {
  beforeEach(() => {
    vi.mocked(getState).mockReset();
    vi.mocked(executeOnDevice).mockReset();
  });

  /** Lift, lift TV and wall TV read independently. */
  const states = (lift: string, tv: string, wall: string) => async (id: string) =>
    ({ state: id === TV_LIFT_ENTITY ? lift : id === WALL_TV_ENTITY ? wall : tv }) as never;
  const wallCalls = () =>
    vi.mocked(executeOnDevice).mock.calls.filter(([d]) => d.entityId === WALL_TV_ENTITY);

  it("resolves to the wall TV card in the real entity map — a plain media card, not an art frame", () => {
    const d = wallTvDevice();
    expect(d).toMatchObject({ id: "master_bedroom__wall_tv", entityId: WALL_TV_ENTITY, kind: "media_player" });
    expect(d?.artFrame).toBeFalsy();
  });

  it("lift down with the wall TV on → the lift TV on first, then the wall TV off", async () => {
    saveLiftwatch({ enabled: true, lastDown: false });
    vi.mocked(getState).mockImplementation(states("on", "off", "on"));
    await tickLiftwatch();
    const calls = vi.mocked(executeOnDevice).mock.calls.map(([d, c]) => [d.entityId, c.command]);
    expect(calls).toEqual([[TV_ENTITY, "turn_on"], [WALL_TV_ENTITY, "turn_off"]]);
  });

  it.each(["off", "standby", "unavailable", "unknown"])(
    "a wall TV reading %s gets no command (no blind held power key)",
    async (wall) => {
      saveLiftwatch({ enabled: true, lastDown: false });
      vi.mocked(getState).mockImplementation(states("on", "off", wall));
      await tickLiftwatch();
      expect(executeOnDevice).toHaveBeenCalledTimes(1);
      expect(wallCalls()).toEqual([]);
    },
  );

  it("an unreadable wall TV (HA error) gets no command", async () => {
    saveLiftwatch({ enabled: true, lastDown: false });
    vi.mocked(getState).mockImplementation(async (id: string) => {
      if (id === WALL_TV_ENTITY) throw new Error("HA 502");
      return { state: id === TV_LIFT_ENTITY ? "on" : "off" } as never;
    });
    await tickLiftwatch();
    expect(wallCalls()).toEqual([]);
  });

  it("only the down edge: a lift already down, or going up, never touches the wall TV", async () => {
    saveLiftwatch({ enabled: true, lastDown: true, offAttempts: 0 });
    vi.mocked(getState).mockImplementation(states("on", "on", "on"));
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
    vi.mocked(getState).mockImplementation(states("off", "on", "on"));
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledTimes(1);
    expect(wallCalls()).toEqual([]);
  });

  it("the first reading after a restart is a baseline — no wall command", async () => {
    saveLiftwatch({ enabled: true, lastDown: null });
    vi.mocked(getState).mockImplementation(states("on", "off", "on"));
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("an open breaker sends nothing to the wall TV either", async () => {
    saveLiftwatch({ enabled: true, lastDown: false, breakerUntil: Date.now() + 60_000 });
    vi.mocked(getState).mockImplementation(states("on", "off", "on"));
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("a failed wall off is swallowed (audited), and the lift TV's on already went out", async () => {
    saveLiftwatch({ enabled: true, lastDown: false });
    vi.mocked(getState).mockImplementation(states("on", "off", "on"));
    vi.mocked(executeOnDevice).mockImplementation(async (d) => {
      if (d.entityId === WALL_TV_ENTITY) throw new Error("timeout");
      return undefined as never;
    });
    await expect(tickLiftwatch()).resolves.toBeUndefined();
    expect(vi.mocked(executeOnDevice).mock.calls[0][0].entityId).toBe(TV_ENTITY);
    expect(wallCalls()).toHaveLength(1);
  });

  it("a pause flipped before the wall read wins", async () => {
    saveLiftwatch({ enabled: false, lastDown: null });
    vi.mocked(getState).mockImplementation(states("on", "off", "on"));
    await wallTvOffOnLower();
    expect(executeOnDevice).not.toHaveBeenCalled();
  });
});

const ha = (entity_id: string, name: string, features: number): HaState =>
  ({ entity_id, state: "on", attributes: { friendly_name: name, supported_features: features }, last_updated: "", last_changed: "" });

describe("discovering the TV's own entity", () => {
  const CAST = 152461; // the Cast receiver's bits
  const SAMSUNG = 1 + 8 + 16 + 32 + 256 + 512 + 2048 + 16384; // a samsungtv media_player

  it("finds a Samsung-integration media_player named for this TV, never the Cast receiver or a Control4 zone", () => {
    const states = [
      ha(TV_ENTITY, '55" QLED', CAST),
      ha(C4_ROOM_ENTITY, "Master Bedroom", 23821),
      ha("media_player.lounge", "Lounge", 23821),
      ha("media_player.samsung_55_qled", "[TV] 55\" QLED", SAMSUNG),
    ];
    expect(discoverTvPowerEntity(states)).toBe("media_player.samsung_55_qled");
  });

  it("two 55\" QLEDs (the house has more than one): never guessed — listed for the owner to pick", async () => {
    const states = [
      ha(TV_ENTITY, '55" QLED', CAST),
      ha("media_player.55_qled_2", '55" QLED', SAMSUNG),
      ha("media_player.55_qled_1", '55" QLED 1', SAMSUNG),
    ];
    expect(discoverTvPowerEntity(states)).toBeNull();
    expect(discoverTvPowerCandidates(states).map((c) => c.entityId)).toEqual([
      "media_player.55_qled_1", "media_player.55_qled_2",
    ]);

    // Through the tick: no adoption, candidates remembered, the off still
    // goes to the Cast receiver meanwhile.
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    saveLiftwatch({ enabled: true, lastDown: true, offAttempts: 0 });
    vi.mocked(getStates).mockResolvedValue(states);
    vi.mocked(getState).mockImplementation(async (id: string) =>
      ({ state: id === TV_LIFT_ENTITY ? "off" : "on" }) as never,
    );
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBeUndefined();
    expect(loadLiftwatch().tvPowerCandidates?.map((c) => c.name)).toEqual(['55" QLED 1', '55" QLED']);
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: TV_ENTITY }), { command: "turn_off" },
    );

    // The owner's pick must be one the scan saw; then it is the TV.
    expect(pickTvPower("media_player.some_other_tv")).toBe(false);
    expect(pickTvPower("media_player.55_qled_2")).toBe(true);
    expect(tvTruthEntity()).toBe("media_player.55_qled_2");
    expect(offDevice()?.entityId).toBe("media_player.55_qled_2");
  });

  it("nothing to find without the integration — and never a source-less or unrelated player", () => {
    expect(discoverTvPowerEntity([ha(TV_ENTITY, '55" QLED', CAST)])).toBeNull();
    expect(discoverTvPowerEntity([ha("media_player.den_tv", "Den 55 QLED", 256)])).toBeNull();
    expect(discoverTvPowerEntity([ha("media_player.x", "Samsung Q80 65", SAMSUNG)])).toBeNull();
  });

  it("the owner's own device name — \"Master Bedroom Lift TV\" — is this TV", () => {
    expect(discoverTvPowerEntity([ha("media_player.master_bedroom_lift_tv", "Master Bedroom Lift TV", SAMSUNG)]))
      .toBe("media_player.master_bedroom_lift_tv");
    // ...but not the Control4 zone that merely carries the room's name.
    expect(discoverTvPowerEntity([ha(C4_ROOM_ENTITY, "Master Bedroom", 23821)])).toBeNull();
  });

  it("an entity named by model code (QE55…) is this TV too", () => {
    expect(discoverTvPowerEntity([ha("media_player.samsung_qe55q70datxsq", "Samsung QE55Q70DATXSQ", SAMSUNG)]))
      .toBe("media_player.samsung_qe55q70datxsq");
    expect(discoverTvPowerEntity([ha("media_player.y", "Samsung QE65Q70DATXSQ", SAMSUNG)])).toBeNull();
  });

  it("the tick discovers it, remembers it, and the next off goes there", async () => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    saveLiftwatch({ enabled: true, lastDown: true, offAttempts: 0 });
    vi.mocked(getStates).mockResolvedValue([
      ha(TV_ENTITY, '55" QLED', CAST),
      ha("media_player.samsung_55_qled", "[TV] 55\" QLED", SAMSUNG),
    ]);
    vi.mocked(getState).mockImplementation(async (id: string) =>
      ({ state: id === TV_LIFT_ENTITY ? "off" : "on" }) as never,
    );
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBe("media_player.samsung_55_qled");
    expect(tvTruthEntity()).toBe("media_player.samsung_55_qled");
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "media_player.samsung_55_qled" }),
      { command: "turn_off" },
    );
    // Found once: no further bulk scans.
    vi.mocked(getStates).mockClear();
    await tickLiftwatch();
    expect(getStates).not.toHaveBeenCalled();
  });

  it("scans at most every TV_POWER_SCAN_MS while nothing is found", async () => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    saveLiftwatch({ enabled: true, lastDown: false, tvPowerScanMs: Date.now() - TV_POWER_SCAN_MS / 2 });
    vi.mocked(getStates).mockResolvedValue([]);
    vi.mocked(getState).mockResolvedValue({ state: "off" } as never);
    await tickLiftwatch();
    expect(getStates).not.toHaveBeenCalled();
    saveLiftwatch({ enabled: true, lastDown: false, tvPowerScanMs: Date.now() - TV_POWER_SCAN_MS - 1 });
    await tickLiftwatch();
    expect(getStates).toHaveBeenCalledTimes(1);
    expect(loadLiftwatch().tvPower).toBeUndefined();
  });

  it("a discovered entity HA no longer has is forgotten (fallback to the Cast receiver) — but only after TV_POWER_FORGET_MS", async () => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    saveLiftwatch({ enabled: true, lastDown: false, tvPower: "media_player.samsung_55_qled" });
    vi.mocked(getState).mockImplementation(async (id: string) =>
      (id === TV_LIFT_ENTITY ? { state: "off" } : null) as never,
    );
    // First "not found": HA is booting for all the follower knows — held.
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBe("media_player.samsung_55_qled");
    expect(loadLiftwatch().tvPowerMissingSince).toEqual(expect.any(Number));
    expect(tvTruthEntity()).toBe("media_player.samsung_55_qled");
    // Still not found a quarter of an hour later: gone for good.
    saveLiftwatch({ ...loadLiftwatch(), tvPowerMissingSince: Date.now() - TV_POWER_FORGET_MS - 1 });
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBeUndefined();
    expect(loadLiftwatch().tvPowerLast).toBe("media_player.samsung_55_qled");
    expect(tvTruthEntity()).toBe(TV_ENTITY);
  });
});

describe("the remembered TV survives a Home Assistant restart (2026-12-04)", () => {
  const SAMSUNG = 1 + 8 + 16 + 32 + 256 + 512 + 2048 + 16384;
  const CAST = 152461;
  const KNOWN: LiftwatchState = { enabled: true, lastDown: false, tvPower: "media_player.lift_tv" };

  it("a boot-time 404 starts the clock, never forgets", () => {
    const after = tvPowerAfterRead(KNOWN, false, NOW);
    expect(after.tvPower).toBe("media_player.lift_tv");
    expect(after.tvPowerMissingSince).toBe(NOW);
    // The clock keeps its first reading on later ticks.
    expect(tvPowerAfterRead(after, false, NOW + 60_000).tvPowerMissingSince).toBe(NOW);
  });

  it("the entity coming back clears the clock and the off budget; a failed read (HA unreachable) changes nothing", () => {
    const missing = tvPowerAfterRead(KNOWN, false, NOW);
    expect(tvPowerAfterRead(missing, true, NOW + 30_000)).toEqual({ ...KNOWN, offAttempts: 0 });
    expect(tvPowerAfterRead(missing, null, NOW + 30_000)).toBe(missing);
    expect(tvPowerAfterRead(KNOWN, true, NOW)).toBe(KNOWN);
    // A stow during the absence spent its attempt on an entity HA did not
    // have; the TV never heard it, so the budget is given back.
    const spent = { ...missing, offAttempts: 1, offVia: "media_player.lift_tv" };
    expect(tvPowerAfterRead(spent, true, NOW + 30_000).offAttempts).toBe(0);
  });

  it("a stow while HA still answers 404 does not strand the TV: once the entity is back and reads on, the off is sent (Codex, 2026-12-04)", async () => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    saveLiftwatch({ enabled: true, lastDown: true, offAttempts: 0, tvPower: "media_player.lift_tv" });
    // HA booting: the lift relay reads (stowed), the Samsung entity is 404.
    vi.mocked(getState).mockImplementation(async (id: string) =>
      (id === TV_LIFT_ENTITY ? { state: "off" } : null) as never,
    );
    vi.mocked(executeOnDevice).mockRejectedValueOnce(new Error("service media_player.turn_off failed: HTTP 400"));
    await tickLiftwatch();
    expect(loadLiftwatch()).toMatchObject({ tvPower: "media_player.lift_tv", offAttempts: 1, offVia: "media_player.lift_tv" });
    // Minutes later the entity is back and the TV, up in the ceiling, reads on.
    vi.mocked(executeOnDevice).mockClear();
    vi.mocked(executeOnDevice).mockResolvedValue(undefined as never);
    vi.mocked(getState).mockImplementation(async (id: string) =>
      ({ state: id === TV_LIFT_ENTITY ? "off" : "on" }) as never,
    );
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "media_player.lift_tv" }), { command: "turn_off" },
    );
    expect(loadLiftwatch().tvPowerMissingSince).toBeUndefined();
    // And that was the budget: a TV still reading on gets no second blind toggle.
    vi.mocked(executeOnDevice).mockClear();
    await tickLiftwatch();
    expect(executeOnDevice).not.toHaveBeenCalled();
  });

  it("past the grace the entity is forgotten and kept as tvPowerLast", () => {
    const missing = tvPowerAfterRead(KNOWN, false, NOW);
    const held = tvPowerAfterRead(missing, false, NOW + TV_POWER_FORGET_MS - 1);
    expect(held.tvPower).toBe("media_player.lift_tv");
    const gone = tvPowerAfterRead(missing, false, NOW + TV_POWER_FORGET_MS);
    expect(gone.tvPower).toBeUndefined();
    expect(gone.tvPowerMissingSince).toBeUndefined();
    expect(gone.tvPowerLast).toBe("media_player.lift_tv");
  });

  it("nothing remembered: nothing to do", () => {
    const none: LiftwatchState = { enabled: true, lastDown: false };
    expect(tvPowerAfterRead(none, false, NOW)).toBe(none);
  });

  it("rediscovery with several look-alikes takes back the entity it knew — no pick", () => {
    const candidates = [
      { entityId: "media_player.gym_55_qled_1", name: '55" QLED 1' },
      { entityId: "media_player.lift_tv", name: "Master Bedroom Lift TV" },
    ];
    expect(resolveTvPowerCandidate(candidates, "media_player.lift_tv"))
      .toEqual({ entityId: "media_player.lift_tv", reason: "readopted" });
    // A remembered id that is not among the candidates carries no weight.
    expect(resolveTvPowerCandidate(candidates, "media_player.something_else").reason).toBe("named_lift");
  });

  it("with nothing remembered, the one candidate named for the lift is the owner's label, not a guess", () => {
    const candidates = [
      { entityId: "media_player.gym_55_qled_1", name: '55" QLED 1' },
      { entityId: "media_player.lift_tv", name: "Master Bedroom Lift TV" },
    ];
    expect(resolveTvPowerCandidate(candidates)).toEqual({ entityId: "media_player.lift_tv", reason: "named_lift" });
    // Two lift-named sets, or none: still the owner's call.
    expect(resolveTvPowerCandidate([
      { entityId: "media_player.a", name: "Lift TV A" }, { entityId: "media_player.b", name: "Lift TV B" },
    ]).entityId).toBeNull();
    expect(resolveTvPowerCandidate([
      { entityId: "media_player.a", name: '55" QLED' }, { entityId: "media_player.b", name: '55" QLED 1' },
    ]).entityId).toBeNull();
    expect(resolveTvPowerCandidate([])).toEqual({ entityId: null, reason: null });
    expect(resolveTvPowerCandidate([{ entityId: "media_player.only", name: '55" QLED' }]))
      .toEqual({ entityId: "media_player.only", reason: "unique" });
  });

  it("the whole 2026-12 incident, through the tick: forgotten after a long outage, taken back on the next scan, the off reaches the TV again", async () => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    // The house as it is: the bedroom set and the gym set both match the name.
    const house = [
      ha(TV_ENTITY, '55" QLED', CAST),
      ha("media_player.gym_55_qled_1", '55" QLED 1', SAMSUNG),
      ha("media_player.master_bedroom_master_bedroom_lift_tv", "Master Bedroom Lift TV", SAMSUNG),
    ];
    vi.mocked(getStates).mockResolvedValue(house);
    // HA has answered 404 for the TV for longer than the grace: forgotten.
    saveLiftwatch({
      enabled: true, lastDown: false, tvPower: "media_player.master_bedroom_master_bedroom_lift_tv",
      tvPowerMissingSince: Date.now() - TV_POWER_FORGET_MS - 1, tvPowerScanMs: Date.now(),
    });
    vi.mocked(getState).mockImplementation(async (id: string) =>
      (id === TV_LIFT_ENTITY ? { state: "off" } : null) as never,
    );
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBeUndefined();
    expect(loadLiftwatch().tvPowerLast).toBe("media_player.master_bedroom_master_bedroom_lift_tv");
    // Next scan window: two candidates, but one is the TV it knew.
    saveLiftwatch({ ...loadLiftwatch(), tvPowerScanMs: Date.now() - TV_POWER_SCAN_MS - 1 });
    vi.mocked(getState).mockImplementation(async (id: string) =>
      ({ state: id === TV_LIFT_ENTITY ? "off" : "on" }) as never,
    );
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBe("media_player.master_bedroom_master_bedroom_lift_tv");
    expect(tvTruthEntity()).toBe("media_player.master_bedroom_master_bedroom_lift_tv");
    // The next stow's off goes to the Samsung entity, not the Cast receiver.
    saveLiftwatch({ ...loadLiftwatch(), lastDown: true, offAttempts: 0 });
    vi.mocked(executeOnDevice).mockClear();
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "media_player.master_bedroom_master_bedroom_lift_tv" }),
      { command: "turn_off" },
    );
  });

  it("a state file from before this change (no tvPowerLast) still resolves: the lift-named set is adopted", async () => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
    vi.mocked(getStates).mockResolvedValue([
      ha(TV_ENTITY, '55" QLED', CAST),
      ha("media_player.gym_55_qled_1", '55" QLED 1', SAMSUNG),
      ha("media_player.master_bedroom_master_bedroom_lift_tv", "Master Bedroom Lift TV", SAMSUNG),
    ]);
    saveLiftwatch({
      enabled: true, lastDown: false,
      tvPowerCandidates: [
        { entityId: "media_player.gym_55_qled_1", name: '55" QLED 1' },
        { entityId: "media_player.master_bedroom_master_bedroom_lift_tv", name: "Master Bedroom Lift TV" },
      ],
    });
    vi.mocked(getState).mockResolvedValue({ state: "off" } as never);
    await tickLiftwatch();
    expect(loadLiftwatch().tvPower).toBe("media_player.master_bedroom_master_bedroom_lift_tv");
  });
});

describe("the Samsung TV integration entity (LIFTWATCH_TV_ENTITY)", () => {
  const SAMSUNG = "media_player.samsung_qled_tv";

  beforeEach(() => {
    vi.mocked(getState).mockReset();
    vi.mocked(getStates).mockReset();
    vi.mocked(executeOnDevice).mockReset();
  });

  it("absent: the Cast receiver is both truth and off target", () => {
    expect(tvPowerDevice()).toBeNull();
    expect(tvTruthEntity()).toBe(TV_ENTITY);
    expect(offDevice()?.entityId).toBe(TV_ENTITY);
  });

  it("present but not in the entity map: a synthetic media_player with on_off, and it becomes truth + off", () => {
    process.env.LIFTWATCH_TV_ENTITY = SAMSUNG;
    const dev = tvPowerDevice();
    expect(dev).toMatchObject({ entityId: SAMSUNG, kind: "media_player", room: "Master Bedroom", visible: false });
    expect(dev?.capabilities).toContain("on_off");
    expect(tvTruthEntity()).toBe(SAMSUNG);
    expect(offDevice()?.entityId).toBe(SAMSUNG);
    // An explicit off target still wins.
    process.env.LIFTWATCH_OFF_ENTITY = C4_ROOM_ENTITY;
    expect(offDevice()?.entityId).toBe(C4_ROOM_ENTITY);
  });

  it("lift up → turn_off on the Samsung, with its state as the truth; lift down → the Cast receiver still", async () => {
    process.env.LIFTWATCH_TV_ENTITY = SAMSUNG;
    saveLiftwatch({ enabled: true, lastDown: true, offAttempts: 0 });
    const seen: string[] = [];
    vi.mocked(getState).mockImplementation(async (id: string) => {
      seen.push(id);
      return { state: id === TV_LIFT_ENTITY ? "off" : "on" } as never;
    });
    await tickLiftwatch();
    expect(seen).toContain(SAMSUNG);
    expect(seen).not.toContain(TV_ENTITY);
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: SAMSUNG }),
      { command: "turn_off" },
    );

    vi.mocked(executeOnDevice).mockClear();
    vi.mocked(getState).mockImplementation(async (id: string) =>
      ({ state: id === TV_LIFT_ENTITY ? "on" : "off" }) as never,
    );
    await tickLiftwatch();
    expect(executeOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: TV_ENTITY }),
      { command: "turn_on" },
    );
  });
});

describe("configuration", () => {
  it("state persists and defaults sanely", () => {
    expect(loadLiftwatch()).toEqual({ enabled: true, lastDown: null });
    saveLiftwatch({ enabled: false, lastDown: true, offAttempts: 2 });
    expect(loadLiftwatch()).toEqual({ enabled: false, lastDown: true, offAttempts: 2 });
    fs.writeFileSync(process.env.LIFTWATCH_PATH!, "not json");
    expect(loadLiftwatch()).toEqual({ enabled: true, lastDown: null });
  });

  it("finds the lift's TV and the Control4 room zone in the real entity map", () => {
    const dev = tvDevice();
    expect(dev?.entityId).toBe(TV_ENTITY);
    expect(dev?.room).toBe("Master Bedroom");
    expect(dev?.capabilities).toContain("on_off");
    process.env.LIFTWATCH_OFF_ENTITY = C4_ROOM_ENTITY;
    const room = offDevice();
    expect(room?.entityId).toBe(C4_ROOM_ENTITY);
    expect(room?.room).toBe("Master Bedroom");
    expect(room?.kind).toBe("media_player");
    // Room Off rides the typed command layer: the zone must clear the
    // on_off capability gate.
    expect(room?.capabilities).toContain("on_off");
  });
});
