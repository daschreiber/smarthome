import fs from "node:fs";
import { writeJsonFile } from "./store";
import path from "node:path";
import { audit } from "./audit";
import { executeOnDevice } from "./execute";
import { getState, getStates, type HaState } from "./ha";
import { registry, type Device } from "./registry";
import { TV_LIFT_ENTITY, liftSleepState } from "./sleepwatch";

/**
 * TV follower: the Master Bedroom TV runs in unison with its ceiling lift
 * (owner request 2026-08-29 — the house has always worked this way; the
 * original link was Control4-side programming that stopped working and
 * is not held in this stack). Whenever the lift comes DOWN — keypad,
 * app, or Control4 — the TV turns on; whenever it goes back UP, the TV
 * turns off. Working since 2026-09-04.
 *
 * The same lowering also turns OFF the room's wall Frame ("Wall TV",
 * owner request 2026-09-25): two screens in one bedroom is one too many.
 * Only on the down edge, only when the wall set affirmatively reads on
 * (a Frame's off is a held power key — never sent at a set that is
 * already off or unreadable), and never the other way: raising the lift
 * does not turn the wall TV back on. See wallTvOffOnLower.
 *
 * A standing house rule like Sleep sense and the Sauna follower, NOT a
 * user-authored automation: the trigger is the lift relay's STATE, which
 * the step builder can't express. Evaluated on the scheduler's 30s tick
 * (before Sleep sense, so a bedtime off lands before the noise starts).
 *
 * THE TWO TV ENTITIES — the fact that took five field rounds to learn
 * (COMMISSIONING_LOG 2026-08-30 … 2026-09-04):
 * - `media_player.55_qled` is the TV's Google CAST receiver. Its "on"
 *   launches the receiver and HDMI-CEC wakes the TV onto the Home
 *   Assistant Cast screen (the household likes landing there) — so it is
 *   the ON target. Its "off" merely quits the cast and cannot power a TV
 *   down; it is never the off target once the real one is known.
 * - The Samsung TV integration's own media_player ("Master Bedroom Lift
 *   TV", added 2026-09-04) is the real power control and the power TRUTH.
 *   The follower DISCOVERS it among HA's states (discoverTvPowerCandidates:
 *   a media_player named for this TV with turn_off + select_source, never
 *   the Cast receiver or a Control4 zone), remembers it in its state file,
 *   and offers a choice on the Automations card if several match — the
 *   house has two 55" QLEDs. LIFTWATCH_TV_ENTITY pins one explicitly;
 *   LIFTWATCH_OFF_ENTITY redirects only the off.
 * - The remembered entity SURVIVES a Home Assistant restart (2026-12-04).
 *   While HA boots its API answers "no such entity" for every entity whose
 *   integration has not loaded yet; the follower used to read that as
 *   "the integration was removed" and forgot the TV on the spot. After the
 *   2026-12-01 outage (and the recovery restarts that followed) it did
 *   exactly that, rediscovery found two TVs named like the bedroom set
 *   (the gym's 55" QLED matches too since 2026-09-27), refused to guess,
 *   and every off went to the Cast receiver — the lift stowed with the
 *   TV still on. Now a "not found" must persist for TV_POWER_FORGET_MS
 *   before the entity is forgotten (a boot is minutes; a removal is for
 *   good), the forgotten id is kept as tvPowerLast and re-adopted the
 *   moment it is among the candidates again, and among several candidates
 *   the one the owner named for the lift ("Master Bedroom Lift TV") is
 *   taken without a pick — a label, not a guess.
 *
 * Deliberate semantics, same philosophy as the rest of the house:
 * - The ON side is an EDGE, never a level: the TV comes on exactly once
 *   per lowering. Someone who turns it off by remote with the lift still
 *   down is a human making a choice — the follower never relights it.
 * - The OFF side is the edge plus a bounded budget per stow (default ONE
 *   command, LIFTWATCH_OFF_ATTEMPTS up to MAX_OFF_ATTEMPTS): a power key
 *   is a toggle, so the follower never retries blind; with a budget above
 *   one it re-sends only while the TV affirmatively reads "on" — a TV ON
 *   inside the ceiling is never a human's choice. The budget is tied to
 *   the entity it was spent on (offVia), so a change of target starts
 *   fresh. A stranded-on TV found after a restart gets its one off.
 * - A CIRCUIT BREAKER: BREAKER_EDGES lift edges inside BREAKER_WINDOW_MS
 *   means something is fighting (the 2026-08-30 lift oscillation, which
 *   was Control4's own doing, not this rule's) — the follower stops
 *   commanding for BREAKER_COOLDOWN_MS, audits the trip once, and keeps
 *   tracking the baseline. A human never moves a ceiling lift six times
 *   in five minutes.
 * - Unknown is not "up": an unreadable lift state holds the last known
 *   baseline instead of inventing an edge. Same after a restart: the first
 *   readable state only sets the baseline, it never acts — a deploy
 *   mid-movie must not power-cycle the TV. Unknown TV state never triggers
 *   the enforcement. The state file lives on the /data volume by default
 *   so a deploy does not wipe the baseline.
 *
 * Polarity rides the same knob as Sleep sense: SLEEPWATCH_LIFT_STATE names
 * the relay state that means "stowed" (default "off" — proven nightly by
 * the sleep watcher arming), and "down" is the other one. One knob, so the
 * two rules can never disagree about which way the TV went.
 */

