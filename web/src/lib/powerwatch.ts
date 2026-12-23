import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";
import { audit } from "./audit";
import { callService, getStates, type HaState } from "./ha";
import { notifyAdmins } from "./hawatch";
import { restoreLoads, shedLoads, shedSummary, type ShedResult } from "./loadshed";
import { keepLevels } from "./levelkeeper";
import { engineRunningNow } from "./generator";

/**
 * Grid or generator?
 *
 * The house has a generator that carries most circuits but not the air
 * conditioning. Nothing measures the supply, so the app reads a
 * fingerprint instead (owner, 2026-12-13, during the day's second outage):
 * on the generator the A/C gateway (CoolMaster) is powered and answers,
 * but the A/C system behind it is dead, so every one of its lines
 * (`climate.l1_101` …) is unavailable — while lights, shades and the
 * Control4 thermostats the app's A/C cards use all read normally.
 *
 *   every CoolMaster line unavailable  →  generator
 *   any CoolMaster line readable       →  grid
 *
 * It is an inference, and the wording everywhere says so. A CoolMaster
 * fault on grid power would read the same.
 *
 * - A change must hold before it counts: CONFIRM_GENERATOR_MS on the way
 *   down (a Home Assistant restart leaves the lines unavailable for a
 *   moment on grid power too), CONFIRM_GRID_MS on the way back.
 * - Unknown is not "grid": Home Assistant unreachable, or no CoolMaster
 *   lines in its states at all, holds the last known source.
 * - One note per change, by email to the admins and as a notification
 *   inside Home Assistant. The first reading after a fresh install is a
 *   baseline when it is "grid"; a first reading of "generator" is reported.
 * - The state is kept on the volume, so a deploy during an outage neither
 *   forgets it nor reports it twice.
 *
 * Since 2026-12-23 the generator's own controller can be read
 * (lib/generator, through Datakom's cloud). It knows whether the engine is
 * running; it does not measure the grid or the load, and a weekly test run
 * looks the same to it as an outage. So it does not replace the
 * fingerprint, it settles it (`refineSource`):
 *
 *   engine stopped, Home Assistant answering   →  grid, at once
 *   engine running, fingerprint says generator →  generator, at once
 *   engine running, A/C has power              →  grid (a test run)
 *   no fresh reading                           →  the fingerprint alone
 *
 * "At once" skips the confirmation hold. The first line also ends the two
 * known faults of the fingerprint: a broken A/C gateway on grid power no
 * longer reads as the generator, and the way back no longer waits for Home
 * Assistant to reload the gateway.
 */

export const CONFIRM_GENERATOR_MS = 3 * 60_000;
export const CONFIRM_GRID_MS = 60_000;

export type PowerSource = "grid" | "generator";

export interface PowerwatchState {
  /** The confirmed source; null = never yet known. */
  source: PowerSource | null;
  /** When the confirmed source began (ISO); null when unknown. */
  since: string | null;
  /** A reading that disagrees with `source`, and when it was first seen. */
  pending: PowerSource | null;
  pendingSince: string | null;
}

const DEFAULT_STATE: PowerwatchState = { source: null, since: null, pending: null, pendingSince: null };

function storePath(): string {
  if (process.env.POWERWATCH_PATH) return process.env.POWERWATCH_PATH;
  if (fs.existsSync("/data")) return "/data/powerwatch.json";
  return path.join(process.cwd(), "powerwatch.json");
}

export function loadPowerwatch(): PowerwatchState {
  return { ...DEFAULT_STATE, ...readJsonFile<Partial<PowerwatchState>>(storePath(), {}) };
}

export function savePowerwatch(st: PowerwatchState): void {
  writeJsonFile(storePath(), st);
}

/** What the app shows: the confirmed source and since when. Never throws. */
export function powerStatus(): { source: PowerSource | null; since: string | null } {
  try {
    const st = loadPowerwatch();
    return { source: st.source, since: st.since };
  } catch {
    return { source: null, since: null };
  }
}

