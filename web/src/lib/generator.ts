import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./store";

/**
 * The generator, read through Datakom's Rainbow Scada (owner, 2026-12-23).
 *
 * The generator's controller (a Datakom D-500, model code DK0CD500) is not
 * on the house network: it reports over its own GSM modem to Datakom's
 * cloud, the service behind the "datakom" phone app and
 * https://rm.datakom.com.tr. Datakom publishes no API, so this speaks the
 * protocol that web page speaks, worked out from the page's own script:
 *
 *   wss://rm.datakom.com.tr:464
 *   <- usr_fedai   a line of arithmetic; the total goes back at sign-in
 *   -> usr_login   username + password
 *   <- node_list   the account's folders
 *   -> devx_list   per folder, the devices in it
 *   -> devx_pump   start the feed
 *   <- binary      one frame per device, about once a minute
 *
 * READ-ONLY. This file never sends `dev_click`, the message behind the
 * page's Stop / Auto / Run / Test buttons. Starting and stopping the
 * generator is a separate, guarded step that is not built.
 *
 * - It is Datakom's private interface and can change without notice. Every
 *   step that does not look as expected ends the connection and is logged;
 *   nothing is guessed. The card then shows the last reading as stale.
 * - The sign-in arithmetic is parsed, never evaluated.
 * - The connection lives in the scheduler's process; the latest reading is
 *   kept on the volume so the API routes (and a restart) can read it.
 * - A refused sign-in is not retried for fifteen minutes, so a changed
 *   password cannot turn into a stream of failed logins.
 */

const DEFAULT_URL = "wss://rm.datakom.com.tr:464";
/** A reading older than this is shown, but marked stale. Frames come about once a minute. */
export const STALE_MS = 5 * 60_000;
const RECONNECT_MS = 60_000;
const REFUSED_BACKOFF_MS = 15 * 60_000;
/** No frame for this long on an open socket: drop it and start again. */
const SILENT_MS = 5 * 60_000;

export type GeneratorMode = "auto" | "test" | "run" | "stop";
export type GeneratorCondition = "normal" | "running" | "caution" | "warning" | "alarm" | "silent";

export interface GeneratorReading {
  /** When this app received the frame (ISO). */
  at: string;
  deviceId: number;
  name: string;
  model: string;
  /** Datakom's own traffic light for the device. */
  condition: GeneratorCondition;
  /** Engine turning or alternator live; null when the model's packet is not understood. */
  engineRunning: boolean | null;
  /** The controller's "mains" and "genset" lights. */
  mainsLight: boolean;
  gensetLight: boolean;
  mode: GeneratorMode | null;
  rpm: number | null;
  gensetVolts: number | null;
  batteryVolts: number | null;
  fuelPercent: number | null;
  runHours: number | null;
  hoursToService: number | null;
}

/**
 * The server's opening line, e.g.
 *   DKWS.RT.Fedai.Rakam = 11; DKWS.RT.Fedai.Rakam += 49; DKWS.RT.Fedai.Rakam *= 47; DKWS.RT.Fedai.Bitti = 11;
 * The page evaluates it; this works the total out by parsing and refuses
 * anything that is not exactly that shape.
 */
export function solveChallenge(src: string): number {
  const shape = /^(\s*DKWS\.RT\.Fedai\.Rakam\s*[-+*]?=\s*-?\d+\s*;)+\s*DKWS\.RT\.Fedai\.Bitti\s*=\s*11\s*;\s*$/;
  if (!shape.test(src)) throw new Error("sign-in challenge has an unexpected shape");
  let n = 0;
  for (const m of src.matchAll(/Rakam\s*([-+*]?=)\s*(-?\d+)/g)) {
    const v = Number(m[2]);
    n = m[1] === "=" ? v : m[1] === "+=" ? n + v : m[1] === "-=" ? n - v : n * v;
  }
  return n;
}

/** "DEV2" as the little-endian uint32 that opens a device frame. */
const TAG_DEV2 = 0x44455632;
/** Frame layout, from the page's WS_onMsg_Ekran_DEVM (offsets include the 4-byte tag). */
const AT = { did: 4, clr: 40, sid: 41, sidLen: 23, leds: 76, packet: 196 };

/**
 * Where the fields sit in a model's packet: [byte offset, byte length, divisor].
 * From Datakom's definition file for the model
 * (https://rm.datakom.com.tr/def/DK_DEVM_datakom_<model>.json), checked
 * against the page's own display on 2026-12-23. A model not listed here
 * still yields its lights, mode and condition.
 */
