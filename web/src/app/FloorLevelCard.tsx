"use client";

import { HEAT_LEVELS, type HeatLevel } from "@/lib/commandRules";

/**
 * Underfloor heating by level (lib/floorLevel), shared by the room view and
 * Systems → Underfloor heating: one Off | Low | Medium | High segment — a
 * stove knob, not a thermostat. The level is the share of each hour the
 * floor is on (Low a third, Medium two thirds, High all of it), so the card
 * also says whether the mat is drawing power this minute: on Low and Medium
 * it rests for part of every hour, and a set level with a cold-looking relay
 * would otherwise read as broken. One or two words — the card is narrow.
 */

export interface FloorLevelDeviceShape {
  id: string;
  label: string;
  available: boolean;
  unreachable?: boolean;
  heatLevel?: HeatLevel | null;
  heatingNow?: boolean;
}

const LABEL: Record<HeatLevel, string> = { off: "Off", low: "Low", medium: "Med", high: "High" };

export default function FloorLevelCard({
  d, title, flashCls = "", busy, send, star,
}: {
  d: FloorLevelDeviceShape;
  /** Card heading: the room on the Systems page, the device in a room. */
  title: string;
  flashCls?: string;
  busy: boolean;
  send: (id: string, body: Record<string, unknown>) => Promise<{ ok: boolean }>;
  star?: React.ReactNode;
}) {
  const level = d.available ? d.heatLevel ?? null : null;
  const on = level != null && level !== "off";
  const status = d.unreachable
    ? "not responding"
    : !d.available || level == null
      ? "unavailable"
      : level === "off"
        ? "off"
        : d.heatingNow ? "heating now" : "resting";
  return (
    <div className={`climate-card floor-level ${on ? "on" : ""} ${flashCls} ${d.available ? "" : "unavailable"}`}>
      <div className="climate-main">
        <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
          {star}
          <div style={{ minWidth: 0 }}>
            <div className="nm">{title}</div>
            <div className={`mode ${on && d.heatingNow ? "heating" : ""}`}>{busy ? "…" : status}</div>
          </div>
        </div>
        <div className="onoff" role="group" aria-label={`${title} level`}>
          {HEAT_LEVELS.map((l) => (
            <button
              key={l}
              aria-pressed={level === l}
              aria-label={`${title} ${l}`}
              disabled={busy || !!d.unreachable}
              onClick={() => { if (level !== l) send(d.id, { command: "set_heat_level", level: l }); }}
            >
              {LABEL[l]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
