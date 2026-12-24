"use client";

import { useState } from "react";
import { appKeyHeaders } from "@/lib/appKey";

type Channel = "sent" | "failed" | "off";
const WORD: Record<Channel, string> = { sent: "sent", failed: "failed", off: "not set up" };

/** Admins: send one test alert on every channel, and say which worked. */
export default function TestAlertButton() {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function send() {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/alerts/test", { method: "POST", headers: appKeyHeaders() });
      const out = (await res.json().catch(() => ({}))) as { email?: Channel; push?: Channel; error?: string };
      if (!res.ok || !out.email || !out.push) setNote(out.error ?? "could not send");
      else setNote(`Email ${WORD[out.email]} · phone ${WORD[out.push]}`);
    } catch {
      setNote("could not reach the app");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dev">
      <div>
        <div className="nm">Alerts</div>
        <div className="st">{note ?? "Email and phone alerts for the generator, power and lock batteries"}</div>
      </div>
      <button className="mini-btn" onClick={send} disabled={busy}>
        {busy ? "Sending…" : "Send test"}
      </button>
    </div>
  );
}