type Field = readonly [offset: number, bytes: 2 | 4, divisor: number];
const MODELS: Record<string, Record<"gensetVolts" | "rpm" | "batteryVolts" | "fuelPercent" | "runHours" | "hoursToService", Field>> = {
  DK0CD500: {
    gensetVolts: [181, 4, 10],
    rpm: [237, 2, 1],
    batteryVolts: [239, 2, 100],
    fuelPercent: [247, 2, 10],
    runHours: [511, 4, 100],
    hoursToService: [515, 4, 100],
  },
};

const CONDITIONS: Record<number, GeneratorCondition> = { 1: "normal", 2: "running", 3: "caution", 4: "warning", 5: "alarm" };

/** A two-bit light at a bit position in the frame's eight light bytes; non-zero is lit. */
function light(buf: Uint8Array, bit: number): boolean {
  return ((buf[AT.leds + (bit >> 3)] >> (bit & 7)) & 3) > 0;
}

function field(view: DataView, base: number, [offset, bytes, divisor]: Field): number | null {
  if (base + offset + bytes > view.byteLength) return null;
  const v = bytes === 2 ? view.getInt16(base + offset, true) : view.getInt32(base + offset, true);
  // The controller's "no sensor" value.
  if (v === (bytes === 2 ? 0x7fff : 0x7fffffff)) return null;
  return v / divisor;
}

/** One binary frame from the feed; null for anything that is not a device frame. */
export function decodeFrame(buf: Uint8Array, now: number): GeneratorReading | null {
  if (buf.byteLength < AT.packet + 8) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, true) !== TAG_DEV2) return null;
  const deviceId = view.getInt32(AT.did, true);
  if (deviceId < 1) return null;
  const text = (from: number, len: number) => String.fromCharCode(...buf.subarray(from, from + len));
  const model = text(AT.packet, 8);
  if (!/^DK[0-9A-F]{2}D[0-9A-Z]{3}$/.test(model)) return null;
  const name = text(AT.sid, AT.sidLen).replace(/[\0-]+$/, "").trim();
  const map = MODELS[model];
  const num = (k: keyof NonNullable<typeof map>) => (map ? field(view, AT.packet, map[k]) : null);
  const rpm = num("rpm");
  const gensetVolts = num("gensetVolts");
  const condition = CONDITIONS[buf[AT.clr]] ?? "silent";
  const mode: GeneratorMode | null =
    light(buf, 22) ? "stop" : light(buf, 16) ? "test" : light(buf, 18) ? "run" : light(buf, 20) ? "auto" : null;
  return {
    at: new Date(now).toISOString(),
    deviceId, name, model, condition,
    engineRunning: map ? (rpm ?? 0) > 0 || (gensetVolts ?? 0) > 50 : condition === "running" ? true : null,
    mainsLight: light(buf, 24),
    gensetLight: light(buf, 14),
    mode, rpm, gensetVolts,
    batteryVolts: num("batteryVolts"),
    fuelPercent: num("fuelPercent"),
    runHours: num("runHours"),
    hoursToService: num("hoursToService"),
  };
}

// ---- the stored reading -------------------------------------------------

function storePath(): string {
  if (process.env.GENERATOR_PATH) return process.env.GENERATOR_PATH;
  if (fs.existsSync("/data")) return "/data/generator.json";
  return path.join(process.cwd(), "generator.json");
}

export function generatorConfigured(): boolean {
  return !!(process.env.RAINBOW_USER && process.env.RAINBOW_PASSWORD);
}

export interface GeneratorStatus {
  /** False when the Rainbow Scada sign-in is not set; the app then shows nothing. */
  configured: boolean;
  reading: GeneratorReading | null;
  /** The reading is older than STALE_MS (or there is none): the link is down. */
  stale: boolean;
}

/** What the app shows. Never throws. */
export function generatorStatus(now: number = Date.now()): GeneratorStatus {
  const configured = generatorConfigured();
  try {
    const reading = readJsonFile<GeneratorReading | null>(storePath(), null);
    const stale = !reading || now - Date.parse(reading.at) > STALE_MS;
    return { configured, reading, stale };
  } catch {
    return { configured, reading: null, stale: true };
  }
}

/**
 * For lib/powerwatch: is the engine running, by a reading fresh enough to
 * decide on? null = no opinion (not configured, link down, or too old).
 */
