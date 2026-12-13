import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";
import { audit } from "./audit";
import { executeOnDevice } from "./execute";
import { callService, type HaState } from "./ha";
import { levelEntityId, levelFromState } from "./floorLevel";
import type { HeatLevel } from "./commandRules";
import { registry, type Device } from "./registry";
import { saunaConfigured, saunaStatus, saunaStop } from "./sauna";

/**
 * Load shedding on the generator (owner request, 2026-12-13).
 *
 * When lib/powerwatch decides the house has gone onto the generator, the
 * heavy electric heating is switched off: every underfloor-heating zone,
 * the towel rails, the two water boilers and the sauna heater. When the
 * grid is back, everything this rule switched off is switched back on as
 * it was — except the sauna, which is never started by a rule.
 *
 * Nobody has confirmed which of these the generator actually carries; the
 * rule switches them off either way, which costs nothing if they were dead
 * already.
 *
 * - It acts on the two EDGES only (onto the generator, back to the grid).
 *   Something switched on by hand or by a schedule during the outage is
 *   left alone.
 * - It remembers exactly what it switched off (and each floor zone's
 *   level) on the volume, and restores only that, and only what still
 *   reads off: a floor someone set during the outage keeps their setting.
 * - Pausing the rule while loads are shed restores them at once. That is
 *   the way out if the generator reading is ever wrong (a broken A/C
 *   gateway on grid power reads the same as the generator).
 */

/** The two water boilers, as HA names them (KNX relays). */
export const BOILER_ENTITIES = ["light.knx_switch_boiler_6th_floor", "light.knx_switch_boiler_roof"];

export interface ShedItem {
  /** Registry device id, or the entity id for a boiler outside the registry. */
  id: string;
  entityId: string;
  label: string;
  /** A level zone's level before the shed; absent for a plain relay. */
  level?: HeatLevel;
}

export interface LoadshedState {
  enabled: boolean;
  /** What is switched off right now because of the generator; null = nothing. */
  shed: ShedItem[] | null;
  shedAt: string | null;
  /**
   * Each level zone's level as last seen on grid power, by device id.
   * Home Assistant restarts when the power fails, and some of its level
   * selectors come back at Off (seen 2026-12-11 and 2026-12-13 on the 5th
   * floor), so by the time the generator is confirmed the house has already
   * forgotten what was on. This is the app's own memory of it.
   */
  levels?: Record<string, HeatLevel>;
}

const DEFAULT_STATE: LoadshedState = { enabled: true, shed: null, shedAt: null };

/** Called while the house is plainly on grid power: note each zone's level. */
export function rememberLevels(states: HaState[]): void {
  const by = new Map(states.map((s) => [s.entity_id, s.state]));
  const levels: Record<string, HeatLevel> = {};
  for (const d of registry().devices) {
    const selector = d.category === "floor_heating" ? levelEntityId(d) : null;
    const level = selector ? levelFromState(by.get(selector)) : null;
    if (level) levels[d.id] = level;
  }
  if (Object.keys(levels).length === 0) return; // selectors unreadable: keep what we have
  const st = loadLoadshed();
  if (JSON.stringify(st.levels ?? {}) !== JSON.stringify(levels)) saveLoadshed({ ...st, levels });
}

function storePath(): string {
  if (process.env.LOADSHED_PATH) return process.env.LOADSHED_PATH;
  if (fs.existsSync("/data")) return "/data/loadshed.json";
  return path.join(process.cwd(), "loadshed.json");
}

export function loadLoadshed(): LoadshedState {
  return { ...DEFAULT_STATE, ...readJsonFile<Partial<LoadshedState>>(storePath(), {}) };
}

export function saveLoadshed(st: LoadshedState): void {
  writeJsonFile(storePath(), st);
}

interface Target {
  id: string;
  entityId: string;
  label: string;
  device: Device | null;
}

/** Every floor zone and towel rail in the map, and the boilers. */
export function shedTargets(): Target[] {
  const devices = registry().devices;
  const out: Target[] = devices
    .filter((d) => d.category === "floor_heating" || d.category === "towel_rail")
    .map((d) => ({ id: d.id, entityId: d.entityId, label: `${d.room} ${d.label}`.trim(), device: d }));
  for (const entityId of BOILER_ENTITIES) {
    const d = devices.find((x) => x.entityId === entityId) ?? null;
    out.push({ id: d?.id ?? entityId, entityId, label: d ? d.label : entityId.includes("roof") ? "Boiler (roof)" : "Boiler (6th floor)", device: d });
  }
  return out;
}

const relay = (entityId: string, on: boolean) =>
  callService("light", on ? "turn_on" : "turn_off", { entity_id: entityId });

function log(command: string, t: { id: string; entityId: string }, args: Record<string, unknown>, started: number, error?: string) {
  audit({
    ts: new Date().toISOString(), user: "loadshed", deviceId: t.id, entityId: t.entityId,
    command, args, ok: !error, durationMs: Date.now() - started, error,
  });
}

export interface ShedResult {
  /** Labels switched off (or back on). */
  done: string[];
  /** Labels that failed, with the reason. */
  failed: string[];
  saunaStopped?: boolean;
}