/** A CoolMaster line: `climate.l1_101`, `climate.l1_202`, … */
const LINE = /^climate\.l\d+_\d+$/;

/** The fingerprint, read from one pass of HA's states; null proves nothing. */
export function sourceFromStates(states: HaState[]): PowerSource | null {
  const lines = states.filter((s) => LINE.test(s.entity_id));
  if (lines.length === 0) return null;
  return lines.every((s) => s.state === "unavailable") ? "generator" : "grid";
}

/**
 * The fingerprint, settled by the generator's controller where it has a
 * fresh reading. `reachable` = Home Assistant answered this tick, which it
 * can only do if the house has power from somewhere.
 */
export function refineSource(
  seen: PowerSource | null,
  reachable: boolean,
  engineRunning: boolean | null,
): { seen: PowerSource | null; sure: boolean } {
  if (engineRunning === null) return { seen, sure: false };
  if (!engineRunning) return reachable ? { seen: "grid", sure: true } : { seen: null, sure: false };
  return { seen, sure: seen === "generator" };
}

/** Pure decision; all I/O stays in tickPowerwatch. `sure` skips the hold. */
export function evaluatePower(
  seen: PowerSource | null,
  st: PowerwatchState,
  now: number,
  sure = false,
): { changedTo: PowerSource | null; previous: PowerwatchState; next: PowerwatchState } {
  const nowIso = new Date(now).toISOString();
  const none = (next: PowerwatchState) => ({ changedTo: null, previous: st, next });
  if (seen === null) return none(st);
  if (seen === st.source) {
    return none(st.pending ? { ...st, pending: null, pendingSince: null } : st);
  }
  const firstSeen = st.pending === seen && st.pendingSince ? st.pendingSince : nowIso;
  if (!sure) {
    if (st.pending !== seen || !st.pendingSince) {
      return none({ ...st, pending: seen, pendingSince: nowIso });
    }
    const held = now - Date.parse(st.pendingSince);
    if (held < (seen === "generator" ? CONFIRM_GENERATOR_MS : CONFIRM_GRID_MS)) return none(st);
  }
  // Confirmed. The change is dated from when it was first seen.
  const next: PowerwatchState = { source: seen, since: firstSeen, pending: null, pendingSince: null };
  // A first-ever "grid" is a baseline, not news.
  const news = st.source !== null || seen === "generator";
  return { changedTo: news ? seen : null, previous: st, next };
}

export interface PowerwatchDeps {
  states: () => Promise<HaState[]>;
  notify: (subject: string, text: string) => Promise<void>;
  notifyHouse: (title: string, message: string) => Promise<void>;
  /** Heavy heating off on the way down, back on the way up (lib/loadshed). */
  shed: (states: HaState[]) => Promise<ShedResult>;
  restore: (states: HaState[]) => Promise<ShedResult>;
  /** Floor levels kept through a restart (lib/levelkeeper). */
  keep: (states: HaState[]) => Promise<unknown>;
  /** Is the generator's engine running, by a fresh reading? null = no opinion (lib/generator). */
  engine?: (now: number) => boolean | null;
  now: () => number;
}

const defaultDeps: PowerwatchDeps = {
  states: getStates,
  notify: (subject, text) => notifyAdmins(subject, text, "powerwatch"),
  notifyHouse: (title, message) =>
    callService("persistent_notification", "create", { title, message, notification_id: "smarthome_power_source" }),
  shed: shedLoads,
  restore: restoreLoads,
  keep: keepLevels,
  engine: engineRunningNow,
  now: Date.now,
};

let inFlight = false;
export function _resetPowerwatchForTests(): void {
  inFlight = false;
}

