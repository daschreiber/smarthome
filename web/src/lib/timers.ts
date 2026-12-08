import crypto from "node:crypto";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";
import { getDevice, registry, type Device } from "./registry";
import type { HaState } from "./ha";
import { powerRead } from "./floorLevel";

/**
 * Auto-off timers: "whenever this device turns on, turn it off after N
 * minutes." The trigger is device state, not the clock — the scheduler
 * checks HA's last_changed on every tick, so the countdown starts from the
 * real switch-on moment (wall switch, app, scene, anything) and survives
 * server restarts. If a turn-off command is lost, the rule simply fires
 * again on the next tick until the device is truly off.
 */

export interface TimerRule {
  id: string;
  deviceId: string;
  afterMinutes: number;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
}

function timersPath(): string {
  return process.env.TIMERS_PATH || path.join(process.cwd(), "timers.json");
}

function load(): TimerRule[] {
  return readJsonFile<TimerRule[]>(timersPath(), []);
}

function save(rules: TimerRule[]): void {
  writeJsonFile(timersPath(), rules);
}

export function listTimers(): TimerRule[] {
  return load();
}

export function createTimer(deviceId: string, afterMinutes: number, user: string): TimerRule {
  const device = getDevice(deviceId);
  if (!device || !device.visible) throw new Error("unknown device");
  if (device.kind === "sauna") throw new Error("the sauna manages its own runtime");
  // A bed side's entity is a temperature reading — it's never "on", so an
  // auto-off rule would silently do nothing. Refuse instead of pretending.
  if (device.kind === "bed") throw new Error("the bed manages its own schedule");
  // The sleep sound's entity is virtual (lib/whitenoise): HA has no state
  // for it, so a rule would persist and never fire. Its stop lives in the
  // sleep watcher (lib/sleepwatch) — Codex review, PR #132.
  if (device.kind === "noise") throw new Error("the sleep sound is stopped by Sleep sense, not a timer");
  if (!device.capabilities.includes("on_off")) throw new Error("device has no on/off to time out");
  if (!Number.isFinite(afterMinutes) || afterMinutes < 1 || afterMinutes > 720) {
    throw new Error("afterMinutes must be between 1 and 720");
  }
  const rules = load();
  if (rules.some((r) => r.deviceId === deviceId)) {
    throw new Error("this device already has a timer — delete it first");
  }
  const rule: TimerRule = {
    id: crypto.randomBytes(5).toString("hex"),
    deviceId,
    afterMinutes: Math.round(afterMinutes),
    enabled: true,
    createdBy: user,
    createdAt: new Date().toISOString(),
  };
  save([...rules, rule]);
  return rule;
}

export function deleteTimer(id: string): void {
  const rules = load();
  if (!rules.some((r) => r.id === id)) throw new Error("no such timer");
  save(rules.filter((r) => r.id !== id));
}

export function setTimerEnabled(id: string, enabled: boolean): void {
  const rules = load();
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new Error("no such timer");
  rule.enabled = enabled;
  save(rules);
}

/** Pure: which rules are due to fire, given the current HA states. */
export function dueTimers(
  rules: TimerRule[],
  states: Map<string, HaState>,
  nowMs: number,
): Array<{ rule: TimerRule; device: Device }> {
  const due: Array<{ rule: TimerRule; device: Device }> = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const device = registry().byId.get(rule.deviceId);
    if (!device) continue;
    // A level-driven floor counts from when its level was set, not from the
    // relay's latest burst (lib/floorLevel).
    const power = powerRead(device);
    const st = states.get(power.entityId);
    if (!st || !power.isOn(st.state)) continue;
    const changed = Date.parse(st.last_changed);
    if (!Number.isFinite(changed)) continue;
    if (nowMs - changed >= rule.afterMinutes * 60_000) due.push({ rule, device });
  }
  return due;
}
