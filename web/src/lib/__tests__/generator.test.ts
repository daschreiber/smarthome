import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ENGINE_FRESH_MS, STALE_MS, _setLinkForTests, decodeFrame, engineRunningNow, generatorStatus, sendGeneratorCommand,
  solveChallenge, type GeneratorReading,
} from "../generator";
import { generatorSummary } from "../generatorSummary";

/**
 * The generator, read through Datakom's Rainbow Scada (2026-12-23).
 * PACKET is the controller's real 629-byte data packet as the web page held
 * it that morning, when the page showed: battery 13.44 V, fuel 28.9 %,
 * engine run hours 33.46, hours to service 230.21, 0 RPM, genset 0.0 V.
 */
const PACKET =
  "444b3043443530300102d20201020002031301f601210053000b5030585239302000000000030000000a4ebe1000000000000000000000000044616e69656c205363687265696265722d2d2d2d2d31383030302d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d9106983504000000f0ffffffa000000000000010100200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000e803000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000e80300000000000000003f050000ff7fff7f2101ff7fff7fff7fff7f012020202053454e4445522d3120202020ff7f032020202053454e4445522d32202020202101052020202053454e4445522d3320202020ff7f002020202053454e4445522d34202020207805002020202053454e4445522d35202020207805002020202053454e4445522d36202020200000002020202053454e4445522d37202020200000002020202053454e4445522d38202020207c007c007c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004b000000d3000000120d0000ed590000a8070100ffffff7fffffff7fffffff7fffffff7f0d000000410000000000000000006400ffffffffffff000000000000000000000000000000000000000000000000000000000000000000000000000000000013030000000000000000000000000000000000000000007f5480c5";
/** The eight light bytes the page held with it: Auto lit, mains light lit. */
const LEDS = [0, 16, 16, 2, 0, 0, 0, 0];

const T0 = Date.parse("2026-12-23T08:00:00Z");

/** A device frame laid out as the page's parser reads it, around a packet. */
function frame(opts: { packet?: Buffer; leds?: number[]; clr?: number; did?: number; tag?: string } = {}): Uint8Array {
  const packet = opts.packet ?? Buffer.from(PACKET, "hex");
  const head = Buffer.alloc(196);
  head.write(opts.tag ?? "2VED", 0, "latin1");
  head.writeInt32LE(opts.did ?? 12945, 4);
  head.writeInt32LE(10501, 8);
  head[40] = opts.clr ?? 1;
  head.write("Daniel Schreiber-------", 41, "latin1");
  Buffer.from(opts.leds ?? LEDS).copy(head, 76);
  return new Uint8Array(Buffer.concat([head, packet]));
}

/** The same packet with the engine turning: RPM at 237, genset L1 volts at 181. */
function runningPacket(): Buffer {
  const p = Buffer.from(PACKET, "hex");
  p.writeInt16LE(1500, 237);
  p.writeInt32LE(2300, 181);
  return p;
}

beforeEach(() => {
  process.env.GENERATOR_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "generator-test-")), "generator.json");
  process.env.RAINBOW_USER = "someone";
  process.env.RAINBOW_PASSWORD = "********";
});

describe("solveChallenge", () => {
  it("adds", () => {
    expect(solveChallenge("DKWS.RT.Fedai.Rakam = 11; DKWS.RT.Fedai.Rakam += 20; DKWS.RT.Fedai.Rakam += 31; DKWS.RT.Fedai.Rakam += 38; DKWS.RT.Fedai.Rakam += 28; DKWS.RT.Fedai.Bitti = 11;")).toBe(128);
  });
  it("multiplies in order, as the server sometimes asks", () => {
    expect(solveChallenge("DKWS.RT.Fedai.Rakam = 11; DKWS.RT.Fedai.Rakam += 49; DKWS.RT.Fedai.Rakam *= 47; DKWS.RT.Fedai.Rakam += 51; DKWS.RT.Fedai.Rakam += 74; DKWS.RT.Fedai.Bitti = 11;")).toBe(2945);
  });
  it("refuses anything that is not that arithmetic, rather than run it", () => {
    expect(() => solveChallenge("DKWS.RT.Fedai.Rakam = 11; fetch('https://example.com'); DKWS.RT.Fedai.Bitti = 11;")).toThrow(/unexpected shape/);
    expect(() => solveChallenge("DKWS.RT.Fedai.Rakam = 11;")).toThrow(/unexpected shape/);
    expect(() => solveChallenge("")).toThrow(/unexpected shape/);
  });
});