/** The TV's Google Cast receiver (NOT the Samsung's TV control — see the
 *  header). Hidden from the room's cards since 2026-07-22. It is the ON
 *  command's target: launching the receiver wakes the TV over HDMI-CEC
 *  onto the Home Assistant Cast screen. It is the power truth and the
 *  off target only until the Samsung entity is discovered or pinned. */
export const TV_ENTITY = "media_player.55_qled";

/** The Samsung TV integration's own media_player for this TV, once it is
 *  configured in HA: LIFTWATCH_TV_ENTITY, else the one the follower
 *  DISCOVERED (see discoverTvPowerEntity) and remembered in its state.
 *  Real power control and real power truth — the Cast entity has
 *  neither. Empty until then. */
export function tvPowerEntity(): string {
  return process.env.LIFTWATCH_TV_ENTITY || loadLiftwatch().tvPower || "";
}

/** How the TV's own entity is recognized among HA's states once the
 *  Samsung TV integration is added: a media_player that is not the Cast
 *  receiver, is named for this TV (the Cast receiver is "55\" QLED"; the
 *  Samsung integration names its entity after the same TV, after the
 *  model code — QE55Q70DATXSQ — or after whatever the owner typed at
 *  "Name and assign": "Master Bedroom Lift TV", 2026-09-04), and
 *  advertises turn_off AND select_source — the Cast receiver has no
 *  source selection, the Control4 zones are not named for the TV. */
const TV_NAME =
  /\b55\b[\s\S]*qled|qled[\s\S]*\b55\b|\b(?:qe|qn|ue|gq)55|\blift\b|master\s*bedroom[\s\S]*\btv\b/i;
const FEATURE_TURN_OFF = 256;
const FEATURE_SELECT_SOURCE = 2048;

export interface TvCandidate {
  entityId: string;
  name: string;
}

/** Every media_player that could be this TV's own entity. The house has
 *  more than one 55" QLED (2026-09-04: two Samsung Smart TVs discovered,
 *  both named "55\" QLED"), so this is a LIST — one match is adopted,
 *  several are offered to the owner on the Automations card, never
 *  guessed: the wrong pick would switch off a TV in another room. */
export function discoverTvPowerCandidates(states: HaState[]): TvCandidate[] {
  return states
    .filter((s) => s.entity_id.startsWith("media_player."))
    .filter((s) => s.entity_id !== TV_ENTITY && s.entity_id !== C4_ROOM_ENTITY)
    .filter((s) => TV_NAME.test(String(s.attributes.friendly_name ?? "")))
    .filter((s) => {
      const f = Number(s.attributes.supported_features ?? 0);
      return (f & FEATURE_TURN_OFF) !== 0 && (f & FEATURE_SELECT_SOURCE) !== 0;
    })
    .map((s) => ({ entityId: s.entity_id, name: String(s.attributes.friendly_name ?? s.entity_id) }))
    .sort((a, b) => a.entityId.localeCompare(b.entityId));
}

