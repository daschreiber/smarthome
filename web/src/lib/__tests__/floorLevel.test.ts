import { describe, expect, it } from "vitest";
import { CommandSchema, assertCommandAllowed, buildServiceCall } from "../commands";
import {
  DEFAULT_ON_LEVEL,
  levelCall,
  levelEntityId,
  levelExpectedStates,
  levelFromState,
  levelPowerState,
  powerRead,
} from "../floorLevel";
import type { HaState } from "../ha";
import { commandEntityIds, deviceUnreachable } from "../reachability";
import { buildDevices, registry, type Device, type MapRow } from "../registry";
import { systemDevices, systemTargets } from "../execute";
import { dueTimers, type TimerRule } from "../timers";
import { toCommand } from "../assistant";
import { fromCommand } from "../mcp";

const SELECTOR = "input_select.lounge_floor_heating_level";
const relayRow: MapRow = {
  entity_id: "light.knx_switch_6th_fh_lounge_dining",
  domain: "light",
  original_name: "KNX Switch 6th - FH - Lounge+Dining",
  display_name: "Floor Heating",
  room: "Lounge",
  floor: 6,
  category: "floor_heating",
  group: "Climate & Comfort",
  visible: false,
};
const [plain] = buildDevices([relayRow]);
const [leveled] = buildDevices([{ ...relayRow, level_entity: SELECTOR }]);
const select = (option: string) => ({
  domain: "input_select", service: "select_option", data: { entity_id: SELECTOR, option },
});

describe("registry — a floor with a level selector", () => {
  it("takes a level as well as on/off, and remembers its selector", () => {
    expect(leveled.kind).toBe("heating");
    expect(leveled.capabilities).toEqual(["on_off", "heat_level"]);
    expect(leveled.levelEntityId).toBe(SELECTOR);
    // The relay stays the device's entity: it says whether the mat is on.
    expect(leveled.entityId).toBe("light.knx_switch_6th_fh_lounge_dining");
  });
  it("a plain relay floor is unchanged: on/off only", () => {
    expect(plain.capabilities).toEqual(["on_off"]);
    expect(plain.levelEntityId).toBeUndefined();
    expect(levelEntityId(plain)).toBeNull();
  });
  it("the same device id either way — adding levels doesn't orphan favourites or timers", () => {
    expect(leveled.id).toBe(plain.id);
  });
});

describe("commands — a level floor is driven through its selector", () => {
  it("each level selects the matching Home Assistant option", () => {
    expect(buildServiceCall(leveled, { command: "set_heat_level", level: "off" })).toEqual(select("Off"));
    expect(buildServiceCall(leveled, { command: "set_heat_level", level: "low" })).toEqual(select("Low"));
    expect(buildServiceCall(leveled, { command: "set_heat_level", level: "medium" })).toEqual(select("Medium"));
    expect(buildServiceCall(leveled, { command: "set_heat_level", level: "high" })).toEqual(select("High"));
  });
  it("off is level Off; a bare on is Medium", () => {
    expect(buildServiceCall(leveled, { command: "turn_off" })).toEqual(select("Off"));
    expect(DEFAULT_ON_LEVEL).toBe("medium");
    expect(buildServiceCall(leveled, { command: "turn_on" })).toEqual(select("Medium"));
  });
  it("never touches the relay directly — the automation would switch it straight back", () => {
    for (const cmd of [{ command: "turn_on" }, { command: "turn_off" }] as const) {
      expect(JSON.stringify(buildServiceCall(leveled, cmd))).not.toContain("light.");
    }
  });
  it("only the four levels parse", () => {
    expect(CommandSchema.safeParse({ command: "set_heat_level", level: "medium" }).success).toBe(true);
    expect(CommandSchema.safeParse({ command: "set_heat_level", level: "boost" }).success).toBe(false);
    expect(CommandSchema.safeParse({ command: "set_heat_level" }).success).toBe(false);
  });
  it("a plain relay floor still switches its relay, and takes no level", () => {
    expect(levelCall(plain, { command: "turn_on" })).toBeNull();
    expect(buildServiceCall(plain, { command: "turn_on" })).toEqual({
      domain: "light", service: "turn_on", data: { entity_id: plain.entityId },
    });
    expect(() => assertCommandAllowed(plain, { command: "set_heat_level", level: "low" })).toThrow(/does not support/);
  });
  it("a level floor takes no target temperature", () => {
    expect(() => buildServiceCall(leveled, { command: "set_temperature", temperature: 22 })).toThrow(/does not support/);
  });
  it("commands prove themselves on the selector's option", () => {
    expect(levelExpectedStates({ command: "turn_on" })).toEqual(["Medium"]);
    expect(levelExpectedStates({ command: "turn_off" })).toEqual(["Off"]);
    expect(levelExpectedStates({ command: "set_heat_level", level: "high" })).toEqual(["High"]);
    expect(levelExpectedStates({ command: "set_brightness", brightnessPct: 50 })).toBeNull();
  });
});

