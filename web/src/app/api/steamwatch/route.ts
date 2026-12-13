import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { canProgram } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { freshSteamwatch, loadSteamwatch, saveSteamwatch, steamwatchAvailable } from "@/lib/steamwatch";

/** The shower follower's switchboard: read status for the Automations card,
 *  flip enabled. The rule itself runs in the scheduler (lib/steamwatch). */
export async function GET(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const st = loadSteamwatch();
  return NextResponse.json({
    enabled: st.enabled,
    available: steamwatchAvailable(),
    canToggle: canProgram(auth.role),
    phase: st.phase,
    baseline: st.baseline,
  });
}

export async function POST(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canProgram(auth.role)) {
    return NextResponse.json({ error: "your account can't change automations" }, { status: 403 });
  }
  const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled (boolean) required" }, { status: 400 });
  }
  const st = loadSteamwatch();
  // Either way the rule forgets what it knew: a pause mid-shower leaves the
  // vent and mirror as they are, and a re-enable learns the room afresh.
  saveSteamwatch(freshSteamwatch(body.enabled));
  audit({
    ts: new Date().toISOString(), user: auth.user, deviceId: "automations",
    entityId: "steamwatch", command: body.enabled ? "steamwatch_enable" : "steamwatch_disable",
    args: { was: st.enabled }, ok: true, durationMs: 0,
  });
  return NextResponse.json({ ok: true, enabled: body.enabled });
}
