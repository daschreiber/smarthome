/**
 * Home Assistant adapter. The only module that talks to HA; everything above
 * works with application models (DESIGN_AND_DELIVERY_LOOP Loop 3).
 * 5s timeout, no blind retries for commands (IMPLEMENTATION_SPEC §10).
 *
 * The one exception to the 5s is a caller that names a longer `timeoutMs`
 * on callService: Home Assistant's REST service call blocks until the
 * integration's handler returns (HA caps that wait at 10s), and a handful
 * of handlers legitimately take longer than 5s — the Samsung TV
 * integration turns a Frame off with a HELD power key (a short press only
 * toggles art mode), which is a 3s hold plus the websocket round trip.
 * Aborting at 5s reported those offs as failed while the screens obeyed
 * (COMMISSIONING_LOG 2026-09-10).
 */

const TIMEOUT_MS = 5000;

/** Long enough to outlast HA's own 10s service-call cap, so a slow handler
 *  comes back as HA's answer rather than our abort. */
export const SLOW_SERVICE_TIMEOUT_MS = 12_000;

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_updated: string;
  /** Changes only on real state transitions (on↔off), not attribute updates. */
  last_changed: string;
}

function baseUrl(): string {
  const url = process.env.HA_BASE_URL;
  if (!url) throw new Error("HA_BASE_URL is not set");
  return url.replace(/\/+$/, "");
}

async function haFetch(
  pathname: string,
  init?: RequestInit,
  timeoutMs: number = TIMEOUT_MS,
): Promise<Response> {
  const token = process.env.HA_TOKEN;
  if (!token) throw new Error("HA_TOKEN is not set");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${baseUrl()}${pathname}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...init?.headers,
      },
      signal: controller.signal,
      cache: "no-store",
    });
  } catch (err) {
    throw explainFetchError(err, timeoutMs);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Node's `fetch` rejects every pre-HTTP failure — a name that won't resolve,
 * a refused or reset connection, a bad certificate — with the same
 * `TypeError: fetch failed`, and files the actual reason under `cause`.
 * Every caller here logs `err.message`, so on 2026-12-11 the server wrote
 * "fetch failed" six thousand times over five hours and said nothing about
 * what had failed (COMMISSIONING_LOG). Put the cause in the message, where
 * the logs and the health check will show it. The abort is translated too:
 * "This operation was aborted" is our own 5s timer, not Home Assistant.
 */
export function explainFetchError(err: unknown, timeoutMs: number): Error {
  if (!(err instanceof Error)) return new Error(String(err));
  if (err.name === "AbortError") {
    return new Error(`Home Assistant did not answer within ${timeoutMs / 1000}s`, { cause: err });
  }
  if (err.message !== "fetch failed") return err;
  const cause = (err as { cause?: unknown }).cause;
  const detail = describeCause(cause);
  return new Error(detail ? `fetch failed: ${detail}` : "fetch failed (no cause given)", { cause: err });
}

function describeCause(cause: unknown): string {
  if (cause instanceof AggregateError && cause.errors.length > 0) {
    // Happy-eyeballs: one attempt per address family, each with its own reason.
    return [...new Set(cause.errors.map(describeCause))].filter(Boolean).join("; ");
  }
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const msg = cause.message || cause.name;
    return typeof code === "string" && code && !msg.includes(code) ? `${code} ${msg}` : msg;
  }
  return cause == null ? "" : String(cause);
}

export async function haHealth(): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await haFetch("/api/");
    if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
    const body = (await res.json()) as { message?: string };
    return { ok: true, message: body.message ?? "API running." };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function getStates(): Promise<HaState[]> {
  const res = await haFetch("/api/states");
  if (!res.ok) throw new Error(`GET /api/states failed: HTTP ${res.status}`);
  return (await res.json()) as HaState[];
}

export async function getState(entityId: string): Promise<HaState | null> {
  const res = await haFetch(`/api/states/${encodeURIComponent(entityId)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET state failed: HTTP ${res.status}`);
  return (await res.json()) as HaState;
}

/** POST /api/services/<domain>/<service>. Never sets states directly.
 *  `timeoutMs` only for handlers known to block past 5s (see the header). */
export async function callService(
  domain: string,
  service: string,
  data: Record<string, unknown>,
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  const res = await haFetch(
    `/api/services/${domain}/${service}`,
    { method: "POST", body: JSON.stringify(data) },
    opts.timeoutMs ?? TIMEOUT_MS,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`service ${domain}.${service} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
}

/**
 * Same as callService but for services that return data (HA 2023.12+
 * `?return_response`, e.g. roborock.get_maps). Returns the raw
 * service_response object; callers parse defensively.
 */
export async function callServiceWithResponse(
  domain: string,
  service: string,
  data: Record<string, unknown>,
): Promise<unknown> {
  const res = await haFetch(`/api/services/${domain}/${service}?return_response`, {
    method: "POST",
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`service ${domain}.${service} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const body = (await res.json()) as { service_response?: unknown };
  return body?.service_response ?? null;
}
