import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALERT_AFTER_MS, haWatchState, resetHaWatch, tickHaWatch, type HaWatchDeps } from "../hawatch";

/**
 * One alert per outage, after fifteen minutes, by a road that does not go
 * through Home Assistant; one recovery note on the way back, plus a
 * notification inside the house. Never a stream (2026-12-11).
 */

function harness(start = 1_000_000) {
  let now = start;
  let ok = true;
  const notify = vi.fn(async () => {});
  const notifyHouse = vi.fn(async () => {});
  const deps: HaWatchDeps = {
    probe: async () => (ok ? { ok: true, message: "API running." } : { ok: false, message: "fetch failed: getaddrinfo ENOTFOUND x.ui.nabu.casa" }),
    notify,
    notifyHouse,
    now: () => now,
  };
  return {
    deps,
    notify,
    notifyHouse,
    setOk: (v: boolean) => { ok = v; },
    advance: (ms: number) => { now += ms; },
    tick: () => tickHaWatch(deps),
  };
}

describe("tickHaWatch", () => {
  beforeEach(() => resetHaWatch());

  it("says nothing while the house answers", async () => {
    const h = harness();
    await h.tick();
    expect(h.notify).not.toHaveBeenCalled();
    expect(haWatchState().downSince).toBeNull();
    expect(haWatchState().lastOkAt).toBe(1_000_000);
  });

  it("alerts once after fifteen minutes down, not before, and not again", async () => {
    const h = harness();
    await h.tick();
    h.setOk(false);
    await h.tick(); // the first miss starts the clock
    expect(haWatchState().downSince).toBe(1_000_000);
    for (let i = 0; i < 29; i++) {
      h.advance(30_000);
      await h.tick();
    }
    expect(h.notify).not.toHaveBeenCalled(); // 14.5 min
    h.advance(30_000);
    await h.tick(); // 15 min
    expect(h.notify).toHaveBeenCalledTimes(1);
    const [subject, text] = h.notify.mock.calls[0] as unknown as [string, string];
    expect(subject).toMatch(/can't reach the house \(15 min\)/);
    expect(text).toContain("getaddrinfo ENOTFOUND x.ui.nabu.casa");
    expect(text).toContain("restart Home Assistant");
    for (let i = 0; i < 100; i++) {
      h.advance(30_000);
      await h.tick();
    }
    expect(h.notify).toHaveBeenCalledTimes(1); // an hour later, still one
    expect(haWatchState().alertedAt).toBe(1_000_000 + ALERT_AFTER_MS);
  });

  it("a blip shorter than the threshold never alerts, and leaves no trace", async () => {
    const h = harness();
    h.setOk(false);
    await h.tick();
    h.advance(5 * 60_000);
    await h.tick();
    h.setOk(true);
    await h.tick();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.notifyHouse).not.toHaveBeenCalled();
    expect(haWatchState()).toMatchObject({ downSince: null, alertedAt: null, lastError: null });
  });

  it("on recovery after an alert: one email and one note inside the house, then re-armed", async () => {
    const h = harness();
    h.setOk(false);
    await h.tick();
    h.advance(ALERT_AFTER_MS);
    await h.tick();
    expect(h.notify).toHaveBeenCalledTimes(1);
    h.advance(20 * 60_000);
    h.setOk(true);
    await h.tick();
    expect(h.notify).toHaveBeenCalledTimes(2);
    const [subject, text] = h.notify.mock.calls[1] as unknown as [string, string];
    expect(subject).toMatch(/the house is back \(down 35 min\)/);
    expect(text).toContain("did not run");
    expect(h.notifyHouse).toHaveBeenCalledTimes(1);
    expect((h.notifyHouse.mock.calls[0] as unknown as [string, string])[1]).toContain("35 min");
    // A second outage alerts afresh.
    h.setOk(false);
    await h.tick();
    h.advance(ALERT_AFTER_MS);
    await h.tick();
    expect(h.notify).toHaveBeenCalledTimes(3);
  });

  it("a probe that throws counts as down, with its message", async () => {
    const h = harness();
    h.deps.probe = async () => { throw new Error("boom"); };
    await h.tick();
    expect(haWatchState()).toMatchObject({ downSince: 1_000_000, lastError: "boom" });
  });

  it("a failing notifier never breaks the tick", async () => {
    const h = harness();
    h.notify.mockRejectedValue(new Error("resend down"));
    h.setOk(false);
    await h.tick();
    h.advance(ALERT_AFTER_MS);
    await expect(h.tick()).resolves.toBeUndefined();
  });
});
