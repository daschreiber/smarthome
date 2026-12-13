import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";
import { audit } from "./audit";
import { executeOnDevice } from "./execute";
import { callService, type HaState } from "./ha";
import { levelEntityId, levelFromState } from "./floorLevel";
import type { HeatLevel } from "./commandRules";
import { registry, type Device } from "./registry";

/**
 * Keeps the underfloor-heating levels through a Home Assistant restart.
 *
 * The level of each floor zone lives in a Home Assistant selector. On the
 * 5th floor those selectors come back from a restart at Off (seen on
 * 2026-12-11, the 2026.12.2 update, and on 2026-12-13, a power cut): four
 * rooms the owner had set to Low were silently switched to Off, and nobody
 * knew until a guest bathroom was cold. The cause inside Home Assistant is
 * not found. This is the safety net: the app keeps its own note of every
 * zone's level and puts back what a restart took.
 *
 * - While the house is plainly on grid power, each tick notes every
 *   readable level on the app's volume.
 * - A restart is recognised by its fingerprint: Home Assistant stamps every
 *   selector with the same `last_changed` when it boots, where a person
 *   switching one floor off changes that one alone. A zone that reads Off,
 *   was at a level in the note, and carries the boot stamp shared by at
 *   least BOOT_CLUSTER selectors is put back to its level.
 * - A zone someone set to Off is left alone: its stamp is its own, and the
 *   note follows it to Off on the next tick.
 * - Nothing is put back while the house is on the generator; lib/loadshed
 *   owns the floors then, and reads the same note.
 */

/** Selectors sharing one `last_changed` (to BOOT_WINDOW_MS) that make it a boot stamp. */
export const BOOT_CLUSTER = 5;
export const BOOT_WINDOW_MS = 5_000;

interface Store {
  levels: Record<string, HeatLevel>;
}

function storePath(): string {
  if (process.env.FLOORLEVELS_PATH) return process.env.FLOORLEVELS_PATH;
  if (fs.existsSync("/data")) return "/data/floorlevels.json";
  return path.join(process.cwd(), "floorlevels.json");
}

/** Each level zone's level as last noted on grid power, by device id. Never throws. */
export function rememberedLevels(): Record<string, HeatLevel> {
  try {
    return readJsonFile<Partial<Store>>(storePath(), {}).levels ?? {};
  } catch {
    return {};
  }
}

function save(levels: Record<string, HeatLevel>): void {
  writeJsonFile(storePath(), { levels });
}

interface Zone {
  device: Device;
  level: HeatLevel | null;
  changedMs: number;
}

function zones(states: HaState[]): Zone[] {
  const by = new Map(states.map((s) => [s.entity_id, s]));
  const out: Zone[] = [];
  for (const device of registry().devices) {
    const selector = device.category === "floor_heating" ? levelEntityId(device) : null;
    if (!selector) continue;
    const s = by.get(selector);
    out.push({ device, level: levelFromState(s?.state), changedMs: s ? Date.parse(s.last_changed) : NaN });
  }
  return out;
}

/** Zones a restart reset: Off now, at a level in the note, carrying the boot stamp. */
export function resetByRestart(states: HaState[], noted = rememberedLevels()): { device: Device; level: HeatLevel }[] {
  const all = zones(states);
  const stamps = all.map((z) => z.changedMs).filter(Number.isFinite);
  const isBootStamp = (ms: number) =>
    Number.isFinite(ms) && stamps.filter((o) => Math.abs(o - ms) <= BOOT_WINDOW_MS).length >= BOOT_CLUSTER;
  return all.flatMap((z) => {
    const was = noted[z.device.id];
    return z.level === "off" && was && was !== "off" && isBootStamp(z.changedMs) ? [{ device: z.device, level: was }] : [];
  });
}

export interface KeepResult {
  restored: string[];
  failed: string[];
}

/**
 * One pass, called only while the house is plainly on grid power: put back
 * what a restart reset, then note every other readable level.
 */
export async function keepLevels(states: HaState[]): Promise<KeepResult> {
  const noted = rememberedLevels();
  const result: KeepResult = { restored: [], failed: [] };
  const held = new Set<string>();

  for (const { device, level } of resetByRestart(states, noted)) {
    held.add(device.id); // whatever happens, do not note this zone's Off
    const started = Date.now();
    let error: string | undefined;
    try {
      await executeOnDevice(device, { command: "set_heat_level", level });
      result.restored.push(`${device.room} (${level})`);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      result.failed.push(`${device.room} (${error})`);
    }
    audit({
      ts: new Date().toISOString(), user: "levelkeeper", deviceId: device.id, entityId: device.entityId,
      command: "restore_heat_level", args: { level, reason: "reset by a Home Assistant restart" },
      ok: !error, durationMs: Date.now() - started, error,
    });
  }

  // Merge, never replace: an unreadable selector keeps its last note.
  const next = { ...noted };
  for (const z of zones(states)) if (z.level && !held.has(z.device.id)) next[z.device.id] = z.level;
  if (JSON.stringify(next) !== JSON.stringify(noted)) save(next);

  if (result.restored.length) {
    console.log(`[levelkeeper] put back after a restart: ${result.restored.join(", ")}`);
    await callService("persistent_notification", "create", {
      title: "Floor heating levels put back after a restart",
      message:
        `Home Assistant restarted and reset these floors to Off; the house app set them back: ${result.restored.join(", ")}.` +
        (result.failed.length ? ` Failed: ${result.failed.join("; ")}.` : ""),
      notification_id: "smarthome_floor_levels",
    }).catch((err) => console.error("[levelkeeper] notify failed:", err instanceof Error ? err.message : err));
  }
  return result;
}
