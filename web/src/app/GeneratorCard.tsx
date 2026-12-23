"use client";

import { useCallback, useRef, useState } from "react";
import { generatorSummary } from "@/lib/generatorSummary";
import type { GeneratorAction, GeneratorStatus } from "@/lib/generator";
import { appKeyHeaders } from "@/lib/appKey";
import { BoltIcon } from "./icons";

/**
 * The generator: what its own controller reports through Datakom's cloud
 * (lib/generator), and — for non-guests, while the link is live — its Run /
 * Auto / Stop, on the front-door lock's security tier: pick one, press and
 * hold, and for Run and Stop give the account password (the server checks
 * it). The card never says a mode changed until the controller says so.
 * Renders nothing until the Rainbow Scada sign-in is configured.
 */
const HOLD_MS = 1100;
const CHOICES: { action: GeneratorAction; name: string; hold: string; warn?: string }[] = [
  { action: "run", name: "Run", hold: "Hold to start the generator", warn: "Starts the engine now and keeps it running until you choose Auto or Stop." },
  { action: "auto", name: "Auto", hold: "Hold to set Auto" },
  { action: "stop", name: "Stop", hold: "Hold to stop the generator", warn: "In Stop it will not start by itself in a power cut." },
];

export default function GeneratorCard({ status }: { status: GeneratorStatus | null | undefined }) {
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
  const mode = status.reading?.mode ?? null;

  return (
    <div className="dev-block hero" aria-label="Generator">
      <div className={`dev ${gen.running ? "on" : ""}`}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span style={{ color: gen.running ? "var(--active)" : gen.attention ? "var(--warn, var(--active))" : "var(--dim)", display: "flex" }}>
            <BoltIcon size={26} />
          </span>
          <div>
            <div className="nm">Generator</div>
            <div className={`st ${gen.running ? "on" : ""}`}>{gen.headline}</div>
            {gen.detail && <div className="st">{gen.detail}</div>}
          </div>
        </div>
      </div>
      {status.control && (
        <>
          <div className="slider-row" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", paddingBottom: 6 }}>
            <span className="st">Set to</span>
            {CHOICES.map((c) => (
              <button
                key={c.action}
                className="mini-btn"
                disabled={busy || asking || mode === c.action}
                aria-pressed={picked === c.action}
                onClick={() => setPicked(picked === c.action ? null : c.action)}
              >
                {c.name}{mode === c.action ? " ✓" : ""}
              </button>
            ))}
            {picked && !busy && <button className="mini-btn" onClick={cancel}>Cancel</button>}
          </div>
          {choice?.warn && !busy && <div className="slider-row"><span className="st">{choice.warn}</span></div>}
          {asking && choice ? (
            <div className="slider-row" style={{ display: "flex", gap: 6, alignItems: "center" }}>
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
            </div>
          ) : choice ? (
            <div className="slider-row">
              <button
                className={`hold-btn ${picked === "auto" ? "" : "armed"}`}
                disabled={busy}
                onPointerDown={press}
                onPointerUp={release}
                onPointerLeave={release}
              >
                <span className="fill" style={{ width: `${fill * 100}%` }} />
                <span className="tx">{busy ? "Working…" : choice.hold}</span>
              </button>
            </div>
          ) : null}
        </>
      )}
      {note && <div className="slider-row"><span className="st">{note}</span></div>}
    </div>
  );
}
