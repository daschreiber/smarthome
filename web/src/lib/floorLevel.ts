import type { Command, ServiceCall } from "./commands";
import type { HeatLevel } from "./commandRules";
import type { Device } from "./registry";

/**
 * Underfloor heating by level (2026-12-08).
 *
 * Each floor zone is a KNX relay feeding a dial thermostat in the
 * electricity cupboard feeding the mat. The dials are awkward to reach and
 * no room has a floor-temperature reading the house can see, so the owner
 * chose a stove-knob control over a thermostat: Off, Low, Medium, High,
 * where the level is the share of each hour the relay is on (a third, two
 * thirds, all of it). A slab is slow enough to average that into a steady
 * warmth, and nothing depends on a sensor. The dial stays as the fixed
 * floor-temperature ceiling.
 *
 * The cycling runs in Home Assistant, not here, so it keeps going when this
 * app (on Railway) is unreachable: one `input_select` per relay holds the
 * level and the "Floor heating levels" automation switches the relays every
 * minute, with the zones staggered through the hour so they don't all draw
 * power at once (docs/COMMISSIONING_LOG.md, 2026-12-08).
 *
 * For such a device the relay is not something to switch by hand — the
 * automation would switch it straight back — so every command goes to the
 * level selector:
 *
 *   set_heat_level   pick a level
 *   turn_off         level Off
 *   turn_on          level Medium (what "on" means to a house-wide sweep or
 *                    an automation that has no level to give)
 *
 * and "on" means a level is set, NOT that the mat is drawing power this
 * minute. The relay stays the device's `entityId`: it is still what says
 * whether the floor is heating right now.
 *
 * Zones without a level selector keep the plain relay on/off.
 */

/** What a bare "on" selects. */
export const DEFAULT_ON_LEVEL: HeatLevel = "medium";

/** Home Assistant's option labels for the selector, by app level. */
const OPTION: Record<HeatLevel, string> = { off: "Off", low: "Low", medium: "Medium", high: "High" };

/** The zone's level selector entity, or null for a plain relay zone. */
export function levelEntityId(device: Device): string | null {
  return device.kind === "heating" && device.levelEntityId ? device.levelEntityId : null;
}

/** The app level a selector state names, or null (unavailable, unknown, or
 *  an option this app doesn't know). */
export function levelFromState(state: string | undefined | null): HeatLevel | null {
  const hit = (Object.keys(OPTION) as HeatLevel[]).find((l) => OPTION[l] === state);
  return hit ?? null;
}

function levelFor(cmd: Command): HeatLevel | null {
  if (cmd.command === "set_heat_level") return cmd.level;
  if (cmd.command === "turn_off") return "off";
  if (cmd.command === "turn_on") return DEFAULT_ON_LEVEL;
  return null;
}

/** The selector service call for a command, or null when the device has no
 *  level selector (or the command isn't one a level zone takes). */
export function levelCall(device: Device, cmd: Command): ServiceCall | null {
  const entity_id = levelEntityId(device);
  const level = levelFor(cmd);
  if (!entity_id || !level) return null;
  return { domain: "input_select", service: "select_option", data: { entity_id, option: OPTION[level] } };
}

/** Selector states that prove a command landed. */
export function levelExpectedStates(cmd: Command): string[] | null {
  const level = levelFor(cmd);
  return level ? [OPTION[level]] : null;
}

/**
 * The app-facing power state of a level zone: "on" while any level but Off
 * is set, whatever the relay is doing. Anything else (unavailable, unknown)
 * passes through so the card can say so.
 */
export function levelPowerState(selectorState: string): string {
  const level = levelFromState(selectorState);
  if (!level) return selectorState;
  return level === "off" ? "off" : "on";
}

/**
 * Which entity says whether a device is "on", and since when — the relay
 * for a plain zone, the selector for a level zone. The auto-off timers
 * count from here: a level zone's relay switches on and off every hour, and
 * "off after two hours" means two hours at that level, not two hours of one
 * unbroken burst.
 */
export function powerRead(device: Device): { entityId: string; isOn: (state: string) => boolean } {
  const selector = levelEntityId(device);
  return selector
    ? { entityId: selector, isOn: (s) => { const l = levelFromState(s); return l != null && l !== "off"; } }
    : { entityId: device.entityId, isOn: (s) => s === "on" };
}