/** The one unambiguous match, or null (none, or more than one). */
export function discoverTvPowerEntity(states: HaState[]): string | null {
  return resolveTvPowerCandidate(discoverTvPowerCandidates(states)).entityId;
}

/** Why a candidate was adopted — audited, so the Activity log says
 *  whether the follower found one TV, took back the one it knew, or
 *  trusted the owner's own name for the lift set. */
export type TvPowerAdoption = "unique" | "readopted" | "named_lift";

/** The owner's own label for the lift set ("Master Bedroom Lift TV",
 *  typed at HA's "Name and assign", 2026-09-04). The gym's and the other
 *  55" QLEDs carry no such word. */
const LIFT_NAME = /\blift\b/i;

/**
 * Which candidate is the bedroom TV, when the scan found several:
 *  1. one candidate → it;
 *  2. the entity the follower knew before it was forgotten (`last`), if
 *     it is among them — HA merely restarted;
 *  3. exactly one candidate named for the lift — the owner's label;
 *  4. otherwise nobody: the Automations card asks.
 * Never a guess between look-alike names: the wrong pick would switch off
 * a TV in another room.
 */
export function resolveTvPowerCandidate(
  candidates: TvCandidate[],
  last?: string,
): { entityId: string | null; reason: TvPowerAdoption | null } {
  if (candidates.length === 1) return { entityId: candidates[0].entityId, reason: "unique" };
  if (candidates.length === 0) return { entityId: null, reason: null };
  if (last && candidates.some((c) => c.entityId === last)) return { entityId: last, reason: "readopted" };
  const lifts = candidates.filter((c) => LIFT_NAME.test(c.name));
  if (lifts.length === 1) return { entityId: lifts[0].entityId, reason: "named_lift" };
  return { entityId: null, reason: null };
}

/** The owner's pick among several candidates (Automations card). Only a
 *  candidate the last scan actually saw is accepted. */
export function pickTvPower(entityId: string): boolean {
  const st = loadLiftwatch();
  if (!(st.tvPowerCandidates ?? []).some((c) => c.entityId === entityId)) return false;
  saveLiftwatch({ ...st, tvPower: entityId });
  return true;
}

/** Discovery runs on the tick only while nothing names the TV's entity,
 *  at most this often — one bulk states read every few minutes is cheap,
 *  and the moment the integration is added the follower switches over
 *  by itself (no Railway variable, no entity map edit). */
export const TV_POWER_SCAN_MS = 5 * 60_000;

async function maybeDiscoverTvPower(nowMs: number): Promise<void> {
  if (process.env.LIFTWATCH_TV_ENTITY) return;
  const st = loadLiftwatch();
  if (st.tvPower) return;
  if (nowMs - (st.tvPowerScanMs ?? 0) < TV_POWER_SCAN_MS) return;
  let states: unknown;
  try {
    states = await getStates();
  } catch {
    return; // HA unreachable: try again next scan window
  }
  if (!Array.isArray(states)) return;
  const candidates = discoverTvPowerCandidates(states as HaState[]);
  // Re-read after the await (a toggle may have rewritten the file).
  const fresh = loadLiftwatch();
  const { entityId: found, reason } = resolveTvPowerCandidate(candidates, fresh.tvPowerLast);
  saveLiftwatch({
    ...fresh,
    tvPowerScanMs: nowMs,
    tvPowerCandidates: candidates,
    ...(found ? { tvPower: found } : {}),
  });
  if (!found && candidates.length > 1 && JSON.stringify(fresh.tvPowerCandidates) !== JSON.stringify(candidates)) {
    console.log(`[liftwatch] ${candidates.length} TVs match — the owner picks on the Automations card:`, candidates);
  }
  if (found) {
    audit({
      ts: new Date().toISOString(), user: "liftwatch", deviceId: "automations",
      entityId: "liftwatch", command: "lift_tv_power_found", args: { entity: found, reason, candidates: candidates.length },
      ok: true, durationMs: 0,
    });
    console.log(`[liftwatch] found the TV's own entity: ${found} (${reason}) — off and power truth move to it`);
  }
}

