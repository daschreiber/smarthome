import { buildServiceCall, type Command, type ServiceCall } from "./commands";
import { audit } from "./audit";
import { SLOW_SERVICE_TIMEOUT_MS, callService, getStates } from "./ha";
import type { Device } from "./registry";

/**
 * KNX light commands get dropped, and this house has said so twice already:
 * the installer's own changeover macro flips its relay **twice** "(KNX
 * reliability)" (lib/changeover), and holdUntil re-lights automation lights
 * that come back off (lib/scheduler). Until now the interactive path had no
 * such belt — one telegram, one hope.
 *
 * Owner symptom that made that a real defect (2026-07-30, Daniel's Study):
 * the study's dimmers — Study Spots and the two strips — obey **off** and
 * **dim** reliably, but a turn-on from cold lands maybe one tap in two.
 * "If I try a few times the strip comes on but the spots still don't."
 * The plain KNX *switch* channels in the same room (desk light, closet) were
 * never affected — it is the dimmer channels that lose the on.
 *
 * So a light command is treated as an INTENT, not a telegram: send it, watch
 * the read-back, and send it again while the light still disagrees. Two
 * details matter.
 *
 * 1. The retry ESCALATES for dimmers rather than just repeating. A bare
 *    `light.turn_on` reaches these Control4-fronted KNX dimmers as "ramp to
 *    full" with no level named; an explicit brightness is the shape the
 *    slider sends, and the slider is the control the owner reports as
 *    reliable. Same intent, different telegram — worth more than a rerun of
 *    the one that just vanished.
 * 2. It gives up. The hold loop's lesson (lib/scheduler): a re-assert that
 *    never stands down fights the person at the wall switch. Three attempts,
 *    then the command is recorded unverified and the card says so instead of
 *    showing a light that isn't lit.
 *
 * The same belt fits one more thing that drops its command: a TV whose
 * turn_on is a Wake-on-LAN packet. The Dining Frames (2026-09-10, driven
 * from HA's own Actions page): one screen woke on the first packet, one on
 * the second, one not at all in two — while turn_off landed every time.
 * Rows flagged `retry_power` in the map get `retryPolicy` below: same loop,
 * TV-shaped timings, and "agrees" read the media_player way.
 */

/** Total sends per command, including the first one. */
export const LIGHT_ATTEMPTS = 3;

/** How long a send gets to prove itself before the next one goes out. Control4
 *  publishes KNX status ~3.7s behind reality (COMMISSIONING_LOG 2026-07-16),
 *  so this is deliberately longer than a poll cycle: it must outlast feedback
 *  lag, or every command would re-assert against its own stale read. */
export const REASSERT_AFTER_MS = 4200;

/** Verification window for a retriable light command — three attempts at
 *  REASSERT_AFTER_MS apart, plus a last feedback cycle to land. */
export const LIGHT_VERIFY_MS = 16_000;

/** Only lights, and only the commands whose outcome a state read can prove. */
export function lightRetriable(device: Device, cmd: Command): boolean {
  return (
    device.kind === "light" &&
    (cmd.command === "turn_on" ||
      cmd.command === "turn_off" ||
      cmd.command === "set_brightness")
  );
}

/** Sends per TV power command, including the first. A magic packet that
 *  vanished twice is not going to appear on the third try either; three is
 *  where the lights stop too. */
export const TV_ATTEMPTS = 3;

/** A Frame that heard its packet takes several seconds to boot and the
 *  Samsung TV integration polls it on its own clock, so a re-send goes out
 *  only once a first packet has had a fair chance to show up as "on". A
 *  second packet at a set that is already booting costs nothing. */
export const TV_REASSERT_AFTER_MS = 7000;

/** Verification window for a TV power command: three sends at
 *  TV_REASSERT_AFTER_MS apart, plus a boot and a poll for the last one. */
export const TV_VERIFY_MS = 30_000;

/** Media players the map marks `retry_power`, and only their on/off — a
 *  volume or source command has a value to read back, not a state. */
export function powerRetriable(device: Device, cmd: Command): boolean {
  return (
    device.kind === "media_player" &&
    device.retryPower === true &&
    (cmd.command === "turn_on" || cmd.command === "turn_off")
  );
}

/**
 * Has the set done what was asked? A media_player has more states than a
 * light: a TV that came up reads "on", a receiver "idle" or "playing", and
 * some integrations say "standby" for off. Anything that is not off — and
 * not the two states that prove nothing — counts as awake; only off and
 * standby count as asleep.
 */
export function mediaAgrees(cmd: Command, state: string): boolean {
  const asleep = state === "off" || state === "standby";
  if (cmd.command === "turn_off") return asleep;
  return !asleep && state !== "unavailable" && state !== "unknown";
}

/** How a retriable command is chased: how many sends, how far apart, how
 *  long to keep watching, and what "it obeyed" looks like in a state read. */
