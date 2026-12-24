import { haHealth } from "./ha";
import { emailConfigured, sendEmail } from "./email";
import { pushConfigured, sendPush } from "./push";
import { listUsers } from "./users";
import { callService } from "./ha";

/**
 * Says so when the app has lost Home Assistant.
 *
 * On 2026-12-11 the app's server could not reach the house from 03:12 to
 * 08:43 house time. Every tick logged "fetch failed", the dawn blinds
 * stayed down, the Frames ignored Day mode — and the first anyone knew was
 * the blinds. Nothing in the app had a way to say "I can't reach the
 * house" to a person, because every message it sends goes THROUGH Home
 * Assistant (COMMISSIONING_LOG 2026-12-11).
 *
 * This watcher runs on the scheduler's 30 s tick and asks Home Assistant's
 * cheapest endpoint (`GET /api/`) whether it is there. After
 * `ALERT_AFTER_MS` of unbroken failure it sends ONE alert by the only road
 * that does not need the house — email through Resend, to every admin —
 * and when the house answers again it sends one recovery note the same
 * way plus a persistent notification inside Home Assistant, where the
 * outage will be invisible to anyone looking at the house itself.
 *
 * One alert per outage: a flapping link gets a note on the way down and
 * one on the way up, never a stream. The state is in memory on purpose —
 * a restart while the house is down starts the clock again, which is
 * fifteen minutes of silence, not a lost alert.
 */

export const ALERT_AFTER_MS = 15 * 60_000;

export interface HaWatchState {
  /** When the current run of failures began; null while the house answers. */
  downSince: number | null;
  /** The reason the last probe gave, for /api/health and the alert text. */
  lastError: string | null;
  /** When the outage alert went out; null until it has. */
  alertedAt: number | null;
  /** When the house last answered. */
  lastOkAt: number | null;
}

let state: HaWatchState = { downSince: null, lastError: null, alertedAt: null, lastOkAt: null };

export function haWatchState(): HaWatchState {
  return { ...state };
}

/** Test seam. */
export function resetHaWatch(): void {
  state = { downSince: null, lastError: null, alertedAt: null, lastOkAt: null };
}

export interface HaWatchDeps {
  probe: () => Promise<{ ok: boolean; message: string }>;
  notify: (subject: string, text: string) => Promise<void>;
  /** Inside Home Assistant, once it is back; failures are logged, never thrown. */
  notifyHouse: (title: string, message: string) => Promise<void>;
  now: () => number;
}

const defaultDeps: HaWatchDeps = {
  probe: haHealth,
  notify: notifyAdmins,
  notifyHouse: (title, message) =>
    callService("persistent_notification", "create", { title, message, notification_id: "smarthome_app_link" }),
  now: Date.now,
};

