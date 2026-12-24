import fs from "node:fs";
import path from "node:path";
import { getStates, callService, type HaState } from "./ha";
import { generatorStatus, type GeneratorStatus } from "./generator";
import { haWatchState, notifyAdmins } from "./hawatch";
import { registry } from "./registry";
import { readJsonFile, writeJsonFile } from "./store";

/**
 * Tells a person when something needs them (owner request, 2026-12-23):
 * the generator has an alarm, did not start, is low on fuel, has been left
 * out of Auto, has a weak starter battery or has gone quiet — and the
 * front-door lock's batteries are running down.
 *
 * "Power has dropped, the generator took over" is not here: lib/powerwatch
 * already says that, and lib/hawatch says "the app can't reach the house".
 *
 * Every rule is a condition that is bad, fine, or unknown this tick. A
 * condition must stay bad for its hold before one alert goes out, and it
 * alerts once: no reminders, no stream from a flapping reading. When it is
 * fine again the rule is forgotten (some say so). Unknown changes nothing,
 * so a lost link neither raises nor clears what it cannot see. Levels
 * (fuel, batteries) have a gap between "bad" and "fine" for the same reason.
 *
 * Alerts go to the admins by email and phone (lib/hawatch `notifyAdmins`;
 * the urgent ones as a repeating Pushover emergency alert), the one
 * road that does not need the house, and as a persistent notification in
 * Home Assistant when it answers. Without RESEND_API_KEY the email is a
 * log line only.
 */

export const FUEL_LOW = 25;
export const FUEL_CRITICAL = 15;
export const LOCK_LOW = 20;
export const LOCK_CRITICAL = 10;
/** A level must rise this far above its threshold before the rule re-arms. */
const LEVEL_GAP = 5;
export const STARTER_LOW_V = 11.8;
const STARTER_OK_V = 12.2;

const MIN = 60_000;
export const HOLD = {
  alarm: 0,
  noStart: 3 * MIN,
  notAuto: 10 * MIN,
  starter: 10 * MIN,
  quiet: 15 * MIN,
  level: 0,
};

export interface Condition {
  key: string;
  /** true = bad, false = fine, null = cannot tell this tick. */
  bad: boolean | null;
  holdMs: number;
  subject: string;
  text: string;
  /** Sent when an alerted condition is fine again; omit for no note. */
  cleared?: string;
  /** Worth waking someone: the phone alert repeats until acknowledged. */
  urgent?: boolean;
}

export interface AlertwatchState {
  /** Per rule: when it turned bad, and when its alert went out. */
  rules: Record<string, { badSince: string; alertedAt: string | null }>;
}

export interface Battery {
  /** What a person calls it: "Front Door lock", "Front Door keypad". */
  label: string;
  entityId: string;
  pct: number | null;
}

export interface AlertInput {
  generator: GeneratorStatus;
  /** Since when Home Assistant has not answered (ms); null while it answers. */
  houseDownSince: number | null;
  batteries: Battery[];
}

/** bad below `low`, fine at `low + gap` or above, unknown in between or with no reading. */
function below(value: number | null | undefined, low: number, gap: number): boolean | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (value < low) return true;
  if (value >= low + gap) return false;
  return null;
}