export interface RetryPolicy {
  attempts: number;
  reassertAfterMs: number;
  verifyMs: number;
  agrees: (cmd: Command, state: string, brightness: number | null) => boolean;
  /** How long one send may block in HA before we give up waiting for its
   *  answer. Unset = the adapter's 5s. A Frame's turn_off is a held power
   *  key inside HA's handler and takes longer than that. */
  sendTimeoutMs?: number;
}

/** The policy for this device and command, or null when a single send and a
 *  plain read-back is all it gets. Lights keep their KNX timings; flagged
 *  media players get the slower TV ones. */
export function retryPolicy(device: Device, cmd: Command): RetryPolicy | null {
  if (lightRetriable(device, cmd)) {
    return {
      attempts: LIGHT_ATTEMPTS,
      reassertAfterMs: REASSERT_AFTER_MS,
      verifyMs: LIGHT_VERIFY_MS,
      agrees: lightAgrees,
    };
  }
  if (powerRetriable(device, cmd)) {
    return {
      attempts: TV_ATTEMPTS,
      reassertAfterMs: TV_REASSERT_AFTER_MS,
      verifyMs: TV_VERIFY_MS,
      agrees: (c, state) => mediaAgrees(c, state),
      sendTimeoutMs: SLOW_SERVICE_TIMEOUT_MS,
    };
  }
  return null;
}

/**
 * The call to send on attempt `attempt` (0 = the original). Dimmable lights
 * escalate a bare turn_on into an explicit full-brightness turn_on: Home
 * Assistant already ramps these dimmers to 100 when no level is given, so
 * this changes the telegram's shape without changing what was asked for.
 */
export function reassertCall(device: Device, cmd: Command, attempt: number): ServiceCall {
  const base = buildServiceCall(device, cmd);
  if (attempt === 0) return base;
  if (cmd.command !== "turn_on") return base;
  // A TV with a wake entity has two roads to "on", and the re-asserts
  // alternate between them. The local one is Home Assistant's Wake-on-LAN
  // packet (the "Frames: wake over the network" automation, 2026-12-18): it
  // works with the internet down, but a set's Wi-Fi radio may drop a packet,
  // so it is worth repeating. The other is the wake entity, SmartThings'
  // cloud standby channel, which was the only road from 2026-12-11 until
  // SmartThings began refusing it ("API quota exceeded", 2026-12-16) and
  // every re-assert went nowhere. Odd attempts stay local, even ones go to
  // the cloud. State is still read from the device's own entity.
  if (device.kind === "media_player" && device.wakeEntityId) {
    return attempt % 2 === 1
      ? base
      : { domain: "media_player", service: "turn_on", data: { entity_id: device.wakeEntityId } };
  }
  if (!device.capabilities.includes("brightness")) return base;
  return { ...base, data: { ...base.data, brightness_pct: 100 } };
}

/**
 * Has the light done what was asked? "on" is not proof for a dim: a fixture
 * already alight satisfies the state check the instant the command is sent,
 * so a dropped brightness telegram would count as success and never be
 * re-asserted. The level has to be read back too.
 *
 * A light that reports no brightness at all is taken at its word on state
 * alone — better than re-asserting forever at an integration that simply
 * doesn't echo levels. Tolerance matches the card's: HA round-trips
 * brightness through a 0-255 scale, so percentages don't land exactly.
 */
export function lightAgrees(cmd: Command, state: string, brightness: number | null): boolean {
  if (cmd.command === "turn_off") return state === "off";
  if (state !== "on") return false;
  if (cmd.command !== "set_brightness" || brightness == null) return true;
  return Math.abs(Math.round((brightness / 255) * 100) - cmd.brightnessPct) <= 2;
}

/**
 * Whose command a light is currently obeying. A verification loop runs for up
 * to 16s in the background, which is ample time for the owner to change their
 * mind — and a loop that re-asserts a superseded intent doesn't just waste a
 * telegram, it UNDOES the newer command (tap on, tap off, and the stale
 * turn_on verifier reads "off" as a contradiction and lights it again). So
 * every light command claims the device first, and every re-assert and every
 * verdict is gated on still holding that claim.
 */
const claims = new Map<string, number>();

/** Take the device: any verifier still running on it stands down. Supersedes
 *  the previous verdict too — the card must follow THIS command, not the last. */
export function claimLight(deviceId: string): number {
  const token = (claims.get(deviceId) ?? 0) + 1;
  claims.set(deviceId, token);
  unverified.delete(deviceId);
  return token;
}

export function holdsClaim(deviceId: string, token: number): boolean {
  return claims.get(deviceId) === token;
}

/**
 * Commands that were sent, retried, and still never showed up in the light's
 * own state. The UI polls this through /api/home so a card can stop claiming
 * a light is on when the house disagrees — without it the optimistic overlay
 * holds "on" for its full window and the owner's next tap sends turn_OFF,
 * which is exactly what "I tried a few times and nothing happened" is made
 * of. In-memory on purpose (single service, same as changeoverStatus).
 */
