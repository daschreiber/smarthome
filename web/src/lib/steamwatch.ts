import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";
import { audit } from "./audit";
import { executeOnDevice } from "./execute";
import { getState, getStates } from "./ha";
import { registry, type Device } from "./registry";
import { roomSensorRows } from "./roomSensors";

/**
 * Shower follower: when the Master Bathroom's humidity jumps, the vent and
 * the mirror (whose light also heats the glass, so it defogs) come on; when
 * the air is back to normal they go off (owner request, 2026-12-13, the day
 * the room sensors went in).
 *
 * A standing house rule like the Gym TV and Sauna followers, evaluated on
 * the scheduler's 30s tick. The trigger is the room sensor (Shelly H&T #4,
 * on batteries, so it reports only when the reading moves).
 *
 * Deliberate semantics:
 * - A RISE, not a level: the rule compares humidity with a slow-moving
 *   baseline of the room's own normal, so a humid week does not read as a
 *   shower and a dry one does not hide one. The baseline is frozen while a
 *   shower is running.
 * - A shower starts only on a FRESH report. A reading left over from hours
 *   ago (the sensor asleep, or its batteries flat) starts nothing.
 * - It switches off only what it switched on, and only if that still reads
 *   on. A mirror or vent someone already had on is theirs and stays on;
 *   one someone switched off mid-shower is not switched back.
 * - It never runs forever: after MAX_RUN_MS it stands down whatever the
 *   sensor says, and waits for the air to clear before it will start again.
 * - Unknown is not "dry": an unreadable sensor changes nothing except that
 *   the time limit still applies.
 * - A pause flipped while HA is being read wins.
 */

export const STEAM_ROOM = "Master Bathroom";
export const MIRROR_ENTITY = "light.knx_switch_master_bathroom_mirror";
export const VENT_ENTITY = "light.knx_switch_master_bathroom_vent";

/** Points of relative humidity above the baseline that mean "someone is showering". */
export const START_RISE = 8;
/** Back within this many points of the baseline: the air has cleared. */
export const END_RISE = 3;
/** A report older than this cannot start anything. */
export const FRESH_MS = 10 * 60_000;
/** The longest one shower may keep the vent and mirror on. */
export const MAX_RUN_MS = 45 * 60_000;
/** After a time-limit stop, if the air never clears, the current level is the new normal. */
export const SPENT_RESET_MS = 3 * 60 * 60_000;
/** How far one new report pulls the baseline towards itself. */
export const BASELINE_PULL = 0.2;

export type SteamPhase = "idle" | "steam" | "spent";

export interface SteamwatchState {
  enabled: boolean;
  phase: SteamPhase;
  /** The room's normal humidity; null = not learned yet. */
  baseline: number | null;
  /** The sensor report the baseline last learned from. */
  lastSeen: string | null;
  /** When the current phase began (steam, spent); null when idle. */
  since: string | null;
  /** Device ids this rule switched on for the current shower. */
  turnedOn: string[];
}

const DEFAULT_STATE: SteamwatchState = {
  enabled: true, phase: "idle", baseline: null, lastSeen: null, since: null, turnedOn: [],
};

function storePath(): string {
  if (process.env.STEAMWATCH_PATH) return process.env.STEAMWATCH_PATH;
  if (fs.existsSync("/data")) return "/data/steamwatch.json";
  return path.join(process.cwd(), "steamwatch.json");
}

export function loadSteamwatch(): SteamwatchState {
  return { ...DEFAULT_STATE, ...readJsonFile<Partial<SteamwatchState>>(storePath(), {}) };
}

export function saveSteamwatch(st: SteamwatchState): void {
  writeJsonFile(storePath(), st);
}

/** The state a pause or a re-enable leaves behind: nothing remembered. */
export function freshSteamwatch(enabled: boolean): SteamwatchState {
  return { ...DEFAULT_STATE, enabled };
}

export function steamDevices(): Device[] {
  return [VENT_ENTITY, MIRROR_ENTITY]
    .map((e) => registry().devices.find((d) => d.entityId === e))
    .filter((d): d is Device => !!d);
}

export function steamSensorId(): string | null {
  return roomSensorRows().find((r) => r.room === STEAM_ROOM)?.id ?? null;
}

/** The follower exists once the room has a sensor and something to switch. */
export function steamwatchAvailable(): boolean {
  return steamSensorId() !== null && steamDevices().length > 0;
}

export interface SteamReading {
  humidity: number | null;
  /** ISO time of the sensor's last report; null when unknown. */
  lastSeen: string | null;
}

export type SteamAction = "start" | "stop" | null;

