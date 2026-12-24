import { NextRequest, NextResponse } from "next/server";
import { authenticate } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { alertAdmins, claimTestAlert } from "@/lib/hawatch";

/**
 * "Send test alert": one ordinary (not urgent) alert on every channel that
 * is set up, answering which ones worked. The only way to know the email
 * and phone roads are open without waiting for a real fault. Admins only,
 * and at most one a minute — it lands on every admin's phone.
 */
export async function POST(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "admins only" }, { status: 403 });
  const now = Date.now();
  if (!claimTestAlert(now)) {
    return NextResponse.json({ error: "a test alert was just sent; wait a minute" }, { status: 429 });
  }
  const result = await alertAdmins(
    "Home: test alert",
    `This is a test, sent by ${auth.user} from the Systems page. Real alerts arrive the same way. Nothing to do.`,
  );
  audit({
    ts: new Date(now).toISOString(), user: auth.user, deviceId: "alerts", entityId: "alerts",
    command: "test_alert", args: {}, ok: result.email === "sent" || result.push === "sent",
    durationMs: Date.now() - now, resultState: `email ${result.email}, phone ${result.push}`,
  });
  return NextResponse.json(result);
}