interface UnverifiedCommand {
  command: string;
  ts: string;
}

const unverified = new Map<string, UnverifiedCommand>();

/** A mark older than this is history, not news: the card stops flagging it. */
export const UNVERIFIED_TTL_MS = 90_000;

export function noteUnverified(deviceId: string, command: string): void {
  unverified.set(deviceId, { command, ts: new Date().toISOString() });
}

export function clearUnverified(deviceId: string): void {
  unverified.delete(deviceId);
}

/** The state a light command is trying to produce. */
export function wantedState(command: string): "on" | "off" {
  return command === "turn_off" ? "off" : "on";
}

/**
 * `liveState` retires a mark the house has since overtaken: a light that got
 * there in the end — a late telegram, or someone at the wall switch — is not
 * a light that ignored you, and the card should stop saying so.
 */
export function unverifiedFor(
  deviceId: string,
  liveState?: string,
  now = Date.now(),
): UnverifiedCommand | null {
  const u = unverified.get(deviceId);
  if (!u) return null;
  if (now - Date.parse(u.ts) > UNVERIFIED_TTL_MS || liveState === wantedState(u.command)) {
    unverified.delete(deviceId);
    return null;
  }
  return u;
}

/** Test seam only. */
export function resetUnverified(): void {
  unverified.clear();
  claims.clear();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The room-sweep counterpart to the single-device verification in the command
 * route: "Room lights on" fans one request across a room's fixtures, and each
 * of those telegrams can go missing on its own. Runs in the background after
 * the route has already answered — the caller must not await it.
 *
 * Only POSITIVE evidence moves a light out of the pending set (the hold
 * loop's rule, lib/scheduler): an entity reading unavailable is not proof of
 * anything, in either direction.
 */
export async function verifyLightSweep(
  targets: Device[],
  cmd: Command,
  user: string,
  room: string | null,
  tokens: Map<string, number>,
): Promise<void> {
  const lights = targets.filter((d) => lightRetriable(d, cmd));
  if (lights.length === 0) return;
  const started = Date.now();
  const deadline = started + LIGHT_VERIFY_MS;
  const attempts = new Map(lights.map((d) => [d.id, 1]));
  const lastSent = new Map(lights.map((d) => [d.id, started]));
  const mine = (d: Device) => holdsClaim(d.id, tokens.get(d.id) ?? -1);
  let waiting = [...lights];

  for (;;) {
    await sleep(900);
    const states = new Map(
      (await getStates().catch(() => [])).map((s) => [s.entity_id, s]),
    );
    const agreed = (d: Device) => {
      const s = states.get(d.entityId);
      if (!s) return false;
      const b = s.attributes.brightness;
      return lightAgrees(cmd, s.state, typeof b === "number" ? b : null);
    };
    // A light someone has since re-commanded is no longer this sweep's
    // business — drop it rather than fight the newer intent.
    waiting = waiting.filter((d) => mine(d) && !agreed(d));
    if (waiting.length === 0 || Date.now() >= deadline) break;
    for (const d of waiting) {
      // Re-send only where the light positively contradicts the command; a
      // missing or unavailable read gets waited out, not shouted at.
      const seen = states.get(d.entityId)?.state;
      if (seen == null || seen === "unavailable" || seen === "unknown") continue;
      const n = attempts.get(d.id)!;
      if (n >= LIGHT_ATTEMPTS || Date.now() - lastSent.get(d.id)! < REASSERT_AFTER_MS) continue;
      const call = reassertCall(d, cmd, n);
      await callService(call.domain, call.service, call.data).catch(() => {});
      attempts.set(d.id, n + 1);
      lastSent.set(d.id, Date.now());
    }
  }

  const stuck = new Set(waiting.map((d) => d.id));
  for (const d of lights) {
    if (!mine(d)) continue; // a newer command owns this light's verdict now
    if (stuck.has(d.id)) noteUnverified(d.id, cmd.command);
    else clearUnverified(d.id);
  }
  const retried = [...attempts.entries()].filter(([, n]) => n > 1);
  if (stuck.size === 0 && retried.length === 0) return; // nothing worth a line
  audit({
    ts: new Date().toISOString(),
    user,
    deviceId: room ? `system:lighting:${room}` : "system:lighting",
    entityId: "system.lighting",
    command: `${cmd.command}_verify`,
    args: {
      targets: lights.length,
      reasserted: Object.fromEntries(retried.map(([id, n]) => [id, n - 1])),
      unverified: [...stuck],
    },
    ok: stuck.size === 0,
    durationMs: Date.now() - started,
    error: stuck.size ? `never obeyed ${cmd.command}: ${[...stuck].join(", ")}` : undefined,
  });
}