/** Pure decision; all I/O stays in tickSteamwatch. */
export function evaluateSteam(
  r: SteamReading,
  st: SteamwatchState,
  now: number,
): { action: SteamAction; reason?: string; next: SteamwatchState } {
  const ranFor = st.since ? now - Date.parse(st.since) : 0;
  const nowIso = new Date(now).toISOString();
  const h = r.humidity;

  if (st.phase === "steam") {
    if (h != null && st.baseline != null && h - st.baseline <= END_RISE) {
      return { action: "stop", reason: "air cleared", next: { ...st, phase: "idle", since: null, turnedOn: [], lastSeen: r.lastSeen ?? st.lastSeen } };
    }
    if (ranFor >= MAX_RUN_MS) {
      return { action: "stop", reason: "time limit", next: { ...st, phase: "spent", since: nowIso, turnedOn: [] } };
    }
    return { action: null, next: st };
  }

  if (h == null) return { action: null, next: st };

  if (st.phase === "spent") {
    if (st.baseline != null && h - st.baseline <= END_RISE) {
      return { action: null, next: { ...st, phase: "idle", since: null, lastSeen: r.lastSeen ?? st.lastSeen } };
    }
    if (ranFor >= SPENT_RESET_MS) {
      return { action: null, next: { ...st, phase: "idle", since: null, baseline: h, lastSeen: r.lastSeen ?? st.lastSeen } };
    }
    return { action: null, next: st };
  }

  // idle
  if (st.baseline == null) return { action: null, next: { ...st, baseline: h, lastSeen: r.lastSeen } };
  const seenMs = r.lastSeen ? Date.parse(r.lastSeen) : NaN;
  const fresh = Number.isFinite(seenMs) && now - seenMs <= FRESH_MS;
  if (fresh && h - st.baseline >= START_RISE) {
    return { action: "start", next: { ...st, phase: "steam", since: nowIso, turnedOn: [], lastSeen: r.lastSeen } };
  }
  if (r.lastSeen && r.lastSeen !== st.lastSeen) {
    const baseline = Math.round((st.baseline + BASELINE_PULL * (h - st.baseline)) * 10) / 10;
    return { action: null, next: { ...st, baseline, lastSeen: r.lastSeen } };
  }
  return { action: null, next: st };
}

/** The sensor's entity ids, found once: HA renames them with the device's area. */
let ids: { humidity: string; lastSeen: string | null } | null = null;
export function _resetSteamwatchForTests(): void {
  ids = null;
  inFlight = false;
}

async function readSensor(): Promise<SteamReading> {
  const id = steamSensorId();
  if (!id) return { humidity: null, lastSeen: null };
  if (!ids) {
    const all = await getStates();
    const find = (what: string) =>
      all.find((s) => s.entity_id.startsWith("sensor.") && s.entity_id.endsWith(`shellyhtg3_${id}_${what}`))?.entity_id ?? null;
    const humidity = find("humidity");
    if (!humidity) return { humidity: null, lastSeen: null };
    ids = { humidity, lastSeen: find("last_seen") };
  }
  const h = await getState(ids.humidity);
  if (!h) {
    ids = null; // renamed: look again next tick
    return { humidity: null, lastSeen: null };
  }
  const seen = ids.lastSeen ? await getState(ids.lastSeen) : null;
  const n = Number(h.state);
  const seenIso = seen && Number.isFinite(Date.parse(seen.state)) ? new Date(Date.parse(seen.state)).toISOString() : h.last_updated;
  return { humidity: Number.isFinite(n) ? n : null, lastSeen: seenIso ?? null };
}

let inFlight = false;

/** Scheduler hook, every 30s tick. */
export async function tickSteamwatch(now = Date.now()): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    await tickOnce(now);
  } finally {
    inFlight = false;
  }
}

const same = (a: SteamwatchState, b: SteamwatchState) => JSON.stringify(a) === JSON.stringify(b);

async function tickOnce(now: number): Promise<void> {
  if (!loadSteamwatch().enabled) return;
  const devices = steamDevices();
  if (!devices.length) return;

  let reading: SteamReading = { humidity: null, lastSeen: null };
  try {
    reading = await readSensor();
  } catch {
    // Unreadable proves nothing; the time limit below still applies.
  }

  // Re-read after the await: a pause flipped meanwhile wins.
  const st = loadSteamwatch();
  if (!st.enabled) return;
  const { action, reason, next } = evaluateSteam(reading, st, now);
  // Persist before acting: a crash mid-command must not replay the edge.
  if (!same(next, st)) saveSteamwatch(next);
  if (!action) return;

  const targets = action === "start" ? devices : devices.filter((d) => st.turnedOn.includes(d.id));
  const switched: string[] = [];
  for (const d of targets) {
    let state: string;
    try {
      state = (await getState(d.entityId))?.state ?? "missing";
    } catch {
      state = "unreadable";
    }
    // A pause while the device was read: stop here, leave everything as it is.
    if (!loadSteamwatch().enabled) return;
    // On: only what reads off (what is already on is someone's own).
    // Off: only what still reads on.
    const want = action === "start" ? "off" : "on";
    const started = Date.now();
    if (state !== want) {
      audit({
        ts: new Date().toISOString(), user: "steamwatch", deviceId: d.id, entityId: d.entityId,
        command: action === "start" ? "steam_on" : "steam_off",
        args: { humidity: reading.humidity, baseline: st.baseline, skipped: `reads ${state}` },
        ok: true, durationMs: 0,
      });
      continue;
    }
    let error: string | undefined;
    try {
      await executeOnDevice(d, { command: action === "start" ? "turn_on" : "turn_off" });
      switched.push(d.id);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    audit({
      ts: new Date().toISOString(), user: "steamwatch", deviceId: d.id, entityId: d.entityId,
      command: action === "start" ? "steam_on" : "steam_off",
      args: { humidity: reading.humidity, baseline: st.baseline, ...(reason ? { reason } : {}) },
      ok: !error, durationMs: Date.now() - started, error,
    });
  }
  if (action === "start" && switched.length) {
    const latest = loadSteamwatch();
    if (latest.enabled && latest.phase === "steam") saveSteamwatch({ ...latest, turnedOn: switched });
  }
  console.log(
    `[steamwatch] ${action === "start" ? "shower" : `stop (${reason})`}: humidity ${reading.humidity ?? "?"}, ` +
    `baseline ${st.baseline ?? "?"}, switched ${switched.join(", ") || "nothing"}`,
  );
}
