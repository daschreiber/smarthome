import { describe, expect, it } from "vitest";
import {
  FUEL_LOW, HOLD, conditions, evaluateAlerts, lockBatteries, tickAlertwatch,
  type AlertInput, type AlertwatchDeps, type AlertwatchState, type Battery,
} from "../alertwatch";
import type { GeneratorReading, GeneratorStatus } from "../generator";
import type { HaState } from "../ha";

const T0 = Date.parse("2026-12-23T10:00:00Z");
const MIN = 60_000;

const reading = (over: Partial<GeneratorReading> = {}): GeneratorReading => ({
  at: new Date(T0).toISOString(), deviceId: 1, name: "Gen", model: "DK0CD500", condition: "normal",
  engineRunning: false, mainsLight: true, gensetLight: false, mode: "auto", stateCode: 0, state: "at rest",
  controllable: true, starts: 75, alarms: [], rpm: 0, gensetVolts: 0, batteryVolts: 13.4, fuelPercent: 30,
  runHours: 33, hoursToService: 230, ...over,
});
const gen = (over: Partial<GeneratorReading> = {}): GeneratorStatus => ({ configured: true, stale: false, reading: reading(over) });
const input = (over: Partial<AlertInput> = {}): AlertInput => ({ generator: gen(), houseDownSince: null, batteries: [], ...over });
const EMPTY: AlertwatchState = { rules: {} };

/** Run the rules over a sequence of (minutes, input) and collect the subjects sent at each step. */
function run(steps: [number, AlertInput][], start: AlertwatchState = EMPTY) {
  let st = start;
  const sent: string[][] = [];
  for (const [min, inp] of steps) {
    const now = T0 + min * MIN;
    const r = evaluateAlerts(conditions(inp, now), st, now);
    st = r.next;
    sent.push(r.send.map((n) => n.subject));
  }
  return { sent, st };
}

describe("a healthy house", () => {
  it("sends nothing and keeps no state", () => {
    const lock: Battery = { label: "Front Door lock", entityId: "sensor.b", pct: 81 };
    const { sent, st } = run([[0, input({ batteries: [lock] })], [30, input({ batteries: [lock] })]]);
    expect(sent).toEqual([[], []]);
    expect(st).toBe(EMPTY);
  });
  it("no generator configured: only battery rules exist", () => {
    const g: GeneratorStatus = { configured: false, stale: true, reading: null };
    expect(conditions(input({ generator: g }), T0)).toEqual([]);
  });
});

describe("generator alarm", () => {
  it("alerts at once, by name, once; and says when it clears", () => {
    const bad = input({ generator: gen({ condition: "alarm", alarms: ["Fail To Start"] }) });
    const { sent } = run([[0, bad], [1, bad], [2, input()]]);
    expect(sent).toEqual([["Home: generator alarm — Fail To Start"], [], ["Home: generator alarm cleared"]]);
  });
});

describe("house unreachable and the engine not running", () => {
  const down = (min: number) => input({ houseDownSince: T0 + min * MIN });
  it("alerts after three minutes, once", () => {
    const { sent } = run([[0, down(0)], [2, down(0)], [3, down(0)], [10, down(0)]]);
    expect(sent[0]).toEqual([]);
    expect(sent[1]).toEqual([]);
    expect(sent[2]).toEqual(["Home: can't reach the house, and the generator is not running"]);
    expect(sent[3]).toEqual([]);
  });
  it("engine running: the generator has the house, no alert", () => {
    const up = input({ houseDownSince: T0, generator: gen({ engineRunning: true, stateCode: 13, state: "on load" }) });
    expect(run([[0, up], [10, up]]).sent).toEqual([[], []]);
  });
  it("the generator starts inside the three minutes: no alert", () => {
    const started = input({ houseDownSince: T0, generator: gen({ engineRunning: true }) });
    expect(run([[0, down(0)], [1, started], [5, started]]).sent).toEqual([[], [], []]);
  });
  it("no fresh reading from the controller: no claim about the engine", () => {
    const blind = input({ houseDownSince: T0, generator: { configured: true, stale: true, reading: reading() } });
    const { sent } = run([[0, blind], [5, blind]]);
    expect(sent.flat()).not.toContain("Home: can't reach the house, and the generator is not running");
  });
});

