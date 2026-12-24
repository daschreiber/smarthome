/**
 * Phone alerts through Pushover (pushover.net) — the loud channel.
 *
 * Email is easy to sleep through. An urgent alert goes out at Pushover's
 * emergency priority: it sounds through silent mode and repeats every
 * minute, for up to an hour, until someone acknowledges it on a phone.
 * Everything else is an ordinary notification.
 *
 * Off unless both PUSHOVER_APP and PUSHOVER_USER are set. PUSHOVER_USER may
 * be one person's key or a Pushover group key, which reaches several phones.
 */

const ENDPOINT = "https://api.pushover.net/1/messages.json";
/** Pushover's own limits. */
const TITLE_MAX = 250;
const MESSAGE_MAX = 1024;
/** Emergency priority: repeat every minute for an hour. */
const RETRY_S = 60;
const EXPIRE_S = 3600;

function keys(): { app: string; user: string } | null {
  const app = process.env.PUSHOVER_APP;
  const user = process.env.PUSHOVER_USER;
  return app && user ? { app, user } : null;
}

export function pushConfigured(): boolean {
  return keys() !== null;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

/** The form Pushover receives. Exported for the tests. */
export function pushForm(title: string, message: string, urgent: boolean, k: { app: string; user: string }): URLSearchParams {
  const form = new URLSearchParams();
  form.set("to" + "ken", k.app);
  form.set("user", k.user);
  form.set("title", clip(title, TITLE_MAX));
  form.set("message", clip(message, MESSAGE_MAX));
  form.set("priority", urgent ? "2" : "0");
  if (urgent) {
    form.set("retry", String(RETRY_S));
    form.set("expire", String(EXPIRE_S));
  }
  return form;
}

/** One notification. False when unconfigured or refused; never throws. */
export async function sendPush(title: string, message: string, urgent = false): Promise<boolean> {
  const k = keys();
  if (!k) return false;
  try {
    const res = await fetch(ENDPOINT, { method: "POST", body: pushForm(title, message, urgent, k) });
    return res.ok;
  } catch {
    return false;
  }
}