/** How long HA must keep answering "no such entity" for the remembered TV
 *  before the follower concludes the integration is gone. A Home Assistant
 *  boot answers that for every not-yet-loaded entity and takes minutes
 *  (the 2026-12-02 core update: about two; a Control4 timeout can add
 *  more); an integration someone removed stays removed. */
export const TV_POWER_FORGET_MS = 15 * 60_000;

/**
 * Pure: the state after one read of the remembered TV entity. `present` is
 * true when HA returned a state, false when it answered "no such entity"
 * (404), null when the read failed (HA unreachable — says nothing about
 * the entity). An env-pinned entity is the operator's call and never
 * touched here; callers skip this when LIFTWATCH_TV_ENTITY is set.
 *
 * An entity coming back after an absence also gets a fresh off budget: a
 * stow during the absence spent its one attempt on an entity HA did not
 * have (the call failed, the TV never heard it), and without the reset
 * the enforcement would leave a TV reading "on" inside the ceiling until
 * the next lift cycle (Codex review, 2026-12-04).
 */
export function tvPowerAfterRead(
  st: LiftwatchState,
  present: boolean | null,
  nowMs: number = Date.now(),
): LiftwatchState {
  if (!st.tvPower || present === null) return st;
  if (present) {
    if (st.tvPowerMissingSince === undefined) return st;
    const { tvPowerMissingSince: _seen, ...rest } = st;
    void _seen;
    return { ...rest, offAttempts: 0 };
  }
  const since = st.tvPowerMissingSince ?? nowMs;
  if (nowMs - since < TV_POWER_FORGET_MS) return { ...st, tvPowerMissingSince: since };
  // Gone for good (as far as the follower can tell): fall back to the Cast
  // receiver, keep the id so a reappearance is taken back without a pick.
  const { tvPower, tvPowerMissingSince: _gone, ...rest } = st;
  void _gone;
  return { ...rest, tvPowerLast: tvPower };
}

/** Whose state answers "does the panel read on?": the Samsung entity when
 *  configured, else the Cast receiver (which only knows whether it is
 *  casting). */
export function tvTruthEntity(): string {
  return tvPowerEntity() || TV_ENTITY;
}

/** The master bedroom wall Frame ("Wall TV", mapped 2026-09-24). It is
 *  switched off when the lift comes down; nothing else here touches it. */
export const WALL_TV_ENTITY = "media_player.tv_in_master_bedroom_wall_qe43ls03bguxsq";

export function wallTvDevice(): Device | null {
  return registry().devices.find((d) => d.entityId === WALL_TV_ENTITY) ?? null;
}

/** The Control4 zone for the room: `turn_off` is Control4's Room Off —
 *  the way the house's original lift programming powered the TV down. */
export const C4_ROOM_ENTITY = "media_player.master_bedroom";

export interface LiftwatchState {
  enabled: boolean;
  /** Last KNOWN lift position (true = down); null = no baseline yet
   *  (fresh install or restart before the first readable state). */
  lastDown: boolean | null;
  /** turn_off attempts spent this stow (lift-up) episode; reset whenever
   *  the lift is down. Bounds the off-enforcement. */
  offAttempts?: number;
  /** The entity the current stow's off attempts were spent on. A change
   *  of off target (env or a new build) resets the count — a budget spent
   *  on Room Off must not block the first Samsung off (Codex review,
   *  2026-09-04). */
  offVia?: string;
  /** Recent lift edges (ms epoch), pruned to BREAKER_WINDOW_MS — the
   *  breaker's evidence. */
  edges?: number[];
  /** While now < this (ms epoch) the breaker is open: no commands. */
  breakerUntil?: number;
  /** The TV's own (Samsung TV integration) media_player, as discovered
   *  among HA's states — see discoverTvPowerEntity. */
  tvPower?: string;
  /** When discovery last scanned (ms epoch). */
  tvPowerScanMs?: number;
  /** What the last scan saw; more than one = the owner picks. */
  tvPowerCandidates?: TvCandidate[];
  /** Since when (ms epoch) HA has answered "no such entity" for tvPower;
   *  absent while it answers. Forgotten only past TV_POWER_FORGET_MS. */
  tvPowerMissingSince?: number;
  /** The entity last known as the TV, kept when it was forgotten so a
   *  reappearance is re-adopted without a pick. */
  tvPowerLast?: string;
}

