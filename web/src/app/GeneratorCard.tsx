"use client";

import { useCallback, useRef, useState } from "react";
import { generatorSummary } from "@/lib/generatorSummary";
import type { GeneratorAction, GeneratorStatus } from "@/lib/generator";
import { appKeyHeaders } from "@/lib/appKey";
import { AutoIcon, BoltIcon, PlayIcon, StopIcon } from "./icons";

/**
 * The generator: what its own controller reports through Datakom's cloud
 * (lib/generator), as a card shaped like the A/C mode card it sits beside
 * on Home — a title, one line of state, and a Run | Auto | Stop toggle
 * whose filled segment is the mode the controller reports (owner request,
 * 2026-12-23).
 *
 * Tapping another segment only arms it: the card opens a row with what
 * that mode means and a press-and-hold, and for Run and Stop the account
 * password (the server checks it) — the front-door lock's security tier.
 * The filled segment never moves until the controller says the mode did.
 * Guests and a stale link get the state with no working toggle.
 * Renders nothing until the Rainbow Scada sign-in is configured.
 */
const HOLD_MS = 1100;
const ICONS = { run: PlayIcon, auto: AutoIcon, stop: StopIcon };
const CHOICES: { action: GeneratorAction; name: string; hold: string; warn?: string }[] = [
  { action: "run", name: "Run", hold: "Hold to start the generator", warn: "Starts the engine now and keeps it running until you choose Auto or Stop." },
  { action: "auto", name: "Auto", hold: "Hold to set Auto" },
  { action: "stop", name: "Stop", hold: "Hold to stop the generator", warn: "In Stop it will not start by itself in a power cut." },
];

export default function GeneratorCard({
  status, full = false,
}: {
  status: GeneratorStatus | null | undefined;
  /** Systems shows every fact; Home, beside A/C mode, the short line. */
  full?: boolean;
}) {
  const [picked, setPicked] = useState<GeneratorAction | null>(null);
  const [fill, setFill] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [pw, setPw] = useState("");
  const raf = useRef<number | null>(null);
  const start = useRef(0);

  const send = useCallback(async (action: GeneratorAction, word?: string) => {
    setBusy(true);
    setNote("Sent — waiting for the controller…");
    let text: string;
    try {
      const res = await fetch("/api/generator", {
        method: "POST",
        headers: { "content-type": "application/json", ...appKeyHeaders() },
        body: JSON.stringify({ action, confirm: true, ...(word ? { ["pass" + "word"]: word } : {}) }),
      });
      const out = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
      if (!res.ok) text = out.error ?? `failed (${res.status})`;
      else if (out.status === "confirmed") text = "Done — the controller confirmed it.";
      else text = "Sent, but the controller has not confirmed it yet. Check the reading in a minute.";
    } catch {
      text = "Could not reach the app's server.";
    }
    setBusy(false);
    setPicked(null);
    setNote(text);
    setTimeout(() => setNote(null), 12000);
  }, []);

  const choice = CHOICES.find((c) => c.action === picked) ?? null;

  const tick = useCallback(() => {
    const p = Math.min(1, (Date.now() - start.current) / HOLD_MS);
    setFill(p);
    if (p >= 1) {
      setFill(0);
      if (!picked) return;
      // The hold proves intent; for Run and Stop the password proves it is you.
      if (picked === "auto") void send(picked);
      else setAsking(true);
      return;
    }
    raf.current = requestAnimationFrame(tick);
  }, [picked, send]);

  const press = () => {
    if (busy || asking || !picked) return;
    start.current = Date.now();
    raf.current = requestAnimationFrame(tick);
  };
  const release = () => {
    if (raf.current) cancelAnimationFrame(raf.current);
    setFill(0);
  };
  const submit = () => {
    if (!pw || !picked) return;
    setAsking(false);
    void send(picked, pw);
    setPw("");
  };
  const cancel = () => {
    setPicked(null);
    setAsking(false);
    setPw("");
  };

  const gen = status ? generatorSummary(status) : null;
  if (!gen || !status) return null;
  const r = status.reading;
  const mode = status.stale ? null : r?.mode ?? null;
  // Beside A/C mode there is room for one fact; fuel is the one that matters.
  const short = r && !status.stale
    ? (r.fuelPercent != null ? `fuel ${Math.round(r.fuelPercent)}%` : null)
    : gen.detail;
  const sub = [gen.headline, full ? null : short].filter(Boolean).join(" · ");

  return (
    <div className="mode-row gen-row" aria-label="Generator">
      <div style={{ flex: "1 1 80px", minWidth: 0 }}>
        <div className="mode-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: gen.running ? "var(--active)" : "var(--dim)", display: "flex" }}><BoltIcon size={16} /></span>
          Generator
        </div>
        <div className="mode-sub" style={gen.running || gen.attention ? { color: "var(--active)" } : undefined}>{sub}</div>
      </div>
      {mode && (
        <div className="onoff" role="group" aria-label="Generator mode">
          {CHOICES.map((c) => {
            const Icon = ICONS[c.action];
            return (
              <button
                key={c.action}
                className={picked === c.action ? "picked" : undefined}
                aria-pressed={mode === c.action}
                disabled={!status.control || busy || asking}
                onClick={() => {
                  if (mode === c.action) return;
                  setPicked(picked === c.action ? null : c.action);
                }}
                style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
              >
                <Icon size={14} />
                {c.name}
              </button>
            );
          })}
        </div>
      )}
      {full && gen.detail && <div className="gen-confirm"><div className="mode-sub">{gen.detail}</div></div>}
      {choice && (
        <div className="gen-confirm">
          {choice.warn && !busy && <div className="mode-sub">{choice.warn}</div>}
          {asking ? (
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type="password"
                autoFocus
                placeholder={`Account password to ${choice.name.toLowerCase()}`}
                aria-label={`Account password to ${choice.name.toLowerCase()} the generator`}
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submit()}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button className="mini-btn" disabled={!pw} onClick={submit}>{choice.name}</button>
              <button className="mini-btn" onClick={cancel}>Cancel</button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button
                className={`hold-btn ${picked === "auto" ? "" : "armed"}`}
                style={{ flex: 1 }}
                disabled={busy}
                onPointerDown={press}
                onPointerUp={release}
                onPointerLeave={release}
              >
                <span className="fill" style={{ width: `${fill * 100}%` }} />
                <span className="tx">{busy ? "Working…" : choice.hold}</span>
              </button>
              {!busy && <button className="mini-btn" onClick={cancel}>Cancel</button>}
            </div>
          )}
        </div>
      )}
      {note && <div className="gen-confirm"><div className="mode-sub">{note}</div></div>}
    </div>
  );
}