/** The rules, as conditions for this tick. Pure. */
export function conditions(input: AlertInput, now: number): Condition[] {
  const out: Condition[] = [];
  const g = input.generator;
  if (g.configured) {
    const r = g.stale ? null : g.reading;
    const facts = r
      ? [
          r.mode ? `mode ${r.mode}` : null,
          r.state ? r.state : null,
          r.fuelPercent != null ? `fuel ${Math.round(r.fuelPercent)}%` : null,
          r.batteryVolts != null ? `starter battery ${r.batteryVolts.toFixed(1)} V` : null,
        ].filter(Boolean).join(", ")
      : "";
    const reported = facts ? `\n\nThe controller reports: ${facts}.` : "";

    const names = r?.alarms.length ? r.alarms.join(", ") : null;
    out.push({
      key: "gen_alarm",
      bad: r ? r.condition === "alarm" : null,
      holdMs: HOLD.alarm,
      subject: `Home: generator alarm${names ? ` — ${names}` : ""}`,
      text:
        `The generator's controller is in alarm${names ? `: ${names}` : ""}. In alarm it will not run until someone ` +
        `clears the fault at the controller. If the grid is down, the house has no backup.` + reported,
      cleared: "Home: generator alarm cleared",
      urgent: true,
    });

    const down = input.houseDownSince;
    out.push({
      key: "gen_no_start",
      // The controller reports over its own SIM, so its reading is still
      // fresh when the house is dark. An internet fault with the grid up
      // looks the same from here, and the note says so.
      bad: down == null ? false : r ? r.engineRunning === false : null,
      holdMs: HOLD.noStart,
      subject: "Home: can't reach the house, and the generator is not running",
      urgent: true,
      text:
        `The app has not reached the house since ${stamp(down ?? now)}, and the generator's controller, which ` +
        `reports over its own mobile link, says the engine is not running.\n\n` +
        `Either the power is out and the generator did not start, or the power is on and only the house's ` +
        `internet is down. The app cannot tell these apart: the controller does not measure the grid.` + reported,
    });

    out.push({
      key: "gen_fuel_low",
      bad: below(r?.fuelPercent, FUEL_LOW, LEVEL_GAP),
      holdMs: HOLD.level,
      subject: `Home: generator fuel is low (${fmt(r?.fuelPercent)}%)`,
      text: `The generator's tank reads ${fmt(r?.fuelPercent)}%, under ${FUEL_LOW}%. Time to order fuel.` + reported,
    });
    out.push({
      key: "gen_fuel_critical",
      bad: below(r?.fuelPercent, FUEL_CRITICAL, LEVEL_GAP),
      holdMs: HOLD.level,
      subject: `Home: generator fuel is very low (${fmt(r?.fuelPercent)}%)`,
      urgent: true,
      text:
        `The generator's tank reads ${fmt(r?.fuelPercent)}%, under ${FUEL_CRITICAL}%. It may not carry the house ` +
        `through a long power cut.` + reported,
    });

    out.push({
      key: "gen_not_auto",
      bad: r ? r.mode !== null && r.mode !== "auto" && r.engineRunning === false : null,
      holdMs: HOLD.notAuto,
      subject: `Home: the generator is in ${r?.mode === "stop" ? "Stop" : r?.mode ?? "manual"} mode and will not start by itself`,
      text:
        `The generator has been out of Auto with its engine stopped for ${Math.round(HOLD.notAuto / MIN)} minutes. ` +
        `In this mode it will not start in a power cut. Set it back to Auto from the Generator card in the app, ` +
        `or at the controller.` + reported,
      cleared: "Home: the generator is back in Auto",
    });

    out.push({
      key: "gen_starter",
      bad:
        r?.batteryVolts == null ? null
        : r.batteryVolts < STARTER_LOW_V ? true
        : r.batteryVolts >= STARTER_OK_V ? false
        : null,
      holdMs: HOLD.starter,
      subject: `Home: the generator's starter battery is low (${r?.batteryVolts?.toFixed(1) ?? "?"} V)`,
      text:
        `The generator's starter battery reads ${r?.batteryVolts?.toFixed(1) ?? "?"} V, under ${STARTER_LOW_V} V. ` +
        `A weak battery is the usual reason a generator fails to crank.` + reported,
    });

    out.push({
      key: "gen_quiet",
      bad: g.stale,
      holdMs: HOLD.quiet,
      subject: "Home: no reading from the generator's controller",
      text:
        `The app has had no reading from the generator's controller for ${Math.round(HOLD.quiet / MIN)} minutes` +
        (g.reading ? ` (last at ${stamp(Date.parse(g.reading.at))})` : "") +
        `. Until it reports again the app cannot say whether the generator is ready, and its other alerts are blind. ` +
        `Check the controller's mobile link and the Rainbow Scada sign-in (RAINBOW_USER / RAINBOW_PASSWORD).`,
      cleared: "Home: the generator's controller is reporting again",
    });
  }

  for (const b of input.batteries) {
    out.push({
      key: `battery_low:${b.entityId}`,
      bad: below(b.pct, LOCK_LOW + 0.5, LEVEL_GAP),
      holdMs: HOLD.level,
      subject: `Home: ${b.label} battery is low (${fmt(b.pct)}%)`,
      text: `The ${b.label} battery reads ${fmt(b.pct)}%, at or under ${LOCK_LOW}%. Change the batteries soon.`,
    });
    out.push({
      key: `battery_critical:${b.entityId}`,
      bad: below(b.pct, LOCK_CRITICAL + 0.5, LEVEL_GAP),
      holdMs: HOLD.level,
      subject: `Home: ${b.label} battery is nearly flat (${fmt(b.pct)}%)`,
      text:
        `The ${b.label} battery reads ${fmt(b.pct)}%, at or under ${LOCK_CRITICAL}%. Change the batteries now: ` +
        `a flat lock cannot be operated from the app or its keypad.`,
    });
  }
  return out;
}