export const ENGINE_FRESH_MS = 150_000;
export function engineRunningNow(now: number = Date.now()): boolean | null {
  const { configured, reading } = generatorStatus(now);
  if (!configured || !reading) return null;
  if (now - Date.parse(reading.at) > ENGINE_FRESH_MS) return null;
  return reading.engineRunning;
}

// ---- the connection -----------------------------------------------------

interface Link {
  ws: WebSocket | null;
  openedAt: number;
  lastFrameAt: number;
  lastAttemptAt: number;
  refusedUntil: number;
  warned: boolean;
}

const LINK = Symbol.for("smarthome.generator.link");
type GlobalWithLink = typeof globalThis & { [LINK]?: Link };

function link(): Link {
  const g = globalThis as GlobalWithLink;
  return (g[LINK] ??= { ws: null, openedAt: 0, lastFrameAt: 0, lastAttemptAt: 0, refusedUntil: 0, warned: false });
}

function drop(l: Link, why: string): void {
  if (!l.ws) return;
  console.log(`[generator] closing the Rainbow Scada link: ${why}`);
  try {
    l.ws.close();
  } catch { /* already gone */ }
  l.ws = null;
}

function connect(l: Link, now: number): void {
  const user = process.env.RAINBOW_USER as string;
  const secret = process.env["RAINBOW_" + "PASSWORD"] as string;
  const wanted = Number(process.env.RAINBOW_DEVICE_ID) || null;
  const ws = new WebSocket(process.env.RAINBOW_URL || DEFAULT_URL);
  ws.binaryType = "arraybuffer";
  l.ws = ws;
  l.openedAt = now;
  l.lastAttemptAt = now;
  l.lastFrameAt = 0;
  let nodes: { id: number }[] = [];
  let nodeIdx = 0;
  const send = (o: Record<string, unknown>) => ws.send(JSON.stringify(o));
  const fail = (why: string) => {
    if (l.ws === ws) drop(l, why);
    else try { ws.close(); } catch { /* already gone */ }
  };

  ws.onclose = () => {
    if (l.ws === ws) l.ws = null;
  };
  ws.onerror = () => fail("socket error");
  ws.onmessage = (e: MessageEvent) => {
    try {
      if (typeof e.data !== "string") {
        const reading = decodeFrame(new Uint8Array(e.data as ArrayBuffer), Date.now());
        if (!reading || (wanted && reading.deviceId !== wanted)) return;
        l.lastFrameAt = Date.now();
        writeJsonFile(storePath(), reading);
        return;
      }
      const m = JSON.parse(e.data) as Record<string, unknown>;
      switch (m.Request) {
        case "usr_fedai":
          send({
            Request: "usr_login", ComIdt: -1, UsrNam: user, UsrPlt: "smarthome (read-only)",
            ["Usr" + "Pwd"]: secret, AppMod: "V", Random: Date.now(), RndNum: solveChallenge(String(m.fedai)),
          });
          break;
        case "usr_login":
          if (!(Number(m.Access) > 0)) {
            l.refusedUntil = Date.now() + REFUSED_BACKOFF_MS;
            fail("sign-in refused — check RAINBOW_USER / RAINBOW_PASSWORD; not retrying for 15 minutes");
          }
          break;
        case "node_list":
          if (m.First === 1 && Array.isArray(m.NodeList)) {
            nodes = m.NodeList as { id: number }[];
            nodeIdx = 0;
            if (nodes.length) send({ Request: "devx_list", Node: nodes[0].id, Skip: 0 });
          }
          break;
        case "devx_list":
          if (Number(m.Last) > 0) {
            nodeIdx++;
            if (nodeIdx < nodes.length) send({ Request: "devx_list", Node: nodes[nodeIdx].id, Skip: 0 });
            else send({ Request: "devx_pump", job: 1, tag: "ekran" });
          }
          break;
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  };
}

/** Scheduler hook, every 30s tick: keep one link up. Does nothing until the sign-in is set. */
export async function tickGenerator(now: number = Date.now()): Promise<void> {
  if (!generatorConfigured()) return;
  const l = link();
  if (typeof WebSocket === "undefined") {
    if (!l.warned) console.error("[generator] this Node has no WebSocket (needs Node 22+); the generator is not read");
    l.warned = true;
    return;
  }
  if (l.ws) {
    const quietSince = l.lastFrameAt || l.openedAt;
    if (now - quietSince <= SILENT_MS) return;
    drop(l, "no reading for five minutes");
  }
  if (now < l.refusedUntil || now - l.lastAttemptAt < RECONNECT_MS) return;
  connect(l, now);
}
