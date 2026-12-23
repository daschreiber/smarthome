import { NextRequest, NextResponse } from "next/server";
import { haHealth } from "@/lib/ha";
import { haWatchState } from "@/lib/hawatch";
import { powerStatus } from "@/lib/powerwatch";
import { generatorStatus } from "@/lib/generator";
import { registry } from "@/lib/registry";
import { authenticate } from "@/lib/auth";
import { saunaConfigured, saunaStatus } from "@/lib/sauna";
import { noiseConfigured, noiseStatus } from "@/lib/whitenoise";

export async function GET(req: NextRequest) {
  const auth = authenticate(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const ha = await haHealth();
  let sauna: { configured: boolean; ok: boolean; message: string };
  if (!saunaConfigured()) {
    sauna = { configured: false, ok: false, message: "SAUNA_BASE_URL / SAUNA_API_TOKEN not set" };
  } else {
    try {
      const st = await saunaStatus();
      sauna = {
        configured: true,
        ok: st.connected,
        message: st.connected
          ? `reachable; cabin ${st.currentTemperature}°, ${st.poweredOn ? "heating" : "idle"}`
          : "sauna service reachable, but the sauna itself is offline at KLAFS",
      };
    } catch (err) {
      sauna = { configured: true, ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  // White noise: same shape as sauna. When unconfigured, the Master Bedroom
  // card never renders, so this is the way to tell why it's missing.
  let whiteNoise: { configured: boolean; ok: boolean; message: string };
  if (!noiseConfigured()) {
    whiteNoise = {
      configured: false,
      ok: false,
      message: "white noise not configured — set WHITENOISE_VIA_HA=1 (HA add-on mode) or WHITENOISE_BASE_URL + WHITENOISE_TOKEN; the Master Bedroom card is hidden until then",
    };
  } else {
    try {
      const st = await noiseStatus();
      whiteNoise = {
        configured: true,
        ok: true,
        message: `reachable; ${st.noiseType} noise, volume ${st.volume}, ${st.listeners} listener${st.listeners === 1 ? "" : "s"}`,
      };
    } catch (err) {
      whiteNoise = { configured: true, ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  // The watcher's view of the link over time: how long the house has been
  // unreachable, and whether the admins were told (lib/hawatch).
  const w = haWatchState();
  const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
  return NextResponse.json({
    app: "ok",
    homeAssistant: {
      ...ha,
      downSince: iso(w.downSince),
      alertedAt: iso(w.alertedAt),
      lastOkAt: iso(w.lastOkAt),
      lastError: w.lastError,
    },
    power: powerStatus(),
    generator: generatorStatus(),
    sauna,
    whiteNoise,
    devices: registry().devices.length,
  });
}