describe("fuel", () => {
  const fuel = (pct: number) => input({ generator: gen({ fuelPercent: pct }) });
  it("one alert under 25%, another under 15%, none in between", () => {
    const { sent } = run([[0, fuel(30)], [1, fuel(24.4)], [2, fuel(22)], [3, fuel(14)], [4, fuel(12)]]);
    expect(sent).toEqual([[], ["Home: generator fuel is low (24%)"], [], ["Home: generator fuel is very low (14%)"], []]);
  });
  it("a reading that wobbles around the line alerts once; a refill re-arms it", () => {
    const { sent } = run([[0, fuel(24)], [1, fuel(26)], [2, fuel(24)], [3, fuel(80)], [4, fuel(24)]]);
    expect(sent.map((s) => s.length)).toEqual([1, 0, 0, 0, 1]);
  });
  it("no fuel sensor: silent", () => {
    expect(run([[0, input({ generator: gen({ fuelPercent: null }) })]]).sent).toEqual([[]]);
    expect(FUEL_LOW).toBe(25);
  });
});

describe("left out of Auto", () => {
  const stop = input({ generator: gen({ mode: "stop" }) });
  it("alerts after ten minutes stopped out of Auto, and says when it is back", () => {
    const { sent } = run([[0, stop], [9, stop], [10, stop], [20, input()]]);
    expect(sent[1]).toEqual([]);
    expect(sent[2]).toEqual(["Home: the generator is in Stop mode and will not start by itself"]);
    expect(sent[3]).toEqual(["Home: the generator is back in Auto"]);
  });
  it("a short visit to Stop is not news", () => {
    expect(run([[0, stop], [5, input()], [20, input()]]).sent.flat()).toEqual([]);
  });
  it("running in Run mode is not 'will not start'", () => {
    const running = input({ generator: gen({ mode: "run", engineRunning: true }) });
    expect(run([[0, running], [30, running]]).sent.flat()).toEqual([]);
  });
});

describe("starter battery and a quiet controller", () => {
  it("a low starter battery alerts after ten minutes", () => {
    const low = input({ generator: gen({ batteryVolts: 11.5 }) });
    const { sent } = run([[0, low], [10, low]]);
    expect(sent[1]).toEqual(["Home: the generator's starter battery is low (11.5 V)"]);
  });
  it("cranking dips the battery for a moment: no alert", () => {
    const dip = input({ generator: gen({ batteryVolts: 10.2 }) });
    expect(run([[0, dip], [1, input()], [15, input()]]).sent.flat()).toEqual([]);
  });
  it("no reading for fifteen minutes alerts, and other rules hold their state meanwhile", () => {
    const quiet = input({ generator: { configured: true, stale: true, reading: reading({ mode: "stop" }) } });
    const stop = input({ generator: gen({ mode: "stop" }) });
    const { sent, st } = run([[0, stop], [10, stop], [11, quiet], [26, quiet]]);
    expect(sent[1]).toHaveLength(1);
    expect(sent[3]).toEqual(["Home: no reading from the generator's controller"]);
    // The not-in-Auto rule was neither cleared nor repeated while blind.
    expect(st.rules.gen_not_auto?.alertedAt).toBeTruthy();
    expect(HOLD.quiet).toBe(15 * MIN);
  });
});

describe("lock batteries", () => {
  const bat = (pct: number | null): Battery => ({ label: "Front Door lock", entityId: "sensor.front_battery", pct });
  const at = (pct: number | null) => input({ batteries: [bat(pct)] });
  it("alerts at 20% and again at 10%, once each", () => {
    const { sent } = run([[0, at(21)], [1, at(20)], [2, at(18)], [3, at(10)], [4, at(9)]]);
    expect(sent).toEqual([
      [], ["Home: Front Door lock battery is low (20%)"], [], ["Home: Front Door lock battery is nearly flat (10%)"], [],
    ]);
  });
  it("new batteries re-arm the rule", () => {
    const { sent } = run([[0, at(15)], [1, at(100)], [2, at(15)]]);
    expect(sent.map((s) => s.length)).toEqual([1, 0, 1]);
  });
  it("an unavailable sensor neither alerts nor forgets", () => {
    const { sent, st } = run([[0, at(15)], [1, at(null)], [2, at(15)]]);
    expect(sent.map((s) => s.length)).toEqual([1, 0, 0]);
    expect(Object.keys(st.rules)).toEqual(["battery_low:sensor.front_battery"]);
  });
});

