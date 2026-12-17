import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";
import { slug, type Device } from "./registry";
import { HOUSE_MODES } from "./houseModes";
import type { HaState } from "./ha";
import { isRetired } from "./retired";

/**
 * App-level scenes: snapshots of device states, stored as JSON (point
 * SCENES_PATH at the persistent volume in production) and replayed through
 * the typed command layer. Deliberately app-level rather than HA-native:
 * the HA token is non-admin (least privilege), and app-level scenes are
 * role-gateable and audited like everything else.
 *
 * Captured domains: lights (on/off + brightness), covers (open/closed),
 * climate set-points. Media is excluded (transient sources make snapshots
 * misleading); the sauna is excluded by safety policy.
 */

export interface SceneState {
  deviceId: string;
  command: Record<string, unknown>;
}

export interface Scene {
  id: string;
  name: string;
  room: string | null;
  createdBy: string;
  createdAt: string;
  states: SceneState[];
}

function scenesPath(): string {
  return process.env.SCENES_PATH || path.join(process.cwd(), "scenes.json");
}

function load(): Scene[] {
  return readJsonFile<Scene[]>(scenesPath(), []);
}

function save(scenes: Scene[]): void {
  writeJsonFile(scenesPath(), scenes);
}

export function listScenes(): Scene[] {
  return load();
}

export function getScene(id: string): Scene | undefined {
  return load().find((s) => s.id === id);
}

export function deleteScene(id: string): void {
  const scenes = load();
  if (!scenes.some((s) => s.id === id)) throw new Error("no such scene");
  save(scenes.filter((s) => s.id !== id));
}

/**
 * Drop every stored step for the given devices, in every scene (a device
 * retired for good, lib/retired). Returns how many steps were removed.
 */
export function removeDevicesFromScenes(deviceIds: string[]): number {
  if (!deviceIds.length) return 0;
  const gone = new Set(deviceIds);
  const scenes = load();
  let removed = 0;
  for (const scene of scenes) {
    const kept = scene.states.filter((st) => !gone.has(st.deviceId));
    removed += scene.states.length - kept.length;
    scene.states = kept;
  }
  if (removed) save(scenes);
  return removed;
}

/**
 * Surgical edit: replace ONE device's commands inside a scene, leaving
 * every other device untouched ("fix the sauna in Pre-workout, nothing
 * else changes"). Empty commands removes the device from the scene.
 * Validation against the command schema and device capabilities lives in
 * the route; this is pure storage.
 */
export function updateSceneDevice(
  sceneId: string,
  deviceId: string,
  commands: Array<Record<string, unknown>>,
): Scene {
  const scenes = load();
  const scene = scenes.find((s) => s.id === sceneId);
  if (!scene) throw new Error("no such scene");
  const kept = scene.states.filter((st) => st.deviceId !== deviceId);
  scene.states = [...kept, ...commands.map((command) => ({ deviceId, command }))];
  if (scene.states.length === 0) throw new Error("a scene can't be emptied — delete it instead");
  save(scenes);
  return scene;
}

/**
 * Pure: derive the replayable command list from live device+state data.
 * Exported for tests.
 */
export function buildSceneStates(
  devices: Device[],
  states: Map<string, HaState>,
): SceneState[] {
  const out: SceneState[] = [];
  for (const d of devices) {
    if (!d.visible) continue;
    // A retired device (lib/retired) never enters a scene.
    if (isRetired(d)) continue;
    const s = states.get(d.entityId);
    if (!s || s.state === "unavailable" || s.state === "unknown") continue;
    if (d.kind === "light" && d.category !== "scene_switch") {
      if (s.state === "on") {
        const br = typeof s.attributes.brightness === "number"
          ? Math.max(1, Math.round(((s.attributes.brightness as number) / 255) * 100))
          : null;
        out.push({
          deviceId: d.id,
          command: br != null && d.capabilities.includes("brightness")
            ? { command: "set_brightness", brightnessPct: br }
            : { command: "turn_on" },
        });
      } else {
        out.push({ deviceId: d.id, command: { command: "turn_off" } });
      }
    } else if (d.kind === "cover") {
      // Covers are NOT captured from state — originally because the C4
      // position feedback was frozen; positions are real since the KNX
      // repoint (COVER_STATE_TRUSTED), but the explicit-choice design is
      // kept: the capturer declares shades open/closed at capture time
      // (the route appends them), which reads intent rather than whatever
      // position the shades happened to be in. Revisit if position-true
      // scene capture is ever wanted.
      continue;
    } else if (d.kind === "climate") {
      // Capture the power state too: a scene that only sets 16° on a unit
      // that happens to be off cools nothing. Apply runs a device's
      // commands in order (turn_on, then the setpoint).
      if (s.state === "off") {
        out.push({ deviceId: d.id, command: { command: "turn_off" } });
      } else {
        out.push({ deviceId: d.id, command: { command: "turn_on" } });
        const target = s.attributes.temperature;
        if (typeof target === "number" && target >= 10 && target <= 32) {
          out.push({ deviceId: d.id, command: { command: "set_temperature", temperature: target } });
        }
      }
    }
    // media deliberately not captured (transient sources); the sauna is
    // captured by the route (its state lives at KLAFS, not in HA) and only
    // ever replays behind an explicit per-apply confirmation
  }
  return out;
}

export function createScene(
  name: string,
  room: string | null,
  createdBy: string,
  states: SceneState[],
): Scene {
  const clean = name.trim();
  if (!clean) throw new Error("scene needs a name");
  if (states.length === 0) throw new Error("nothing capturable in this room right now");
  const scenes = load();

  // Same name = same scene: capturing "Pre-workout" in the Gym and then
  // again in the Sauna composes ONE multi-room scene (new capture replaces
  // that room's devices, other rooms' states survive). room goes null once
  // it spans rooms.
  const existing = scenes.find((s) => s.name.toLowerCase() === clean.toLowerCase());
  if (existing) {
    // Same-name compose is for building ONE multi-room scene, which only makes
    // sense within a single owner. Capturing over a scene someone else created
    // would silently mutate their record, so require ownership.
    if (existing.createdBy !== createdBy) {
      throw new Error(`a scene named "${existing.name}" already belongs to another user — pick a different name`);
    }
    const captured = new Set(states.map((st) => st.deviceId));
    existing.states = [...existing.states.filter((st) => !captured.has(st.deviceId)), ...states];
    if (existing.room !== room) existing.room = null;
    save(scenes);
    return existing;
  }

  // The whole-house modes are scenes by id too (lib/houseModes, offered by
  // the MCP server): a capture named "Mode Night" must not land on
  // `mode_night` and shadow the Night switch, so those ids are reserved.
  const reserved = new Set(HOUSE_MODES.map((m) => m.id));
  const taken = (candidate: string) => reserved.has(candidate) || scenes.some((s) => s.id === candidate);
  let id = slug(clean) || "scene";
  let n = 2;
  while (taken(id)) id = `${slug(clean) || "scene"}_${n++}`;
  const scene: Scene = {
    id, name: clean, room, createdBy,
    createdAt: new Date().toISOString(),
    states,
  };
  scenes.push(scene);
  save(scenes);
  return scene;
}
