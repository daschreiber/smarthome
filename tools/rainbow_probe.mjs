#!/usr/bin/env node
/**
 * Read-only probe of the generator through Datakom's Rainbow Scada.
 *
 * Signs in the way the web page at https://rm.datakom.com.tr does (a
 * WebSocket on port 464), lists the account's devices, and prints each data
 * packet decoded with the site's own field definition. It never sends a
 * command: the only requests are usr_login, devx_list and devx_pump.
 *
 * Credentials come from the Mac login keychain, never from the command line:
 *
 *   security add-generic-password -s rainbow-scada -a <username> -w
 *
 * Usage:  node tools/rainbow_probe.mjs [seconds to stay connected, default 180]
 */
import { execFileSync } from "node:child_process";

const WSS = "wss://rm.datakom.com.tr:464";
const DEF = (mid) => `https://rm.datakom.com.tr/def/DK_DEVM_datakom_${mid}.json`;
const STAY_S = Number(process.argv[2] ?? 180);
const SERVICE = "rainbow-scada";

function keychain() {
  const meta = execFileSync("security", ["find-generic-password", "-s", SERVICE], { encoding: "utf8" });
  // RAINBOW_USER overrides the account name stored on the keychain item.
  const user = process.env.RAINBOW_USER || /"acct"<blob>="([^"]+)"/.exec(meta)?.[1];
  if (!user) throw new Error("no account name on the keychain item");
  const pass = execFileSync("security", ["find-generic-password", "-s", SERVICE, "-w"], { encoding: "utf8" }).replace(/\n$/, "");
  return { user, pass };
}

/**
 * The server opens with a tiny script the page evaluates to get a number it
 * must echo back at sign-in. It is running arithmetic (=, +=, -=, *=); work it out by parsing,
 * and refuse anything that is not exactly that shape. Nothing is evaluated.
 */
export function solveFedai(src) {
  const shape = /^(\s*DKWS\.RT\.Fedai\.Rakam\s*[-+*]?=\s*-?\d+\s*;)+\s*DKWS\.RT\.Fedai\.Bitti\s*=\s*11\s*;\s*$/;
  if (!shape.test(src)) throw new Error("sign-in challenge has an unexpected shape: " + src.slice(0, 200));
  let n = 0;
  for (const m of src.matchAll(/Rakam\s*([-+*]?=)\s*(-?\d+)/g)) {
    const v = Number(m[2]);
    n = m[1] === "=" ? v : m[1] === "+=" ? n + v : m[1] === "-=" ? n - v : n * v;
  }
  return n;
}

const defs = new Map();
async function definition(mid) {
  if (!defs.has(mid)) {
    const r = await fetch(DEF(mid));
    if (!r.ok) throw new Error(`no definition for ${mid}: HTTP ${r.status}`);
    defs.set(mid, JSON.parse((await r.text()).replace(/^\uFEFF/, "")));
  }
  return defs.get(mid);
}

/** Decode the Summary rows of a device packet. Scaling is by the decimals in MulIdx, inferred from the site's display. */
const DECIMALS = { 0: 0, 6: 1, 9: 2, 10: 3 };
function decode(def, msg) {
  const out = {};
  for (const r of def.ROWS) {
    if (!r.Enable || r.TabTag !== 1 || r.TipTag !== 0) continue;
    const n = r.BusCnt + 1;
    if (r.BusAdr + n > msg.length || n > 4) continue;
    let v = msg.readUIntLE(r.BusAdr, n);
    if (r.Signed && v >= 2 ** (8 * n - 1)) v -= 2 ** (8 * n);
    const na = (n === 2 && v === 0x7fff) || (n === 4 && v === 0x7fffffff);
    const d = DECIMALS[r.MulIdx];
    out[r.RowLbl] = na ? "N/A" : d === undefined ? `${v} (raw, MulIdx ${r.MulIdx})` : `${(v / 10 ** d).toFixed(d)} ${r.UntTxt}`.trim();
  }
  return out;
}

const stamp = () => new Date().toISOString().slice(11, 19);
const { user, pass } = keychain();
const ws = new WebSocket(WSS);
ws.binaryType = "arraybuffer";
const send = (o) => {
  console.log(stamp(), "->", JSON.stringify({ ...o, ...(o.UsrPwd ? { UsrPwd: "***" } : {}) }));
  ws.send(JSON.stringify(o));
};

let nodes = [];
let nodeIdx = 0;
const seen = {};

ws.onopen = () => console.log(stamp(), "connected");
ws.onerror = (e) => console.log(stamp(), "socket error", e.message ?? "");
ws.onclose = (e) => { console.log(stamp(), "closed", e.code, e.reason); process.exit(0); };

ws.onmessage = async (e) => {
  if (typeof e.data !== "string") {
    const buf = Buffer.from(e.data);
    const tag = buf.subarray(0, 4).toString("latin1");
    const at = buf.indexOf("DK0", 4, "latin1");
    const did = buf.length >= 8 ? buf.readInt32LE(4) : -1;
    const last = seen[did];
    seen[did] = Date.now();
    console.log(stamp(), `<- binary ${tag} ${buf.length} bytes, device ${did}` + (last ? `, ${Math.round((Date.now() - last) / 1000)}s after the previous one` : ""));
    if (at < 0) return;
    const mid = buf.subarray(at, at + 8).toString("latin1");
    // Bytes between the frame header fields and the packet: the server's own timestamps, if present.
    if (at >= 4 + 124 + 4) {
      const t = buf.readUInt32LE(4 + 120);
      if (t > 1.5e9 && t < 2.5e9) console.log("   server timestamp:", new Date(t * 1000).toISOString());
    }
    try {
      console.log("   model", mid, decode(await definition(mid), buf.subarray(at)));
    } catch (err) {
      console.log("   could not decode:", err.message);
    }
    return;
  }
  const m = JSON.parse(e.data);
  if (m.Request === "usr_fedai") {
    send({ Request: "usr_login", ComIdt: -1, UsrNam: user, UsrPlt: "smarthome probe (read-only)", UsrPwd: pass, AppMod: "V", Random: Date.now(), RndNum: solveFedai(m.fedai) });
    return;
  }
  console.log(stamp(), "<-", JSON.stringify(m).slice(0, 700));
  if (m.Request === "usr_login" && !(m.Access > 0)) { console.log("sign-in refused"); ws.close(); }
  if (m.Request === "node_list" && m.First === 1) {
    nodes = m.NodeList; nodeIdx = 0;
    if (nodes.length) send({ Request: "devx_list", Node: nodes[0].id, Skip: 0 });
  }
  if (m.Request === "devx_list" && m.Last > 0) {
    nodeIdx++;
    if (nodeIdx < nodes.length) send({ Request: "devx_list", Node: nodes[nodeIdx].id, Skip: 0 });
    else send({ Request: "devx_pump", job: 1, tag: "ekran" });
  }
};

setTimeout(() => { console.log(stamp(), `stayed ${STAY_S}s, leaving`); ws.close(); }, STAY_S * 1000);