/** Onto the generator: switch off what is on, and remember it. */
export async function shedLoads(states: HaState[]): Promise<ShedResult> {
  const st = loadLoadshed();
  const result: ShedResult = { done: [], failed: [] };
  if (!st.enabled) return result;
  const by = new Map(states.map((s) => [s.entity_id, s.state]));
  // An outage inside an outage (the reading flapped): keep what is remembered.
  const shed: ShedItem[] = st.shed ? [...st.shed] : [];
  const known = new Set(shed.map((i) => i.id));

  for (const t of shedTargets()) {
    const selector = t.device ? levelEntityId(t.device) : null;
    const current = selector ? levelFromState(by.get(selector)) : null;
    // A selector Home Assistant reset to Off when it rebooted for the outage:
    // the level to come back to is the one last seen on grid power.
    const remembered = selector && current === "off" ? st.levels?.[t.id] : undefined;
    const level = current && current !== "off" ? current : remembered && remembered !== "off" ? remembered : null;
    const levelSet = current != null && current !== "off";
    const relayOn = by.get(t.entityId) === "on";
    if (selector ? !levelSet && !level && !relayOn : !relayOn) continue;
    const started = Date.now();
    try {
      if (selector && t.device && levelSet) await executeOnDevice(t.device, { command: "turn_off" });
      // At Off the levels automation leaves the relay alone, so a relay still
      // on (left on by the reboot) has to be switched off here.
      if (!selector || (!levelSet && relayOn)) await relay(t.entityId, false);
      if (!selector || level) {
        if (!known.has(t.id)) shed.push({ id: t.id, entityId: t.entityId, label: t.label, ...(level ? { level } : {}) });
        // Saved after each one: a crash mid-sweep must not forget what is already off.
        saveLoadshed({ ...loadLoadshed(), shed, shedAt: st.shedAt ?? new Date().toISOString() });
        result.done.push(t.label);
      } else {
        // Level Off and never known otherwise, but the relay was on: off for good.
        result.done.push(`${t.label} (relay was on with its level at Off; left off)`);
      }
      log("shed_off", t, { ...(level ? { level } : {}), ...(remembered ? { remembered: true } : {}), relayOn }, started);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.failed.push(`${t.label} (${error})`);
      log("shed_off", t, {}, started, error);
    }
  }

  // The sauna heater: stopped if it is heating, never restarted by this rule.
  if (saunaConfigured()) {
    const started = Date.now();
    try {
      if ((await saunaStatus()).poweredOn) {
        await saunaStop();
        result.saunaStopped = true;
        log("shed_sauna_stop", { id: "sauna__klafs_sauna", entityId: "virtual.sauna" }, {}, started);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.failed.push(`Sauna (${error})`);
      log("shed_sauna_stop", { id: "sauna__klafs_sauna", entityId: "virtual.sauna" }, {}, started, error);
    }
  }
  return result;
}

/** Back on the grid (or the rule paused): switch back on what was shed and still reads off. */
export async function restoreLoads(states: HaState[]): Promise<ShedResult> {
  const st = loadLoadshed();
  const result: ShedResult = { done: [], failed: [] };
  if (!st.shed?.length) {
    if (st.shed) saveLoadshed({ ...st, shed: null, shedAt: null });
    return result;
  }
  const by = new Map(states.map((s) => [s.entity_id, s.state]));
  const devices = registry().devices;
  const left: ShedItem[] = [];

  for (const item of st.shed) {
    const device = devices.find((d) => d.id === item.id) ?? null;
    const selector = device ? levelEntityId(device) : null;
    const started = Date.now();
    try {
      if (selector && device && item.level) {
        // Only a zone still at Off: a level someone chose meanwhile is theirs.
        if (levelFromState(by.get(selector)) === "off") {
          await executeOnDevice(device, { command: "set_heat_level", level: item.level });
          result.done.push(`${item.label} (${item.level})`);
          log("shed_restore", item, { level: item.level }, started);
        }
      } else if (by.get(item.entityId) === "off") {
        await relay(item.entityId, true);
        result.done.push(item.label);
        log("shed_restore", item, {}, started);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.failed.push(`${item.label} (${error})`);
      log("shed_restore", item, {}, started, error);
      left.push(item); // tried again on the next grid edge or pause
    }
  }
  saveLoadshed({ ...loadLoadshed(), shed: left.length ? left : null, shedAt: left.length ? st.shedAt : null });
  return result;
}

/** One paragraph for the power notification. */
export function shedSummary(kind: "shed" | "restored", r: ShedResult): string {
  const parts: string[] = [];
  if (kind === "shed") {
    if (r.done.length) parts.push(`Switched off to spare the generator: ${r.done.join(", ")}.`);
    if (r.saunaStopped) parts.push("The sauna heater was on and has been stopped; it will not restart by itself.");
    if (!r.done.length && !r.saunaStopped && !r.failed.length) parts.push("No floor heating, towel rail, boiler or sauna was on, so nothing was switched off.");
    if (r.done.length) parts.push("They come back on by themselves when the grid returns.");
  } else if (r.done.length) {
    parts.push(`Switched back on: ${r.done.join(", ")}.`);
  }
  if (r.failed.length) parts.push(`FAILED: ${r.failed.join("; ")}.`);
  return parts.join(" ");
}