describe("decodeFrame", () => {
  it("reads the real packet as the page showed it", () => {
    expect(decodeFrame(frame(), T0)).toEqual({
      at: new Date(T0).toISOString(),
      deviceId: 12945, name: "Daniel Schreiber", model: "DK0CD500",
      condition: "normal", engineRunning: false, mainsLight: true, gensetLight: false, mode: "auto",
      stateCode: 0, state: "at rest", controllable: true, starts: 75, alarms: [],
      rpm: 0, gensetVolts: 0, batteryVolts: 13.43, fuelPercent: 28.9, runHours: 33.46, hoursToService: 230.21,
    } satisfies GeneratorReading);
  });
  it("engine turning: RPM or alternator voltage", () => {
    const r = decodeFrame(frame({ packet: runningPacket(), clr: 2, leds: [0, 0x50, 16, 0, 0, 0, 0, 0] }), T0);
    expect(r).toMatchObject({ engineRunning: true, condition: "running", rpm: 1500, gensetVolts: 230, gensetLight: true, mainsLight: false });
  });
  it("where the packet is not understood, the mode comes from the button lights: stop, then test, run, auto", () => {
    const other = Buffer.from(PACKET, "hex");
    other.write("DK0ED700", 0, "latin1");
    const mode = (leds: number[]) => decodeFrame(frame({ packet: other, leds }), T0)?.mode;
    expect(mode([0, 0, 0x40, 0, 0, 0, 0, 0])).toBe("stop");
    expect(mode([0, 0, 0x01, 0, 0, 0, 0, 0])).toBe("test");
    expect(mode([0, 0, 0x04, 0, 0, 0, 0, 0])).toBe("run");
    expect(mode([0, 0, 0x10, 0, 0, 0, 0, 0])).toBe("auto");
    expect(mode([0, 0, 0, 0, 0, 0, 0, 0])).toBeNull();
  });
  it("a model it has no map for still yields lights and condition, and no opinion on the engine", () => {
    const p = Buffer.from(PACKET, "hex");
    p.write("DK0ED700", 0, "latin1");
    expect(decodeFrame(frame({ packet: p }), T0)).toMatchObject({
      model: "DK0ED700", engineRunning: null, rpm: null, fuelPercent: null, mode: "auto", controllable: false, state: null,
    });
  });
  it("anything that is not a device frame is ignored", () => {
    expect(decodeFrame(frame({ tag: "YAWG" }), T0)).toBeNull();
    expect(decodeFrame(frame({ did: 0 }), T0)).toBeNull();
    expect(decodeFrame(frame().subarray(0, 120), T0)).toBeNull();
    expect(decodeFrame(frame({ packet: Buffer.alloc(629) }), T0)).toBeNull();
  });
});

