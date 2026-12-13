import fs from "node:fs";
import path from "node:path";
import type { HaState } from "./ha";
import type { RoomReading } from "./roomReading";

export { readingText, type RoomReading } from "./roomReading";

/**
 * Room temperature and humidity from the Shelly H&T Gen3 sensors.
 *
 * Seven were commissioned on 2026-12-13, one per room, numbered in the
 * order they were added (data/room_sensors.json, COMMISSIONING_LOG). They
 * are read-only: nothing here commands anything, and nothing reads them to
 * decide anything — the floor heating runs by level (lib/floorLevel), the
 * A/C by its own thermostat. They are what the room actually reads.
 *
 * A sensor is keyed by the tail of its Shelly id (its MAC), not by a Home
 * Assistant entity id: HA renamed `sensor.shellyhtg3_<id>_temperature` to
 * `sensor.master_bedroom_shellyhtg3_<id>_temperature` the moment the device
 * was given an area, and left another's alone. The id inside the name is
 * the only part that holds.
 *
 * The H&T sleeps and pushes a reading when something changes, so an old
 * `last_updated` on the temperature alone means "steady", not "dead". Its
 * `last_seen` entity is the heartbeat; past STALE_AFTER_MS without one the
 * reading is flagged stale rather than shown as current.
 */

export const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

export interface RoomSensorRow {
  number: number;
  id: string;
  room: string;
}

let cache: RoomSensorRow[] | null = null;

export function roomSensorRows(): RoomSensorRow[] {
  if (cache) return cache;
  for (const p of [
    path.join(process.cwd(), "..", "data", "room_sensors.json"),
    path.join(process.cwd(), "data", "room_sensors.json"),
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as { sensors?: RoomSensorRow[] };
      cache = (parsed.sensors ?? []).filter((r) => r && typeof r.id === "string" && typeof r.room === "string");
      return cache;
    } catch { /* try the next location */ }
  }
  cache = [];
  return cache;
}

/** Test seam. */
export function resetRoomSensors(rows?: RoomSensorRow[]): void {
  cache = rows ?? null;
}

const num = (s: HaState | undefined): number | null => {
  if (!s) return null;
  const n = Number(s.state);
  return Number.isFinite(n) ? n : null;
};

/** The entity of one sensor's measurement, whatever HA has prefixed it with. */
function find(states: HaState[], id: string, what: string): HaState | undefined {
  const tail = `shellyhtg3_${id}_${what}`;
  return states.find((s) => s.entity_id.startsWith("sensor.") && s.entity_id.endsWith(tail));
}

/** One reading per room that has a sensor. A room with two keeps the lower number. */
export function roomReadings(states: HaState[], now = Date.now(), rows = roomSensorRows()): Record<string, RoomReading> {
  const out: Record<string, RoomReading> = {};
  for (const row of [...rows].sort((a, b) => a.number - b.number)) {
    if (out[row.room]) continue;
    const t = find(states, row.id, "temperature");
    const h = find(states, row.id, "humidity");
    const seen = find(states, row.id, "last_seen");
    // The heartbeat entity's state IS the timestamp; fall back to the newest
    // measurement update when the integration does not provide one.
    const seenMs = [seen?.state, t?.last_updated, h?.last_updated]
      .map((v) => (v ? Date.parse(v) : NaN))
      .filter((v) => Number.isFinite(v));
    const lastSeenMs = seenMs.length ? Math.max(...seenMs) : null;
    const temperature = num(t);
    const humidity = num(h);
    out[row.room] = {
      number: row.number,
      temperature,
      humidity,
      lastSeen: lastSeenMs != null ? new Date(lastSeenMs).toISOString() : null,
      stale: (temperature == null && humidity == null) || lastSeenMs == null || now - lastSeenMs > STALE_AFTER_MS,
    };
  }
  return out;
}
