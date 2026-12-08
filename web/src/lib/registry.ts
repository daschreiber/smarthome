import fs from "node:fs";
import path from "node:path";
import { bedDeviceId, bedSides } from "./eightsleep";
import { noiseConfigured } from "./whitenoise";

/**
 * Device registry: loads the generated entity map (data/entity_map.json at the
 * repo root) and exposes stable application devices. The browser only ever
 * sees the application `id`, never raw Home Assistant entity IDs (see
 * IMPLEMENTATION_SPEC §6).
 */

export type Capability =
  | "on_off"
  | "brightness"
  | "open_close_stop"
  | "position"
  | "set_temperature"
  | "hvac_mode"
  | "fan_mode"
  | "volume"
  | "select_source"
  | "transport"
  | "vacuum_control"
  | "bed_level"
  | "heat_level"
  | "lock_unlock";

export interface MapRow {
  entity_id: string;
  domain: "light" | "cover" | "climate" | "media_player" | "vacuum" | "lock";
  original_name: string;
  display_name: string;
  room: string;
  floor: 5 | 6 | null;
  category: string;
  group: string;
  visible: boolean;
  /** CoolMaster indoor units behind this zone (climate commands bypass Control4). */
  coolmaster_units?: string[];
  /** Keeps its own card in the room view instead of collapsing into "Room lights". */
  pinned?: boolean;
  /** Locks: the separate battery sensor entity (Yale reports battery there,
   * not as a lock attribute); associated by build_entity_map.py. */
  battery_entity?: string;
  /** Other entity ids this device may be known by in HA. For rows written
   *  without an export to hand (a screenshot shows a device rename, not
   *  whether the entity id followed it): list every candidate and
   *  `reconcileEntityIds` keeps whichever HA has. No row needs it today —
   *  the Dining Frames (2026-09-09) were mapped this way and settled on
   *  2026-09-10 by reading HA's states directly. */
  entity_aliases?: string[];
  /** Power commands to this device are intents, not one-shot calls: the
   *  command route re-sends turn_on/turn_off while the entity still
   *  disagrees (lib/knxLights). Set on the Dining Frames, whose turn_on is a
   *  single Wake-on-LAN packet over Wi-Fi — on 2026-09-10 one screen woke on
   *  the first packet, one on the second, one not at all in two. */
  retry_power?: boolean;
  /** A second entity that can wake this device when its own turn_on can't:
   *  the Dining Frames' turn_on is a Wake-on-LAN packet their Wi‑Fi radio
   *  may ignore (Right never wakes; Left/Middle need two), so the re-assert
   *  escalates to this entity's turn_on — the SmartThings cloud channel the
   *  set keeps open in standby. turn_off and state stay on `entity_id`.
   *  Same shape as the lift TV (Cast for ON, Samsung for OFF, lib/liftwatch). */
  wake_entity?: string;
  /** A Samsung Frame used as a picture: on (in art mode) whenever the house
   *  is up, off at night. The house's Night and Morning scene switches fan
   *  out to every row with this flag (lib/artframes). The three Dining
   *  32" sets, the Den TV and the Lounge TV (2026-09-10). */
  art_frame?: boolean;
  /** The sensor that says whether an art_frame is showing pictures or
   *  television: SmartThings' `tvChannelName`, which reads `art` in art
   *  mode and the channel or input name otherwise. A Frame that is not in
   *  art is being watched, and a Night press leaves it alone. Set on the
   *  Den and Lounge TVs; the Dining sets are never used as televisions. */
  art_mode_entity?: string;
  /** An art_frame that only ever goes OFF with the house: Night, Exit and
   *  Exit floor darken it, no press switches it on (owner, 2026-09-22: the
   *  Den TV "can stay off" — its Morning wake landed it on television as
   *  often as on art). */
  art_frame_off_only?: boolean;
  /** Underfloor heating only: the Home Assistant selector that holds this
   *  relay's level (Off / Low / Medium / High), which an automation there
   *  turns into on-time each hour (lib/floorLevel). With it, the room's
   *  heating control picks a level instead of switching the relay. A relay
   *  registered under two rooms carries the same selector on both rows. */
  level_entity?: string;
}

