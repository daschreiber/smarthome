/**
 * The shape and wording of one room's sensor reading — no Node imports, so
 * the browser pages can use it (lib/roomSensors reads the file and HA).
 */

export interface RoomReading {
  number: number;
  temperature: number | null;
  humidity: number | null;
  /** ISO time the sensor last reported anything; null when HA has no record. */
  lastSeen: string | null;
  /** No report in STALE_AFTER_MS, or the sensor is unavailable. */
  stale: boolean;
}

/** "24.1° · 41%" — whole-percent humidity, one decimal of temperature. */
export function readingText(r: { temperature: number | null; humidity: number | null }): string {
  const parts: string[] = [];
  if (r.temperature != null) parts.push(`${Math.round(r.temperature * 10) / 10}°`);
  if (r.humidity != null) parts.push(`${Math.round(r.humidity)}%`);
  return parts.join(" · ");
}
