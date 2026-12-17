import { audit } from "./audit";
import { coolmasterEntityId } from "./coolmaster";
import { executeOnDevice } from "./execute";
import { getState } from "./ha";
import { registry, type Device } from "./registry";
import { isRetired } from "./retired";
import { removeDevicesFromScenes } from "./scenes";

/**
 * Keeps retired devices off (see lib/retired). Evaluated on the scheduler's
 * 30s tick: a retired device that reads on, from the app, a wall panel or
 * its own remote, is switched off.
 *
 * - A LEVEL, not an edge, unlike the followers: there is no human choice to
 *   respect here, the owner's standing instruction is that it never runs.
 * - Unknown is not "on": an unreadable or unavailable entity sends nothing.
 * - One command per RESEND_MS per device: broken hardware may never report
 *   off, and that must not become a command every 30 seconds.
 * - No pause switch: un-retiring a device is a code change.
 */

/** How long to wait before sending off again to a device that still reads on. */
export const RESEND_MS = 10 * 60_000;

const IDLE = new Set(["off", "unavailable", "unknown"]);

export function retiredDevices(): Device[] {
  return registry().devices.filter(isRetired);
}

/** Every HA entity that shows whether the device is running. */
function entitiesOf(d: Device): string[] {
  return [d.entityId, ...(d.coolmasterUnits ?? []).map(coolmasterEntityId)];
}

const lastSent = new Map<string, number>();
let pruned = false;
let inFlight = false;

export function _resetRetiredwatchForTests(): void {
  lastSent.clear();
  pruned = false;
  inFlight = false;
}

/** Scheduler hook, every 30s tick. */
export async function tickRetiredwatch(now = Date.now()): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const devices = retiredDevices();
    if (!pruned) {
      // Once per process: stored scenes must not keep steps for a retired device.
      const n = removeDevicesFromScenes(devices.map((d) => d.id));
      if (n) console.log(`[retiredwatch] removed ${n} stored scene step(s) for retired devices`);
      pruned = true;
    }
    for (const d of devices) {
      let running: string | null = null;
      for (const e of entitiesOf(d)) {
        let state: string | undefined;
        try {
          state = (await getState(e))?.state;
        } catch {
          continue; // unreadable proves nothing
        }
        if (state && !IDLE.has(state)) {
          running = `${e} reads ${state}`;
          break;
        }
      }
      if (!running) {
        lastSent.delete(d.id);
        continue;
      }
      const sent = lastSent.get(d.id);
      if (sent != null && now - sent < RESEND_MS) continue;
      lastSent.set(d.id, now);
      const started = Date.now();
      let error: string | undefined;
      try {
        await executeOnDevice(d, { command: "turn_off" });
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      audit({
        ts: new Date().toISOString(), user: "retiredwatch", deviceId: d.id, entityId: d.entityId,
        command: "retired_off", args: { seen: running }, ok: !error, durationMs: Date.now() - started, error,
      });
      console.log(`[retiredwatch] ${d.room} ${d.label}: ${running} → off${error ? ` (failed: ${error})` : ""}`);
    }
  } finally {
    inFlight = false;
  }
}