describe("state — on is 'a level is set', not 'the mat is drawing power'", () => {
  it("reads the selector's options, and nothing else", () => {
    expect(levelFromState("Off")).toBe("off");
    expect(levelFromState("Low")).toBe("low");
    expect(levelFromState("Medium")).toBe("medium");
    expect(levelFromState("High")).toBe("high");
    expect(levelFromState("unavailable")).toBeNull();
    expect(levelFromState("unknown")).toBeNull();
    expect(levelFromState(undefined)).toBeNull();
  });
  it("any level but Off is on; unavailable and unknown pass through", () => {
    expect(levelPowerState("Low")).toBe("on");
    expect(levelPowerState("Medium")).toBe("on");
    expect(levelPowerState("High")).toBe("on");
    expect(levelPowerState("Off")).toBe("off");
    expect(levelPowerState("unavailable")).toBe("unavailable");
    expect(levelPowerState("unknown")).toBe("unknown");
  });
  it("power is read from the selector for a level floor, the relay for a plain one", () => {
    const l = powerRead(leveled);
    expect(l.entityId).toBe(SELECTOR);
    expect(l.isOn("Low")).toBe(true);
    expect(l.isOn("Off")).toBe(false);
    expect(l.isOn("on")).toBe(false);
    const p = powerRead(plain);
    expect(p.entityId).toBe(plain.entityId);
    expect(p.isOn("on")).toBe(true);
  });
});

describe("reachability — the selector is what a command has to reach", () => {
  it("a level floor's commands land on its selector", () => {
    expect(commandEntityIds(leveled)).toEqual([SELECTOR]);
    expect(commandEntityIds(plain)).toEqual([plain.entityId]);
  });
  it("a selector that is gone makes the floor unreachable, even with the relay alive", () => {
    const reads: Record<string, { state: string } | null> = {
      [leveled.entityId]: { state: "on" },
      [SELECTOR]: null,
    };
    expect(deviceUnreachable(leveled, (id) => reads[id])).toBe(true);
  });
});

describe("agents (assistant and MCP) — levels travel as a number, 0 to 3", () => {
  const action = (value: number | null) =>
    ({ type: "device", deviceId: leveled.id, command: "set_heat_level", value }) as const;
  it("0 off, 1 low, 2 medium, 3 high", () => {
    expect(toCommand(action(0))).toEqual({ command: "set_heat_level", level: "off" });
    expect(toCommand(action(1))).toEqual({ command: "set_heat_level", level: "low" });
    expect(toCommand(action(2))).toEqual({ command: "set_heat_level", level: "medium" });
    expect(toCommand(action(3))).toEqual({ command: "set_heat_level", level: "high" });
  });
  it("refuses anything else rather than guessing a level", () => {
    expect(() => toCommand(action(4))).toThrow(/0 \(off\)/);
    expect(() => toCommand(action(-1))).toThrow(/0 \(off\)/);
    expect(() => toCommand(action(null))).toThrow(/needs a value/);
  });
  it("round-trips, so a listed automation step can be sent back unchanged", () => {
    for (const v of [0, 1, 2, 3]) {
      expect(fromCommand(toCommand(action(v)))).toEqual({ command: "set_heat_level", value: v });
    }
  });
});