const DEFAULT_STATE: LiftwatchState = { enabled: true, lastDown: null };

/** Ceiling on off commands per stow episode; the live budget is
 *  offAttemptsAllowed() (LIFTWATCH_OFF_ATTEMPTS). The up-edge spends the
 *  first; the enforcement spends the rest while the TV still reads "on". */
export const MAX_OFF_ATTEMPTS = 3;

/** Off commands per stow. Default 1 (2026-09-04): a power key is a toggle,
 *  so a retry against a lagging "on" can relight the panel — one command
 *  per stow until the TV is proven to honor a single off. Raise to 2–3 to
 *  bring back the enforcement (the restart-hole cover) once it is. */
export function offAttemptsAllowed(): number {
  const raw = Number(process.env.LIFTWATCH_OFF_ATTEMPTS);
  const n = Number.isFinite(raw) ? Math.floor(raw) : 1;
  return Math.min(MAX_OFF_ATTEMPTS, Math.max(1, n));
}

/** Lift edges inside the window that mean "something is fighting". A
 *  human testing open/close twice is four; the 2026-08-30 oscillation
 *  was dozens. */
export const BREAKER_EDGES = 6;
export const BREAKER_WINDOW_MS = 5 * 60_000;
export const BREAKER_COOLDOWN_MS = 10 * 60_000;

/** The state file: LIFTWATCH_PATH, else the Railway volume when it is
 *  mounted (a deploy must not wipe the baseline — 2026-09-04, when every
 *  test came minutes after a deploy), else the working directory. */
function storePath(): string {
  if (process.env.LIFTWATCH_PATH) return process.env.LIFTWATCH_PATH;
  if (fs.existsSync("/data")) return "/data/liftwatch.json";
  return path.join(process.cwd(), "liftwatch.json");
}

export function loadLiftwatch(): LiftwatchState {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), "utf8")) as Partial<LiftwatchState>;
    return { ...DEFAULT_STATE, ...raw };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export function saveLiftwatch(st: LiftwatchState): void {
  writeJsonFile(storePath(), st);
}

/** The TV the lift carries, from the registry (visible:false there — the
 *  follower drives it even though the room shows no card for it). */
export function tvDevice(): Device | null {
  return registry().devices.find((d) => d.entityId === TV_ENTITY) ?? null;
}

/** A device for the Samsung power entity: the registry row if the entity
 *  map carries it, else a minimal synthetic media_player — the env names
 *  a server-side entity, the same trust as WHITENOISE_MEDIA_ENTITY, and
 *  the typed command layer still gates what can be sent to it. */
export function tvPowerDevice(): Device | null {
  const id = tvPowerEntity();
  if (!id) return null;
  const mapped = registry().devices.find((d) => d.entityId === id);
  if (mapped) return mapped;
  return {
    id: "master_bedroom__tv_power",
    entityId: id,
    kind: "media_player",
    label: "TV (power)",
    room: "Master Bedroom",
    floor: 6,
    group: "Media",
    category: "media",
    visible: false,
    capabilities: ["on_off"],
  };
}

/** Where the OFF goes: LIFTWATCH_OFF_ENTITY if set (e.g. the Control4
 *  zone for Room Off), else the Samsung power entity when configured,
 *  else the Cast receiver (which can only quit the cast). */
export function offEntity(): string {
  return process.env.LIFTWATCH_OFF_ENTITY || tvTruthEntity();
}

export function offDevice(): Device | null {
  const id = offEntity();
  const power = tvPowerDevice();
  if (power && power.entityId === id) return power;
  return registry().devices.find((d) => d.entityId === id) ?? tvDevice();
}

/** The follower exists once the TV is in the entity map. */
export function liftwatchAvailable(): boolean {
  return tvDevice() !== null;
}

/** Relay state → lift position. Only the two real relay states count:
 *  unavailable/unknown (integration restart, Director unreachable) is
 *  null, never a position — a flap must not fake a movement. */
export function liftDownFromState(state: string | undefined | null): boolean | null {
  if (state !== "on" && state !== "off") return null;
  return state !== liftSleepState();
}