/** Scheduler hook, every 30s tick. */
export async function tickPowerwatch(deps: PowerwatchDeps = defaultDeps): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    let fingerprint: PowerSource | null = null;
    let reachable = false;
    let states: HaState[] = [];
    try {
      states = await deps.states();
      reachable = true;
      fingerprint = sourceFromStates(states);
    } catch {
      // Unreachable proves nothing: hold the last known source.
    }
    const st = loadPowerwatch();
    const now = deps.now();
    let engine: boolean | null = null;
    try {
      engine = deps.engine?.(now) ?? null;
    } catch {
      // No opinion: the fingerprint decides alone.
    }
    const { seen, sure } = refineSource(fingerprint, reachable, engine);
    const { changedTo, next } = evaluatePower(seen, st, now, sure);
    if (next !== st) savePowerwatch(next);
    // Plainly on grid power, nothing in doubt, and no change being handled
    // this tick: put back any floor level a restart reset, and note the rest
    // (lib/levelkeeper). On the generator the floors belong to lib/loadshed.
    if (!changedTo && seen === "grid" && next.source === "grid" && !next.pending) {
      try {
        await deps.keep(states);
      } catch (err) {
        console.error("[powerwatch] levelkeeper failed:", err);
      }
    }
    if (!changedTo) return;

    const at = stamp(Date.parse(next.since ?? new Date(now).toISOString()));
    let subject: string;
    let text: string;
    if (changedTo === "generator") {
      subject = "Home: probably running on the generator";
      text =
        `Since about ${at} the air-conditioning system has had no power while the rest of the house is up. ` +
        `That is what the house looks like on the generator, which does not carry the A/C.\n\n` +
        (sure
          ? `The generator's own controller reports its engine running, which settles it.\n\n`
          : `This is read from the A/C gateway, not measured: a fault in the gateway alone would look the same.\n\n`) +
        `While it lasts, A/C commands from the app will do nothing. After a power cut the Control4 controller ` +
        `often comes back on a new address; if the lights are unavailable in the app, see ` +
        `docs/OUTAGE_RECOVERY_RUNBOOK.md in the smarthome repo.`;
    } else {
      const mins = st.since ? Math.round((Date.parse(next.since ?? "") - Date.parse(st.since)) / 60_000) : null;
      subject = "Home: grid power looks restored";
      text =
        (engine === false
          ? `The generator's engine has stopped and the house is up, as of about ${at}`
          : `The air-conditioning system has power again as of about ${at}`) +
        (st.since && mins != null ? `, after roughly ${mins} minute${mins === 1 ? "" : "s"} on the generator (since ${stamp(Date.parse(st.since))})` : "") +
        `.\n\nAnything that was switched off for the outage can go back on. A/C zones return to whatever they were set to.`;
    }
    // Heavy heating off on the way down, back on the way up. A failure here
    // is reported in the note, never allowed to stop it going out.
    try {
      const r = changedTo === "generator" ? await deps.shed(states) : await deps.restore(states);
      const summary = shedSummary(changedTo === "generator" ? "shed" : "restored", r);
      if (summary) text += `\n\n${summary}`;
    } catch (err) {
      text += `\n\nLoad shedding failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    console.log(`[powerwatch] ${st.source ?? "unknown"} → ${changedTo} (since ${next.since})`);
    audit({
      ts: new Date(now).toISOString(), user: "powerwatch", deviceId: "house", entityId: "power_source",
      command: changedTo === "generator" ? "power_generator" : "power_grid",
      args: { was: st.source, since: next.since }, ok: true, durationMs: 0,
    });
    await deps.notify(subject, text).catch(logFailure);
    await deps.notifyHouse(subject.replace(/^Home: /, "").replace(/^./, (c) => c.toUpperCase()), text).catch(logFailure);
  } finally {
    inFlight = false;
  }
}

function logFailure(err: unknown): void {
  console.error("[powerwatch] notify failed:", err instanceof Error ? err.message : err);
}

function stamp(ms: number): string {
  const tz = process.env.APP_TZ;
  try {
    return new Date(ms).toLocaleString("en-GB", { ...(tz ? { timeZone: tz } : {}), hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}