export interface Device {
  id: string;
  entityId: string;
  kind: MapRow["domain"] | "sauna" | "heating" | "noise" | "bed";
  label: string;
  room: string;
  floor: 5 | 6 | null;
  group: string;
  category: string;
  visible: boolean;
  capabilities: Capability[];
  /** Safety-sensitive devices require an explicit confirm on every command. */
  requiresConfirmation?: boolean;
  /** See MapRow.coolmaster_units. */
  coolmasterUnits?: string[];
  /** See MapRow.pinned. */
  pinned?: boolean;
  /** See MapRow.battery_entity. */
  batteryEntity?: string;
  /** See MapRow.entity_aliases. */
  entityAliases?: string[];
  /** See MapRow.retry_power. */
  retryPower?: boolean;
  /** See MapRow.wake_entity. */
  wakeEntityId?: string;
  /** See MapRow.art_frame. */
  artFrame?: boolean;
  /** See MapRow.art_mode_entity. */
  artModeEntityId?: string;
  /** See MapRow.art_frame_off_only. */
  artFrameOffOnly?: boolean;
  /** See MapRow.level_entity. */
  levelEntityId?: string;
}

/** Shared app-wide slug: scene and automation ids use the same rules as
 *  device ids (apostrophes collapse, not underscore). */
export function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function capabilitiesFor(row: MapRow): Capability[] {
  switch (row.domain) {
    case "light":
      return row.category === "light_dimmer"
        ? ["on_off", "brightness"]
        : ["on_off"];
    case "cover":
      // Native HA KNX covers since 2026-07-26: open/close/stop plus real
      // position feedback (trusted when COVER_STATE_TRUSTED=1).
      return ["open_close_stop", "position"];
    case "climate":
      return ["set_temperature", "hvac_mode", "fan_mode"];
    case "media_player":
      // Control4 matrix zones have no turn_on and no play_media — a zone
      // wakes by selecting a source. The UI decides which controls to show
      // from the entity's live supported_features; unsupported service calls
      // are rejected by HA either way.
      return ["on_off", "volume", "select_source", "transport"];
    case "vacuum":
      return ["vacuum_control"];
    case "lock":
      return ["lock_unlock"];
  }
}

function loadRows(): MapRow[] {
  const candidates = [
    process.env.ENTITY_MAP_PATH,
    path.join(process.cwd(), "..", "data", "entity_map.json"),
    path.join(process.cwd(), "data", "entity_map.json"),
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  }
  throw new Error(
    `entity_map.json not found; looked in: ${candidates.join(", ")}`,
  );
}

export function buildDevices(rows: MapRow[]): Device[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    // App-level policy: underfloor heating valve relays are hidden in the
    // entity map as raw KNX plumbing, but the app surfaces them as a clean
    // per-room heating control. kind "heating" keeps them out of every
    // lights fan-out ("all lights off" must never touch the floor).
    if (row.category === "floor_heating") {
      const room = row.room || "whole_house";
      return {
        id: `${slug(room)}__underfloor_heating`,
        entityId: row.entity_id,
        kind: "heating" as const,
        label: "Underfloor heating",
        room: row.room,
        floor: row.floor,
        group: "Climate & Comfort",
        category: row.category,
        visible: true,
        // A zone with a level selector also takes Off / Low / Medium / High.
        capabilities: row.level_entity
          ? ["on_off" as const, "heat_level" as const]
          : ["on_off" as const],
        ...(row.level_entity ? { levelEntityId: row.level_entity } : {}),
      };
    }
    let id = `${slug(row.room || "whole_house")}__${slug(row.display_name)}`;
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) id = `${id}_${n + 1}`; // stable de-dup, order comes from the sorted map file
    return {
      id,
      entityId: row.entity_id,
      kind: row.domain,
      label: row.display_name,
      room: row.room,
      floor: row.floor,
      group: row.group,
      category: row.category,
      visible: row.visible,
      capabilities: capabilitiesFor(row),
      // Door locks are security-tier by policy (IMPLEMENTATION_SPEC Phase F):
      // every command confirms, regardless of what the map says.
      ...(row.domain === "lock" ? { requiresConfirmation: true } : {}),
      ...(row.coolmaster_units?.length ? { coolmasterUnits: row.coolmaster_units } : {}),
      ...(row.battery_entity ? { batteryEntity: row.battery_entity } : {}),
      ...(row.entity_aliases?.length ? { entityAliases: row.entity_aliases } : {}),
      ...(row.retry_power ? { retryPower: true } : {}),
      ...(row.wake_entity ? { wakeEntityId: row.wake_entity } : {}),
      ...(row.art_frame ? { artFrame: true } : {}),
      ...(row.art_mode_entity ? { artModeEntityId: row.art_mode_entity } : {}),
      ...(row.art_frame_off_only ? { artFrameOffOnly: true } : {}),
      ...(row.pinned ? { pinned: true } : {}),
    };
  });
}