/** TV power from the media_player's state. Anything a powered TV reports
 *  counts as on; "off"/"standby" is off; unavailable/unknown is null —
 *  the enforcement only ever acts on an affirmative "on". */
export function tvOnFromState(state: string | undefined | null): boolean | null {
  if (state == null) return null;
  if (["on", "playing", "paused", "idle", "buffering"].includes(state)) return true;
  if (state === "off" || state === "standby") return false;
  return null;
}

export type TvFollowAction = "tv_on" | "tv_off" | "breaker_trip" | null;

/**
 * Pure decision function — all I/O stays in tickLiftwatch. `down` is the
 * lift's position and `tvOn` the TV's power, each null when unreadable.
 * "breaker_trip" is not a command: it's the one audited moment the
 * follower takes itself out of a fight.
 */
export function evaluateTvFollow(
  down: boolean | null,
  tvOn: boolean | null,
  st: LiftwatchState,
  nowMs: number = Date.now(),
): { action: TvFollowAction; next: LiftwatchState } {
  if (down === null) return { action: null, next: st }; // hold on missing data
  if (st.lastDown === null) {
    // First readable state: baseline only, never an action. With the lift
    // down that protects a TV someone already turned off; with it up, a
    // stranded-on TV is caught by the enforcement on the NEXT tick — one
    // readable lift state as baseline keeps a flapping relay from acting.
    return { action: null, next: { ...st, lastDown: down, offAttempts: 0 } };
  }

  const edge = down !== st.lastDown;
  let edges = (st.edges ?? []).filter((t) => nowMs - t < BREAKER_WINDOW_MS);
  if (edge) edges = [...edges, nowMs].slice(-BREAKER_EDGES);
  const tracked: LiftwatchState = {
    ...st,
    lastDown: down,
    edges,
    // A lowering starts a fresh stow budget either way.
    ...(down ? { offAttempts: 0 } : {}),
  };

  // Breaker open: track, never command. It closes by time alone.
  if (st.breakerUntil !== undefined && nowMs < st.breakerUntil) {
    return { action: null, next: tracked };
  }
  // Trip on the edge that completes the pattern — and only on an edge, so
  // a tripped breaker is audited exactly once.
  if (edge && edges.length >= BREAKER_EDGES) {
    return {
      action: "breaker_trip",
      next: { ...tracked, breakerUntil: nowMs + BREAKER_COOLDOWN_MS },
    };
  }

  if (down) {
    // Down: the up→down edge turns the TV on, once.
    return { action: edge ? "tv_on" : null, next: tracked };
  }
  // Up: the down→up edge spends the first off attempt; while the TV still
  // affirmatively reads "on" (never on unknown), the enforcement spends
  // the rest — a TV inside the ceiling is never meant to be on.
  const via = offEntity();
  const attempts = st.offVia === via ? (st.offAttempts ?? 0) : 0;
  if (edge || (tvOn === true && attempts < offAttemptsAllowed())) {
    return { action: "tv_off", next: { ...tracked, offAttempts: attempts + 1, offVia: via } };
  }
  return { action: null, next: tracked };
}

/** Scheduler hook — called every 30s tick. Cheap when the TV isn't in the
 *  registry or the rule is paused. */