describe("the house as mapped (entity_map.json)", () => {
  const heating = () => systemDevices("heating");
  const room = (name: string) => heating().find((d) => d.room === name) as Device;
  it("the four 6th-floor relays each have one selector, shared by the rooms on that relay", () => {
    expect(room("Master Bedroom").levelEntityId).toBe("input_select.master_bedroom_floor_heating_level");
    expect(room("Master Bathroom").levelEntityId).toBe("input_select.master_bedroom_floor_heating_level");
    expect(room("Lounge").levelEntityId).toBe("input_select.lounge_floor_heating_level");
    expect(room("Kitchen").levelEntityId).toBe("input_select.kitchen_floor_heating_level");
    expect(room("Entrance").levelEntityId).toBe("input_select.kitchen_floor_heating_level");
    expect(room("Master Corridor").levelEntityId).toBe("input_select.walk_in_closet_floor_heating_level");
  });
  it("the Utility Room (its own panel) is the only plain relay left", () => {
    expect(heating().filter((d) => !d.levelEntityId).map((d) => d.room)).toEqual(["Utility Room"]);
  });
  it("each 5th-floor relay has its own selector", () => {
    const fifth = heating().filter((d) => d.floor === 5);
    expect(fifth).toHaveLength(9);
    for (const d of fifth) expect(d.capabilities, d.room).toContain("heat_level");
    expect(new Set(fifth.map((d) => d.levelEntityId)).size).toBe(9);
    expect(room("Guest Bathroom").levelEntityId).toBe("input_select.guest_bathroom_floor_heating_level");
    expect(room("Daniel's Study").levelEntityId).toBe("input_select.daniel_s_study_floor_heating_level");
  });
  it("a relay never carries two different selectors, and a selector never serves two relays", () => {
    const byRelay = new Map<string, Set<string | undefined>>();
    const bySelector = new Map<string, Set<string>>();
    for (const d of heating()) {
      byRelay.set(d.entityId, (byRelay.get(d.entityId) ?? new Set()).add(d.levelEntityId));
      if (d.levelEntityId) bySelector.set(d.levelEntityId, (bySelector.get(d.levelEntityId) ?? new Set()).add(d.entityId));
    }
    for (const [relay, selectors] of byRelay) expect(selectors.size, relay).toBe(1);
    for (const [selector, relays] of bySelector) expect(relays.size, selector).toBe(1);
  });
  it("'all heating off' reaches a shared selector once, as Off", () => {
    const targets = systemTargets("heating", "turn_off").filter(
      (d) => d.levelEntityId === "input_select.master_bedroom_floor_heating_level",
    );
    expect(targets.length).toBe(1);
    expect(buildServiceCall(targets[0], { command: "turn_off" }).data).toEqual({
      entity_id: "input_select.master_bedroom_floor_heating_level", option: "Off",
    });
  });
});

describe("auto-off timers on a level floor", () => {
  const device = registry().devices.find((d) => d.kind === "heating" && d.room === "Lounge") as Device;
  const rule: TimerRule = {
    id: "t1", deviceId: device.id, afterMinutes: 120, enabled: true, createdBy: "test", createdAt: "",
  };
  const now = Date.parse("2026-12-08T20:00:00Z");
  const st = (entity_id: string, state: string, minutesAgo: number): [string, HaState] => [
    entity_id,
    {
      entity_id, state, attributes: {},
      last_changed: new Date(now - minutesAgo * 60_000).toISOString(),
      last_updated: new Date(now - minutesAgo * 60_000).toISOString(),
    } as HaState,
  ];
  it("counts from when the level was set, not from the relay's latest burst", () => {
    // Low since 3h ago; the relay last kicked in 10 minutes ago.
    const states = new Map([st(SELECTOR, "Low", 180), st(device.entityId, "on", 10)]);
    expect(dueTimers([rule], states, now).map((d) => d.rule.id)).toEqual(["t1"]);
  });
  it("is not due while the level is Off, whatever the relay says", () => {
    const states = new Map([st(SELECTOR, "Off", 180), st(device.entityId, "on", 180)]);
    expect(dueTimers([rule], states, now)).toEqual([]);
  });
  it("is not due before its time", () => {
    const states = new Map([st(SELECTOR, "High", 30)]);
    expect(dueTimers([rule], states, now)).toEqual([]);
  });
});