export interface Outgoing {
  key: string;
  subject: string;
  text: string;
  urgent: boolean;
}

/** Pure decision: which notes go out this tick, and the state after. */
export function evaluateAlerts(
  conds: Condition[],
  st: AlertwatchState,
  now: number,
): { send: Outgoing[]; next: AlertwatchState } {
  const rules = { ...st.rules };
  const send: Outgoing[] = [];
  let changed = false;
  for (const c of conds) {
    const rule = rules[c.key];
    if (c.bad === null) continue;
    if (c.bad) {
      const badSince = rule?.badSince ?? new Date(now).toISOString();
      if (!rule) {
        rules[c.key] = { badSince, alertedAt: null };
        changed = true;
      }
      if (!rules[c.key].alertedAt && now - Date.parse(badSince) >= c.holdMs) {
        rules[c.key] = { badSince, alertedAt: new Date(now).toISOString() };
        send.push({ key: c.key, subject: c.subject, text: c.text, urgent: c.urgent === true });
        changed = true;
      }
    } else if (rule) {
      if (rule.alertedAt && c.cleared) {
        send.push({
          key: c.key,
          subject: c.cleared,
          text: `This follows the alert sent at ${stamp(Date.parse(rule.alertedAt))}. Nothing to do.`,
          urgent: false,
        });
      }
      delete rules[c.key];
      changed = true;
    }
  }
  // A rule whose condition is no longer produced (a battery sensor removed,
  // the generator unconfigured) is dropped silently.
  const live = new Set(conds.map((c) => c.key));
  for (const key of Object.keys(rules)) {
    if (!live.has(key)) {
      delete rules[key];
      changed = true;
    }
  }
  return { send, next: changed ? { rules } : st };
}

// ---- I/O ----------------------------------------------------------------

function storePath(): string {
  if (process.env.ALERTWATCH_PATH) return process.env.ALERTWATCH_PATH;
  if (fs.existsSync("/data")) return "/data/alertwatch.json";
  return path.join(process.cwd(), "alertwatch.json");
}

export function loadAlertwatch(): AlertwatchState {
  return { rules: {}, ...readJsonFile<Partial<AlertwatchState>>(storePath(), {}) };
}

/**
 * Every lock's batteries, from one pass of Home Assistant's states: the
 * lock's own sensor (the map's battery_entity, or a battery_level
 * attribute), and its keypad's, which Yale reports as
 * `sensor.<lock>_keypad_battery`.
 */