/**
 * Settle aliased devices onto the entity id HA actually has. Called with a
 * fresh bulk-states read (the home snapshot fetches one anyway): a device
 * whose current entityId is absent while an alias is present switches to
 * the alias, and the id it left joins the alias list so it can switch back
 * if HA is later renamed the other way. Every later lookup, command, and
 * audit line uses the settled id, because the registry hands out the same
 * device objects. A device with neither id present is left alone — that is
 * an outage or a missing integration, not a rename.
 */
export function reconcileEntityIds(
  devices: Device[],
  present: (entityId: string) => boolean,
): string[] {
  const switched: string[] = [];
  for (const d of devices) {
    if (!d.entityAliases?.length || present(d.entityId)) continue;
    const live = d.entityAliases.find(present);
    if (!live) continue;
    const previous = d.entityId;
    d.entityAliases = [previous, ...d.entityAliases.filter((a) => a !== live)];
    d.entityId = live;
    switched.push(`${d.id}: ${previous} -> ${live}`);
  }
  return switched;
}

/**
 * Virtual devices live outside Home Assistant. The KLAFS sauna is driven by
 * its own service (see lib/sauna.ts); it appears here so the UI, command
 * layer, audit log, and later the conversational layer treat it uniformly.
 */
function virtualDevices(): Device[] {
  const devices: Device[] = [];
  if (process.env.SAUNA_BASE_URL && process.env.SAUNA_API_TOKEN) {
    devices.push({
      id: "sauna__klafs_sauna",
      entityId: "virtual.sauna",
      kind: "sauna",
      label: "Sauna",
      room: "Sauna",
      floor: 5,
      group: "Climate & Comfort",
      category: "sauna_heater",
      visible: true,
      capabilities: ["on_off", "set_temperature"],
      requiresConfirmation: true,
    });
  }
  // The white-noise machine (daschreiber/whitenoise): the app drives on/off
  // (the room's media_player joins/leaves the stream), controls sound type
  // and volume, and shows honest playing/idle state from the listener count.
  if (noiseConfigured()) {
    devices.push({
      id: "master_bedroom__white_noise",
      entityId: "virtual.white_noise",
      kind: "noise",
      // "Sleep sound", matching the Alexa/HA name (the entity was renamed to
      // dodge Amazon's Ambient Sounds phrase-hijack) — one vocabulary across
      // voice and screen. The id keeps the historical slug.
      label: "Sleep sound",
      room: "Master Bedroom",
      floor: 6,
      group: "Media",
      category: "noise_machine",
      visible: true,
      // on_off drives the room's Control4 zone (play/stop the stream) via HA;
      // volume is the stream's own level via the noise server.
      capabilities: ["on_off", "volume"],
    });
  }
  // Eight Sleep bed sides: the entities are REAL HA entities (unlike the
  // sauna), but their command surface is the eight_sleep integration's own
  // services, so kind "bed" is executed by lib/eightsleep, never by
  // buildServiceCall. One device per configured side.
  for (const s of bedSides()) {
    devices.push({
      id: bedDeviceId(s.side),
      entityId: s.targetEntity,
      kind: "bed",
      label: s.label,
      room: "Master Bedroom",
      floor: 6,
      group: "Climate & Comfort",
      category: "bed_side",
      visible: true,
      capabilities: ["on_off", "bed_level"],
    });
  }
  return devices;
}

let cache: { devices: Device[]; byId: Map<string, Device> } | null = null;

export function registry() {
  if (!cache) {
    const devices = [...buildDevices(loadRows()), ...virtualDevices()];
    cache = { devices, byId: new Map(devices.map((d) => [d.id, d])) };
  }
  return cache;
}

export function getDevice(id: string): Device | undefined {
  return registry().byId.get(id);
}