describe("generatorStatus / engineRunningNow", () => {
  const save = (r: GeneratorReading) => fs.writeFileSync(process.env.GENERATOR_PATH as string, JSON.stringify(r));
  const reading = decodeFrame(frame(), T0) as GeneratorReading;

  it("not configured: nothing to show and no opinion", () => {
    delete process.env.RAINBOW_PASSWORD;
    save(reading);
    expect(generatorStatus(T0).configured).toBe(false);
    expect(engineRunningNow(T0)).toBeNull();
    expect(generatorSummary(generatorStatus(T0))).toBeNull();
  });
  it("no reading yet is stale, with no opinion", () => {
    expect(generatorStatus(T0)).toEqual({ configured: true, reading: null, stale: true });
    expect(engineRunningNow(T0)).toBeNull();
  });
  it("a reading saved by an older build gets an empty alarm list", () => {
    const { alarms: _dropped, ...old } = reading;
    save(old as GeneratorReading);
    expect(generatorStatus(T0).reading?.alarms).toEqual([]);
  });
  it("a reading goes stale after STALE_MS, and stops counting for the power source sooner", () => {
    save(reading);
    expect(generatorStatus(T0 + STALE_MS).stale).toBe(false);
    expect(generatorStatus(T0 + STALE_MS + 1).stale).toBe(true);
    expect(engineRunningNow(T0 + ENGINE_FRESH_MS)).toBe(false);
    expect(engineRunningNow(T0 + ENGINE_FRESH_MS + 1)).toBeNull();
  });
});

describe("generatorSummary", () => {
  const clock = () => "10:00";
  const base = decodeFrame(frame(), T0) as GeneratorReading;
  const st = (r: Partial<GeneratorReading>, stale = false) => ({ configured: true, reading: { ...base, ...r }, stale });

  it("standing by in Auto", () => {
    expect(generatorSummary(st({}), clock)).toEqual({
      headline: "standing by", detail: "Auto · fuel 29% · battery 13.4 V · 33 h run · service in 230 h", running: false, attention: false,
    });
  });
  it("running", () => {
    expect(generatorSummary(st({ engineRunning: true, condition: "running" }), clock)).toMatchObject({ headline: "running", running: true, attention: false });
  });
  it("an alarm leads", () => {
    expect(generatorSummary(st({ condition: "alarm" }), clock)).toMatchObject({ headline: "alarm · standing by", attention: true });
  });
  it("out of Auto and stopped: it will not start in a power cut, and says so", () => {
    expect(generatorSummary(st({ mode: "stop" }), clock)).toMatchObject({ headline: "standing by · will not start by itself", attention: true });
  });
  it("a stale reading is dated, never shown as current", () => {
    expect(generatorSummary(st({ engineRunning: true }, true), clock)).toMatchObject({
      headline: "no reading since 10:00", detail: expect.stringMatching(/^last known: /), running: false, attention: true,
    });
  });
  it("configured, nothing received", () => {
    expect(generatorSummary({ configured: true, reading: null, stale: true }, clock)).toMatchObject({ headline: "no reading yet", attention: true });
  });
});

describe("mode, step and what can be commanded", () => {
  it("the real packet: Auto, at rest, 75 starts, a type whose buttons are known", () => {
    expect(decodeFrame(frame(), T0)).toMatchObject({ mode: "auto", stateCode: 0, state: "at rest", starts: 75, controllable: true });
  });
  it("the mode word beats the button lights", () => {
    const p = Buffer.from(PACKET, "hex");
    p.writeInt16LE(1, 103);
    expect(decodeFrame(frame({ packet: p }), T0)?.mode).toBe("stop");
  });
  it("a step with the engine turning counts as running even before RPM shows", () => {
    const p = Buffer.from(PACKET, "hex");
    p.writeInt16LE(13, 105);
    const r = decodeFrame(frame({ packet: p }), T0);
    expect(r).toMatchObject({ engineRunning: true, state: "on load" });
    expect(generatorSummary({ configured: true, reading: r, stale: false })?.headline).toBe("on load");
  });
  it("cranking is not yet running", () => {
    const p = Buffer.from(PACKET, "hex");
    p.writeInt16LE(5, 105);
    expect(decodeFrame(frame({ packet: p }), T0)).toMatchObject({ engineRunning: false, state: "cranking" });
  });
  it("another controller type is read but not commandable", () => {
    const p = Buffer.from(PACKET, "hex");
    p.writeUInt16LE(53505, 9);
    expect(decodeFrame(frame({ packet: p }), T0)?.controllable).toBe(false);
  });
});

