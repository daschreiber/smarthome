import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { canProgram } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { getStates } from "@/lib/ha";
import { loadLoadshed, restoreLoads, saveLoadshed } from "@/lib/loadshed";
import { powerStatus } from "@/lib/powerwatch";

/** Load shedding on the generator: status for the Automations card, and the
 *  pause switch. Pausing while loads are shed switches them back on. */
export async function GET(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const st = loadLoadshed();
  return NextResponse.json({
    enabled: st.enabled,
    available: true,
    canToggle: canProgram(auth.role),
    source: powerStatus().source,
    shed: (st.shed ?? []).map((i) => i.label),
    shedAt: st.shedAt,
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
  const st = loadLoadshed();
  saveLoadshed({ ...st, enabled: body.enabled });
  let restored: string[] = [];
  let failed: string[] = [];
  if (!body.enabled && st.shed?.length) {
    try {
      const r = await restoreLoads(await getStates());
      restored = r.done;
      failed = r.failed;
    } catch (err) {
      failed = [err instanceof Error ? err.message : String(err)];
    }
  }
  audit({
    ts: new Date().toISOString(), user: auth.user, deviceId: "automations",
    entityId: "loadshed", command: body.enabled ? "loadshed_enable" : "loadshed_disable",
    args: { was: st.enabled, restored, failed }, ok: failed.length === 0, durationMs: 0,
  });
  return NextResponse.json({ ok: true, enabled: body.enabled, restored, failed });
}