export async function tickLiftwatch(): Promise<void> {
  if (!loadLiftwatch().enabled || !liftwatchAvailable()) return;
  await maybeDiscoverTvPower(Date.now());

  // Each read fails alone: a TV briefly unreachable must not blind the
  // lift edge, and vice versa.
  const [liftRes, tvRes] = await Promise.allSettled([
    getState(TV_LIFT_ENTITY),
    getState(tvTruthEntity()),
  ]);
  const down =
    liftRes.status === "fulfilled" ? liftDownFromState(liftRes.value?.state) : null;
  const tvOn = tvRes.status === "fulfilled" ? tvOnFromState(tvRes.value?.state) : null;

  // Re-read AFTER the awaits: a pause flipped while the HA requests were
  // in flight must win — evaluating (and saving) the pre-request state
  // would silently undo the pause and command the TV on a tick the admin
  // already stopped (Codex review, 2026-08-29).
  let st = loadLiftwatch();
  if (!st.enabled) return;
  // A discovered entity that HA has not had for TV_POWER_FORGET_MS
  // (integration removed) is forgotten, so discovery runs again and the
  // Cast receiver is the fallback meanwhile; a shorter absence is HA
  // booting and holds. An env-named entity is the operator's call.
  if (!process.env.LIFTWATCH_TV_ENTITY && st.tvPower) {
    const present = tvRes.status === "fulfilled" ? tvRes.value !== null : null;
    const after = tvPowerAfterRead(st, present);
    if (after !== st) {
      if (!after.tvPower) {
        console.log(`[liftwatch] HA has not had ${st.tvPower} for ${TV_POWER_FORGET_MS / 60_000} min — forgotten; the Cast receiver is the fallback until it is found again`);
      }
      st = after;
      saveLiftwatch(st);
    }
  }
  const { action, next } = evaluateTvFollow(down, tvOn, st);
  // Persist the baseline AND the spent attempt BEFORE acting: a crash
  // mid-command must not replay the edge (and double-audit) on the next
  // tick, and the attempt budget must burn down even through crashes.
  if (JSON.stringify(next) !== JSON.stringify(st)) saveLiftwatch(next);
  if (!action) return;

  if (action === "breaker_trip") {
    audit({
      ts: new Date().toISOString(), user: "liftwatch", deviceId: "automations",
      entityId: "liftwatch", command: "lift_breaker_trip",
      args: { edges: next.edges?.length ?? 0, windowMinutes: BREAKER_WINDOW_MS / 60_000, cooldownMinutes: BREAKER_COOLDOWN_MS / 60_000 },
      ok: true, durationMs: 0,
    });
    console.error(
      `[liftwatch] BREAKER: lift moved ${next.edges?.length} times in ${BREAKER_WINDOW_MS / 60_000} min — standing down for ${BREAKER_COOLDOWN_MS / 60_000} min`,
    );
    return;
  }

  const attempt = next.offAttempts ?? 0;
  const dev = action === "tv_on" ? tvDevice()! : offDevice()!;
  const started = Date.now();
  let error: string | undefined;
  try {
    await executeOnDevice(dev, { command: action === "tv_on" ? "turn_on" : "turn_off" });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  audit({
    ts: new Date().toISOString(), user: "liftwatch", deviceId: "automations",
    entityId: "liftwatch", command: action === "tv_on" ? "lift_tv_on" : "lift_tv_off",
    args: action === "tv_on" ? { lift: "down", via: dev.entityId } : { lift: "up", attempt, via: dev.entityId },
    ok: !error, durationMs: Date.now() - started, error,
  });
  console.log(
    `[liftwatch] lift ${action === "tv_on" ? "down → TV on" : `up → TV off (attempt ${attempt}/${offAttemptsAllowed()})`} via ${dev.entityId}` +
    (error ? ` FAILED: ${error}` : ""),
  );
  if (action === "tv_on") await wallTvOffOnLower();
}

/**
 * The lift came down: switch the wall Frame off if it is showing. After
 * the lift TV's own command, so the screen being lowered is never held up
 * by a Frame's multi-second held-power off. Reads the wall set first and
 * acts only on an affirmative "on" — a held power key at a set that is
 * already off (or unreadable) is not sent. One command, no retries; a
 * pause flipped since the tick began wins. Audited either way it acts.
 */
export async function wallTvOffOnLower(): Promise<void> {
  const wall = wallTvDevice();
  if (!wall) return;
  const on = tvOnFromState((await getState(WALL_TV_ENTITY).catch(() => null))?.state);
  if (on !== true) return;
  if (!loadLiftwatch().enabled) return;
  const started = Date.now();
  let error: string | undefined;
  try {
    await executeOnDevice(wall, { command: "turn_off" });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  audit({
    ts: new Date().toISOString(), user: "liftwatch", deviceId: wall.id,
    entityId: wall.entityId, command: "lift_wall_tv_off", args: { lift: "down" },
    ok: !error, durationMs: Date.now() - started, error,
  });
  console.log(`[liftwatch] lift down → wall TV off via ${wall.entityId}` + (error ? ` FAILED: ${error}` : ""));
}