describe("alarm names", () => {
  it("the real packet has none", () => {
    expect(decodeFrame(frame(), T0)?.alarms).toEqual([]);
  });
  it("names are read from the packet's alarm text", () => {
    const p = Buffer.from(PACKET, "hex");
    p.fill(0x20, 407, 503);
    p.write("Fail To Start|Low Fuel Level|", 407, "latin1");
    expect(decodeFrame(frame({ packet: p, clr: 5 }), T0)).toMatchObject({
      condition: "alarm", alarms: ["Fail To Start", "Low Fuel Level"],
    });
  });
});

describe("sendGeneratorCommand", () => {
  const sent: string[] = [];
  const ws = { readyState: 1, send: (s: string) => { sent.push(s); } } as unknown as WebSocket;
  const fresh = () => ({ ...(decodeFrame(frame(), Date.now()) as GeneratorReading) });
  const quick = { confirmMs: 40, pollMs: 5 };

  beforeEach(() => {
    sent.length = 0;
    _setLinkForTests(null);
    _setLinkForTests({ ws, reading: fresh(), deviceType: 53762, lastCommandAt: 0, lastError: null });
  });

  it("presses the page's own button code, once, for this device", async () => {
    const r = await sendGeneratorCommand("auto", quick);
    expect(sent).toEqual([JSON.stringify({ Request: "dev_click", did: 12945, cls: "CTRL", job: "BA" })]);
    // Already in Auto, but only a frame newer than the press confirms.
    expect(r.status).toBe("sent");
  });
  it("Run is BR and Stop is BS", async () => {
    await sendGeneratorCommand("run", quick);
    _setLinkForTests({ lastCommandAt: 0 });
    await sendGeneratorCommand("stop", quick);
    expect(sent.map((s) => JSON.parse(s).job)).toEqual(["BR", "BS"]);
  });
  it("confirmed only when a later frame shows the mode asked for", async () => {
    const p = sendGeneratorCommand("stop", { confirmMs: 500, pollMs: 5 });
    setTimeout(() => _setLinkForTests({ reading: { ...fresh(), at: new Date(Date.now() + 1000).toISOString(), mode: "stop" } }), 20);
    expect(await p).toEqual({ status: "confirmed", mode: "stop" });
  });
  it("a second press within five seconds is refused, and nothing is sent", async () => {
    await sendGeneratorCommand("auto", quick);
    await expect(sendGeneratorCommand("stop", quick)).rejects.toMatchObject({ httpStatus: 429 });
    expect(sent).toHaveLength(1);
  });
  it("no live link, or a stale reading: refused, nothing sent", async () => {
    _setLinkForTests({ ws: null });
    await expect(sendGeneratorCommand("run", quick)).rejects.toMatchObject({ httpStatus: 503 });
    _setLinkForTests({ ws, reading: { ...fresh(), at: new Date(Date.now() - STALE_MS - 1000).toISOString() } });
    await expect(sendGeneratorCommand("run", quick)).rejects.toMatchObject({ httpStatus: 503 });
    expect(sent).toHaveLength(0);
  });
  it("a controller type with no known buttons: refused, nothing sent", async () => {
    _setLinkForTests({ deviceType: 53505 });
    await expect(sendGeneratorCommand("run", quick)).rejects.toMatchObject({ httpStatus: 501 });
    expect(sent).toHaveLength(0);
  });
  it("the service's refusal is passed on", async () => {
    const p = sendGeneratorCommand("run", { confirmMs: 500, pollMs: 5 });
    setTimeout(() => _setLinkForTests({ lastError: { at: Date.now() + 1000, text: "No permission" } }), 20);
    await expect(p).rejects.toThrow(/refused: No permission/);
  });
  it("not configured: refused", async () => {
    delete process.env.RAINBOW_USER;
    await expect(sendGeneratorCommand("auto", quick)).rejects.toMatchObject({ httpStatus: 503 });
  });
});