export async function tickHaWatch(deps: HaWatchDeps = defaultDeps): Promise<void> {
  const now = deps.now();
  let ok = false;
  let message = "";
  try {
    ({ ok, message } = await deps.probe());
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }

  if (ok) {
    const was = state;
    state = { downSince: null, lastError: null, alertedAt: null, lastOkAt: now };
    if (was.alertedAt != null && was.downSince != null) {
      const minutes = Math.round((now - was.downSince) / 60_000);
      const text =
        `The app can reach Home Assistant again, after ${minutes} minute${minutes === 1 ? "" : "s"} ` +
        `(down since ${stamp(was.downSince)}).\n\n` +
        `Last failure seen: ${was.lastError ?? "unknown"}\n\n` +
        `Automations, timers and followers that were due in that window did not run. ` +
        `Check the shades, the Frames and anything scheduled since ${stamp(was.downSince)}.`;
      console.log(`[hawatch] Home Assistant reachable again after ${minutes} min`);
      await deps.notify(`Home: the house is back (down ${minutes} min)`, text).catch(logNotifyFailure);
      await deps
        .notifyHouse(
          "The app could not reach Home Assistant",
          `From ${stamp(was.downSince)} to ${stamp(now)} (${minutes} min) the house app's server could not reach ` +
            `Home Assistant, so its automations, timers and followers did not run. ` +
            `Last failure: ${was.lastError ?? "unknown"}.`,
        )
        .catch(logNotifyFailure);
    }
    return;
  }

  if (state.downSince == null) {
    state = { ...state, downSince: now, lastError: message };
    console.error(`[hawatch] Home Assistant unreachable: ${message}`);
    return;
  }
  const downSince = state.downSince;
  state = { ...state, lastError: message };
  if (state.alertedAt != null || now - downSince < ALERT_AFTER_MS) return;
  state = { ...state, alertedAt: now };
  const minutes = Math.round((now - downSince) / 60_000);
  const text =
    `The house app's server has not been able to reach Home Assistant for ${minutes} minutes ` +
    `(since ${stamp(downSince)}).\n\n` +
    `Latest failure: ${message}\n\n` +
    `Until it is back, nothing the app schedules or follows will run: no sunrise shades, no auto-off timers, ` +
    `no Frames following Day or Night mode, no TV followers. The wall panels and Home Assistant itself are not affected.\n\n` +
    `What usually fixes it: restart Home Assistant (it reconnects to Nabu Casa on a fresh node), ` +
    `then check the app's /api/health page, which names the cause. ` +
    `The runbook is docs/OUTAGE_RECOVERY_RUNBOOK.md §1 in the smarthome repo.`;
  console.error(`[hawatch] Home Assistant unreachable for ${minutes} min — alerting`);
  await deps.notify(`Home: the app can't reach the house (${minutes} min)`, text).catch(logNotifyFailure);
}

/**
 * One alert to the admins, on every channel that is set up: an email to
 * each admin (Resend) and a phone notification (Pushover). `urgent` makes
 * the phone one an emergency alert that repeats until acknowledged.
 * Shared with lib/powerwatch and lib/alertwatch; `tag` names the caller in
 * the logs. A channel that is not configured or fails never stops the other.
 */
export async function notifyAdmins(subject: string, text: string, tag = "hawatch", urgent = false): Promise<void> {
  const r = await alertAdmins(subject, text, urgent);
  if (r.email === "off" && r.push === "off") {
    // The one line that will be there when someone finally reads the logs.
    console.error(
      `[${tag}] no alert channel (RESEND_API_KEY with an admin user, or PUSHOVER_APP and PUSHOVER_USER) — not sent: ${subject}`,
    );
    return;
  }
  if (r.email === "failed") console.error(`[${tag}] alert email failed: ${subject}`);
  if (r.push === "failed") console.error(`[${tag}] alert push failed: ${subject}`);
}

export type ChannelResult = "sent" | "failed" | "off";

/** The sending behind `notifyAdmins`, reporting what each channel did.
 *  "off" = not set up (for email: no key, or no admin user to write to). */
export async function alertAdmins(
  subject: string, text: string, urgent = false,
): Promise<{ email: ChannelResult; push: ChannelResult }> {
  const to = listUsers().filter((u) => u.role === "admin").map((u) => u.email);
  const email = emailConfigured() && to.length > 0;
  const push = pushConfigured();
  const [mailed, pushed] = await Promise.all([
    email ? sendEmail(to, subject, text) : null,
    push ? sendPush(subject.replace(/^Home: /, "Home — "), text, urgent) : null,
  ]);
  const word = (v: boolean | null): ChannelResult => (v === null ? "off" : v ? "sent" : "failed");
  return { email: word(mailed), push: word(pushed) };
}

function logNotifyFailure(err: unknown): void {
  console.error("[hawatch] notify failed:", err instanceof Error ? err.message : err);
}

function stamp(ms: number): string {
  const tz = process.env.APP_TZ;
  try {
    return new Date(ms).toLocaleString("en-GB", { ...(tz ? { timeZone: tz } : {}), hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** "Send test alert" is rationed: it lands on every admin's phone. */
const TEST_GAP_MS = 60_000;
let lastTestAt = 0;

/** True, and the clock restarts, when a test alert may go out now. */
export function claimTestAlert(now: number): boolean {
  if (now - lastTestAt < TEST_GAP_MS) return false;
  lastTestAt = now;
  return true;
}

/** Tests only. */
export function _resetTestAlert(): void {
  lastTestAt = 0;
}