export function lockBatteries(
  locks: { label: string; entityId: string; batteryEntity?: string }[],
  states: HaState[],
): Battery[] {
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const pct = (v: unknown) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const out: Battery[] = [];
  for (const lock of locks) {
    const own = lock.batteryEntity ? byId.get(lock.batteryEntity) : undefined;
    out.push({
      label: `${lock.label} lock`,
      entityId: lock.batteryEntity ?? lock.entityId,
      pct: own ? pct(own.state) : pct(byId.get(lock.entityId)?.attributes.battery_level),
    });
    const keypadId = `sensor.${lock.entityId.replace(/^lock\./, "")}_keypad_battery`;
    const keypad = byId.get(keypadId);
    if (keypad) out.push({ label: `${lock.label} keypad`, entityId: keypadId, pct: pct(keypad.state) });
  }
  return out;
}

export interface AlertwatchDeps {
  generator: (now: number) => GeneratorStatus;
  houseDownSince: () => number | null;
  /** null when Home Assistant does not answer: battery rules then see nothing. */
  batteries: () => Promise<Battery[] | null>;
  notify: (subject: string, text: string, urgent: boolean) => Promise<void>;
  notifyHouse: (key: string, title: string, message: string) => Promise<void>;
  load: () => AlertwatchState;
  save: (st: AlertwatchState) => void;
  now: () => number;
}

const defaultDeps: AlertwatchDeps = {
  generator: generatorStatus,
  houseDownSince: () => haWatchState().downSince,
  batteries: async () => {
    const locks = registry().devices.filter((d) => d.kind === "lock");
    if (locks.length === 0) return [];
    try {
      return lockBatteries(locks, await getStates());
    } catch {
      return null;
    }
  },
  notify: (subject, text, urgent) => notifyAdmins(subject, text, "alertwatch", urgent),
  notifyHouse: (key, title, message) =>
    callService("persistent_notification", "create", {
      title, message, notification_id: `smarthome_alert_${key.replace(/[^a-z0-9_]/gi, "_")}`,
    }),
  load: loadAlertwatch,
  save: (st) => writeJsonFile(storePath(), st),
  now: Date.now,
};

let inFlight = false;

/** Scheduler hook, every 30s tick. */
export async function tickAlertwatch(deps: AlertwatchDeps = defaultDeps): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const now = deps.now();
    const batteries = await deps.batteries();
    const st = deps.load();
    let conds = conditions(
      { generator: deps.generator(now), houseDownSince: deps.houseDownSince(), batteries: batteries ?? [] },
      now,
    );
    // Home Assistant silent: the battery rules are unknown, not gone. Keep
    // their state by carrying the existing keys as "cannot tell".
    if (batteries === null) {
      conds = conds.concat(
        Object.keys(st.rules)
          .filter((k) => k.startsWith("battery_"))
          .map((key) => ({ key, bad: null, holdMs: 0, subject: "", text: "" })),
      );
    }
    const { send, next } = evaluateAlerts(conds, st, now);
    if (next !== st) deps.save(next);
    for (const note of send) {
      console.log(`[alertwatch] ${note.key}: ${note.subject}`);
      await deps.notify(note.subject, note.text, note.urgent).catch(logFailure);
      await deps
        .notifyHouse(note.key, note.subject.replace(/^Home: /, "").replace(/^./, (c) => c.toUpperCase()), note.text)
        .catch(() => { /* the house may be the thing that is down */ });
    }
  } finally {
    inFlight = false;
  }
}

function logFailure(err: unknown): void {
  console.error("[alertwatch] notify failed:", err instanceof Error ? err.message : err);
}

function fmt(v: number | null | undefined): string {
  return v == null ? "?" : String(Math.round(v));
}

function stamp(ms: number): string {
  const tz = process.env.APP_TZ;
  try {
    return new Date(ms).toLocaleString("en-GB", { ...(tz ? { timeZone: tz } : {}), hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}
