import { describe, expect, it } from "vitest";
import { STALE_AFTER_MS, readingText, roomReadings, roomSensorRows, resetRoomSensors } from "../roomSensors";
import type { HaState } from "../ha";

/**
 * The Shelly H&T room sensors (commissioned 2026-12-13): found by the id
 * inside the entity name, because Home Assistant renames the entity when a
 * device is given an area; and never shown as current once they go quiet.
 */

const NOW = Date.parse("2026-12-13T07:00:00Z");
const st = (entity_id: string, state: string, last_updated = "2026-12-13T06:55:00+00:00") =>
  ({ entity_id, state, attributes: {}, last_updated, last_changed: last_updated }) as unknown as HaState;
const rows = [
  { number: 1, id: "9070694e4f94", room: "Daniel's Study" },
  { number: 3, id: "70af09e50d48", room: "Master Bedroom" },
];

describe("roomReadings", () => {
  it("finds a sensor whether or not HA prefixed its entity with the area", () => {
    const r = roomReadings([
      st("sensor.shellyhtg3_9070694e4f94_temperature", "24.1"),
      st("sensor.shellyhtg3_9070694e4f94_humidity", "40.6"),
      st("sensor.shellyhtg3_9070694e4f94_last_seen", "2026-12-13T06:55:00+00:00"),
      st("sensor.master_bedroom_shellyhtg3_70af09e50d48_temperature", "26.8"),
      st("sensor.master_bedroom_shellyhtg3_70af09e50d48_humidity", "38.9"),
    ], NOW, rows);
    expect(r["Daniel's Study"]).toMatchObject({ number: 1, temperature: 24.1, humidity: 40.6, stale: false });
    expect(r["Master Bedroom"]).toMatchObject({ number: 3, temperature: 26.8, humidity: 38.9, stale: false });
  });

  it("a steady reading is not stale while the heartbeat is fresh", () => {
    const old = "2026-12-12T20:00:00+00:00";
    const r = roomReadings([
      st("sensor.shellyhtg3_9070694e4f94_temperature", "24.1", old),
      st("sensor.shellyhtg3_9070694e4f94_humidity", "40.6", old),
      st("sensor.shellyhtg3_9070694e4f94_last_seen", "2026-12-13T06:58:00+00:00"),
    ], NOW, rows);
    expect(r["Daniel's Study"].stale).toBe(false);
  });

  it("a sensor that went quiet is stale, and so is one HA cannot read", () => {
    const old = new Date(NOW - STALE_AFTER_MS - 60_000).toISOString();
    const r = roomReadings([
      st("sensor.shellyhtg3_9070694e4f94_temperature", "24.1", old),
      st("sensor.shellyhtg3_9070694e4f94_last_seen", old, old),
      st("sensor.master_bedroom_shellyhtg3_70af09e50d48_temperature", "unavailable"),
      st("sensor.master_bedroom_shellyhtg3_70af09e50d48_humidity", "unavailable"),
    ], NOW, rows);
    expect(r["Daniel's Study"].stale).toBe(true);
    expect(r["Master Bedroom"]).toMatchObject({ temperature: null, humidity: null, stale: true });
  });

  it("a sensor HA has never heard of is listed, stale, with no reading", () => {
    expect(roomReadings([], NOW, rows)["Daniel's Study"]).toEqual({
      number: 1, temperature: null, humidity: null, lastSeen: null, stale: true,
    });
  });
});

describe("readingText", () => {
  it("one decimal of temperature, whole-percent humidity", () => {
    expect(readingText({ temperature: 24.13, humidity: 40.6 })).toBe("24.1° · 41%");
    expect(readingText({ temperature: 25, humidity: null })).toBe("25°");
    expect(readingText({ temperature: null, humidity: null })).toBe("");
  });
});

describe("data/room_sensors.json", () => {
  it("lists the seven commissioned sensors, each number and id once", () => {
    resetRoomSensors();
    const all = roomSensorRows();
    expect(all.map((r) => r.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(all.map((r) => r.id)).size).toBe(7);
    expect(all.find((r) => r.number === 6)).toMatchObject({ id: "9070695b5864", room: "Den" });
    expect(all.find((r) => r.number === 7)).toMatchObject({ id: "9070695b5064", room: "Daniella's Study" });
  });
});
