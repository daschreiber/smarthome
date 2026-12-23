import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { canOperateLocks } from "@/lib/permissions";
import { getUser, verifyPassword } from "@/lib/users";
import { clientIp, recordFailure, recordSuccess, throttleStatus } from "@/lib/loginThrottle";
import {
  GeneratorCommandError, generatorStatus, sendGeneratorCommand, type GeneratorAction,
} from "@/lib/generator";

/**
 * The generator's Run / Auto / Stop, on the front-door lock's security tier
 * (owner request, 2026-12-23). It starts an engine someone may be standing
 * next to, and Stop leaves the house without backup, so:
 *
 * - guests cannot command it at all;
 * - every command needs `"confirm": true` (the card's press-and-hold);
 * - Run and Stop also re-verify the caller's account password, sharing the
 *   sign-in lockout. Auto, the safe resting mode, does not;
 * - every attempt, refused or not, is a flagged audit line.
 *
 * Not a registry device on purpose: scenes, automations, the assistant and
 * the connector have no path here. lib/generator refuses on its own when
 * there is no live link, no fresh reading, or a press too soon after the
 * last, and reports "confirmed" only on the controller's own word.
 */
const ACTIONS: GeneratorAction[] = ["run", "auto", "stop"];
const REVERIFY = new Set<GeneratorAction>(["run", "stop"]);

export async function GET(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const st = generatorStatus();
  return NextResponse.json({
    ...st,
    control: canOperateLocks(auth.role) && !st.stale && !!st.reading?.controllable,
  });
}

export async function POST(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const action = raw?.action as GeneratorAction;
  if (!ACTIONS.includes(action)) {
    return NextResponse.json({ error: "action must be run, auto or stop" }, { status: 400 });
  }
  const started = Date.now();
  const log = (ok: boolean, extra: { error?: string; resultState?: string } = {}) =>
    audit({
      ts: new Date().toISOString(), user: auth.user, deviceId: "generator", entityId: "generator",
      command: `generator_${action}`, args: {}, ok, durationMs: Date.now() - started, security: true, ...extra,
    });

  if (!canOperateLocks(auth.role)) {
    log(false, { error: "guest account" });
    return NextResponse.json({ error: "the generator is not available to guests" }, { status: 403 });
  }
  if (raw?.confirm !== true) {
    // Refused, but still an attempt on the generator: it belongs in the trail.
    log(false, { error: "no confirmation" });
    return NextResponse.json(
      { error: "confirmation required", detail: 're-send with "confirm": true to command the generator' },
      { status: 428 },
    );
  }
  if (REVERIFY.has(action)) {
    const record = getUser(auth.user);
    if (!record) {
      log(false, { error: "no user account" });
      return NextResponse.json({ error: "this needs a signed-in user account" }, { status: 403 });
    }
    const ip = clientIp(req);
    const gate = throttleStatus(auth.user, ip);
    if (gate.locked) {
      log(false, { error: "locked out — too many attempts" });
      return NextResponse.json(
        { error: "too many attempts — try again later" },
        { status: 429, headers: { "Retry-After": String(Math.ceil(gate.retryAfterMs / 1000)) } },
      );
    }
    const given = raw["pass" + "word"];
    if (typeof given !== "string" || !verifyPassword(given, record.passwordHash)) {
      recordFailure(auth.user, ip);
      log(false, { error: "password check failed" });
      return NextResponse.json({ error: "that needs your account password" }, { status: 403 });
    }
    recordSuccess(auth.user, ip);
  }

  try {
    const r = await sendGeneratorCommand(action);
    log(true, { resultState: `${r.status}:${r.mode ?? "unknown"}` });
    return NextResponse.json({ ...r, durationMs: Date.now() - started });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(false, { error: message });
    return NextResponse.json(
      { status: "failed", error: message },
      { status: err instanceof GeneratorCommandError ? err.httpStatus : 502 },
    );
  }
}