describe("lockBatteries", () => {
  const s = (entity_id: string, state: string, attributes: Record<string, unknown> = {}) =>
    ({ entity_id, state, attributes }) as unknown as HaState;
  it("reads the lock's own sensor and its keypad's", () => {
    const states = [
      s("lock.front_front_door", "locked", { battery_level: 81 }),
      s("sensor.front_front_door_battery", "81"),
      s("sensor.front_front_door_keypad_battery", "50"),
    ];
    const locks = [{ label: "Front Door", entityId: "lock.front_front_door", batteryEntity: "sensor.front_front_door_battery" }];
    expect(lockBatteries(locks, states)).toEqual([
      { label: "Front Door lock", entityId: "sensor.front_front_door_battery", pct: 81 },
      { label: "Front Door keypad", entityId: "sensor.front_front_door_keypad_battery", pct: 50 },
    ]);
  });
  it("falls back to the lock's attribute, and reads 'unavailable' as unknown", () => {
    const locks = [{ label: "Side", entityId: "lock.side" }];
    expect(lockBatteries(locks, [s("lock.side", "locked", { battery_level: 40 })])[0].pct).toBe(40);
    const withSensor = [{ label: "Side", entityId: "lock.side", batteryEntity: "sensor.side_battery" }];
    expect(lockBatteries(withSensor, [s("sensor.side_battery", "unavailable")])[0].pct).toBeNull();
  });
});

describe("urgency", () => {
  const urgentKeys = (inp: AlertInput) =>
    evaluateAlerts(conditions(inp, T0 + 5 * MIN), { rules: {} }, T0 + 5 * MIN).send;
  it("an alarm and very low fuel are urgent; low fuel is not", () => {
    const out = evaluateAlerts(
      conditions(input({ generator: gen({ condition: "alarm", fuelPercent: 10 }) }), T0), EMPTY, T0,
    ).send;
    expect(Object.fromEntries(out.map((n) => [n.key, n.urgent]))).toEqual({
      gen_alarm: true, gen_fuel_low: false, gen_fuel_critical: true,
    });
    expect(urgentKeys(input())).toEqual([]);
  });
  it("the note that an alarm cleared is not urgent", () => {
    const first = evaluateAlerts(conditions(input({ generator: gen({ condition: "alarm" }) }), T0), EMPTY, T0);
    const after = evaluateAlerts(conditions(input(), T0 + MIN), first.next, T0 + MIN).send;
    expect(after.map((n) => [n.key, n.urgent])).toEqual([["gen_alarm", false]]);
  });
});

describe("tickAlertwatch", () => {
  function deps(over: Partial<AlertwatchDeps>, store: { st: AlertwatchState }, mail: string[], house: string[]): AlertwatchDeps {
    return {
      generator: () => gen(),
      houseDownSince: () => null,
      batteries: async () => [],
      notify: async (subject) => { mail.push(subject); },
      notifyHouse: async (_k, title) => { house.push(title); },
      load: () => store.st,
      save: (st) => { store.st = st; },
      now: () => T0,
      ...over,
    };
  }
  it("emails and posts to the house, and remembers it sent", async () => {
    const store = { st: EMPTY }, mail: string[] = [], house: string[] = [];
    const d = deps({ batteries: async () => [{ label: "Front Door lock", entityId: "sensor.b", pct: 12 }] }, store, mail, house);
    await tickAlertwatch(d);
    await tickAlertwatch(d);
    expect(mail).toEqual(["Home: Front Door lock battery is low (12%)"]);
    expect(house).toEqual(["Front Door lock battery is low (12%)"]);
  });
  it("the house not answering keeps battery rules as they were, and a failed house note does not stop the email", async () => {
    const store = { st: { rules: { "battery_low:sensor.b": { badSince: "2026-12-22T00:00:00Z", alertedAt: "2026-12-22T00:00:00Z" } } } };
    const mail: string[] = [], house: string[] = [];
    await tickAlertwatch(deps({
      batteries: async () => null,
      generator: () => gen({ condition: "alarm", alarms: ["Fail To Start"] }),
      notifyHouse: async () => { throw new Error("house is down"); },
    }, store, mail, house));
    expect(mail).toEqual(["Home: generator alarm — Fail To Start"]);
    expect(store.st.rules["battery_low:sensor.b"]).toBeTruthy();
  });
});
