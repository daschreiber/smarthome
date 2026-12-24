import {
  dueSteps, listAutomations, markFired, nowParts, recordHoldReasserts, stepHoldActive,
  type Step, type SunEvents,
} from "./automations";
import { automationActiveNow, isAway } from "./away";
import { executeAction, executeOnDevice, stepHoldLights } from "./execute";
import { dueTimers, listTimers } from "./timers";
import { tickRetiredwatch } from "./retiredwatch";
import { tickGymwatch } from "./gymwatch";
import { tickSteamwatch } from "./steamwatch";
import { tickAlertwatch } from "./alertwatch";
import { tickPowerwatch } from "./powerwatch";
import { tickGenerator } from "./generator";
import { tickLiftwatch } from "./liftwatch";
import { loadSleepwatch, tickSleepwatch } from "./sleepwatch";
import { getStates } from "./ha";
import { sunEvents } from "./sun";
import { effectiveDayNow, needsSunsetToday } from "./holidays";
import { audit } from "./audit";
import { tickHaWatch } from "./hawatch";

/**
 * In-process scheduler: ticks every 30s, fires due automation steps once
 * per minute-key. Started from src/instrumentation.ts in the long-running
 * server. A global guard prevents double-starts under dev HMR.
 */

const GUARD = Symbol.for("smarthome.scheduler");

/** "<date>:<day>" of the last weekday substitution logged — one line per flip, not per tick. */
let lastSubstitutionLogged = "";

type GlobalWithGuard = typeof globalThis & { [GUARD]?: boolean };

export function startScheduler(): void {
  const g = globalThis as GlobalWithGuard;
  if (g[GUARD]) return;
  g[GUARD] = true;
  console.log(`[scheduler] started (tz=${process.env.APP_TZ ?? "system"})`);
  // The sleep watcher's state survives restarts on the volume — say what we
  // woke up with, so a mid-night restart is reconstructable from logs.
  try {
    console.log("[sleepwatch] state at boot:", loadSleepwatch());
  } catch { /* logging only */ }
  setInterval(tick, 30_000).unref?.();
}

export async function tick(): Promise<void> {
  // The automations block must not take the timers or the sleep watcher
  // down with it — a failed sun lookup at 08:00 once meant no tickSleepwatch
  // at all. Each section fails alone.
  let due: ReturnType<typeof dueSteps> = [];
  const now = nowParts();
  // The away flag gates automations by their activeWhen mode ("always" by
  // default, "home"-only, or "away"-only — see lib/away.ts); auto-off
  // timers and the sleep watcher decide for themselves (timers keep
  // working, the watcher stands down). Read once so one tick sees one
  // answer.
  let away = false;
  try {
    away = isAway();
  } catch (err) {
    console.error("[scheduler] away state read failed (treating as home):", err);
  }
  try {
    const items = listAutomations().filter((a) => automationActiveNow(a, away));
    // Only consult HA's sun entity when a sun-triggered step could fire —
    // or when today's weekday substitution turns on sunset (a holy day
    // running into another; see lib/yomtov.ts).
    let sun: SunEvents | undefined;
    if (items.some((a) => a.enabled && a.steps.some((s) => s.sun)) || needsSunsetToday(now.date)) {
      sun = await sunEvents();
    }
    // Jewish holidays follow Shabbat by weekday substitution: the due-check
    // sees Saturday on a holy day and Friday on the day before, so every
    // `days`-restricted step follows untouched. Date and minute stay civil.
    const day = effectiveDayNow(now, sun);
    if (day !== now.day && lastSubstitutionLogged !== `${now.date}:${day}`) {
      lastSubstitutionLogged = `${now.date}:${day}`;
      console.log(`[scheduler] ${now.date} runs as ${day === 6 ? "Saturday" : "Friday"} (Jewish holiday)`);
    }
    due = dueSteps(items, { ...now, day }, sun);
  } catch (err) {
    console.error("[scheduler] automations tick failed:", err);
  }
  for (const { automation, stepIndex } of due) {
    // Mark first so a slow action can't double-fire on the next tick.
    markFired(automation.id, stepIndex, now);
    const step = automation.steps[stepIndex];
    const started = Date.now();
    const failures: string[] = [];
    let total = 0;
    for (const action of step.actions) {
      try {
        const r = await executeAction(action);
        total += r.total;
        failures.push(...r.failed.map((f) => `${f.target}: ${f.error}`));
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    audit({
      ts: new Date().toISOString(),
      user: `automation:${automation.id}`,
      deviceId: "automations",
      entityId: `automation.${automation.id}`,
      command: `fire_step_${stepIndex}`,
      args: { at: step.time ?? `${step.sun}${step.sunOffsetMinutes ? `${step.sunOffsetMinutes > 0 ? "+" : ""}${step.sunOffsetMinutes}` : ""}`, targets: total },
      ok: failures.length === 0,
      durationMs: Date.now() - started,
      error: failures.length ? failures.join("; ") : undefined,
    });
    console.log(
      `[scheduler] ${automation.name} step ${stepIndex} fired at ${now.hhmm}` +
      (failures.length ? ` with ${failures.length} failure(s)` : ""),
    );
  }

  await tickHolds(now, away);
  await tickTimers();
  // The TV follower runs BEFORE Sleep sense on purpose: at bedtime the
  // lift stows, the follower turns the Control4 room off, and only then
  // does the sleep watcher (which arms on that same stowed lift) start the
  // noise — the other order would have Room Off land right after the
  // noise starts. Each section still fails alone.
  try {
    await tickLiftwatch();
  } catch (err) {
    console.error("[scheduler] liftwatch tick failed:", err);
  }
  await tickSleepwatch();
  try {
    await tickRetiredwatch();
  } catch (err) {
    console.error("[scheduler] retiredwatch tick failed:", err);
  }
  try {
    await tickGymwatch();
  } catch (err) {
    console.error("[scheduler] gymwatch tick failed:", err);
  }
  try {
    await tickSteamwatch();
  } catch (err) {
    console.error("[scheduler] steamwatch tick failed:", err);
  }
  // Before powerwatch, which asks it whether the engine is running.
  try {
    await tickGenerator();
  } catch (err) {
    console.error("[scheduler] generator tick failed:", err);
  }
  try {
    await tickPowerwatch();
  } catch (err) {
    console.error("[scheduler] powerwatch tick failed:", err);
  }
  // After the generator reading and the power source are settled for this
  // tick: alerts on what they and the lock's batteries show (lib/alertwatch).
  try {
    await tickAlertwatch();
  } catch (err) {
    console.error("[scheduler] alertwatch tick failed:", err);
  }
  // Last, and alone: is the house there at all? Fifteen minutes of "no"
  // becomes one email (lib/hawatch) — the 2026-12-11 morning nobody heard
  // about until the blinds stayed down.
  try {
    await tickHaWatch();
  } catch (err) {
    console.error("[scheduler] hawatch tick failed:", err);
  }
}

/**
 * A hold never wars forever: after this many re-asserts in one firing it
 * logs a single give-up entry and stands down — so a determined external
 * system (or a human at a wall switch) wins within a few minutes, with the
 * whole fight timestamped in the audit log.
 */
const HOLD_MAX_REASSERTS = 8;

/**
 * holdUntil enforcement: while a fired step's hold window is open, any of
 * its lights reporting "off" gets switched back on. Only positive evidence
 * counts — an entity going unavailable is not a reason to re-command.
 */
async function tickHolds(now: ReturnType<typeof nowParts>, away: boolean): Promise<void> {
  let holds: Array<{ id: string; name: string; stepIndex: number; step: Step }>;
  try {
    holds = [];
    for (const a of listAutomations()) {
      if (!a.enabled) continue;
      // An automation inactive in the current home/away state must not
      // keep re-lighting its hold — the hold is part of the automation.
      if (!automationActiveNow(a, away)) continue;
      a.steps.forEach((step, stepIndex) => {
        if (stepHoldActive(step, now)) holds.push({ id: a.id, name: a.name, stepIndex, step });
      });
    }
  } catch (err) {
    console.error("[scheduler] holds load failed:", err);
    return;
  }
  if (holds.length === 0) return; // don't poll HA for nothing
  try {
    const states = new Map((await getStates()).map((s) => [s.entity_id, s]));
    for (const h of holds) {
      const off = stepHoldLights(h.step).filter((d) => states.get(d.entityId)?.state === "off");
      if (off.length === 0) continue;
      const used = h.step.holdReasserts ?? 0;
      if (used >= HOLD_MAX_REASSERTS) {
        if (used === HOLD_MAX_REASSERTS) {
          // Bump past the cap so the surrender is audited exactly once.
          recordHoldReasserts(h.id, h.stepIndex, used + 1);
          audit({
            ts: new Date().toISOString(), user: `automation:${h.id}`, deviceId: "automations",
            entityId: `automation.${h.id}`, command: `hold_gave_up_step_${h.stepIndex}`,
            args: { after: HOLD_MAX_REASSERTS, stillOff: off.map((d) => d.id) },
            ok: false, durationMs: 0,
            error: `something keeps turning these off — stood down after ${HOLD_MAX_REASSERTS} re-asserts`,
          });
          console.log(`[scheduler] hold: ${h.name} gave up after ${HOLD_MAX_REASSERTS} re-asserts`);
        }
        continue;
      }
      // Count first so a crash mid-command can't reset the budget.
      recordHoldReasserts(h.id, h.stepIndex, used + 1);
      const started = Date.now();
      const failures: string[] = [];
      for (const d of off) {
        try {
          await executeOnDevice(d, { command: "turn_on" });
        } catch (err) {
          failures.push(`${d.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      audit({
        ts: new Date().toISOString(), user: `automation:${h.id}`, deviceId: "automations",
        entityId: `automation.${h.id}`, command: `hold_reassert_step_${h.stepIndex}`,
        args: { relit: off.map((d) => d.id), holdUntil: h.step.holdUntil, attempt: used + 1 },
        ok: failures.length === 0, durationMs: Date.now() - started,
        error: failures.length ? failures.join("; ") : undefined,
      });
      console.log(
        `[scheduler] hold: ${h.name} re-lit ${off.length} light(s), attempt ${used + 1}/${HOLD_MAX_REASSERTS}`,
      );
    }
  } catch (err) {
    console.error("[scheduler] holds tick failed:", err);
  }
}

/**
 * Auto-off timers: turn devices off once they've been on longer than their
 * rule allows. No fired-state to track — once the device is off it stops
 * being due, and if a command is lost the rule retries next tick.
 */
async function tickTimers(): Promise<void> {
  let rules: ReturnType<typeof listTimers>;
  try {
    rules = listTimers().filter((r) => r.enabled);
  } catch (err) {
    console.error("[scheduler] timers load failed:", err);
    return;
  }
  if (rules.length === 0) return; // don't poll HA for nothing
  try {
    const states = new Map((await getStates()).map((s) => [s.entity_id, s]));
    for (const { rule, device } of dueTimers(rules, states, Date.now())) {
      const started = Date.now();
      try {
        await executeOnDevice(device, { command: "turn_off" });
        audit({
          ts: new Date().toISOString(), user: `timer:${rule.id}`, deviceId: device.id,
          entityId: device.entityId, command: "auto_off",
          args: { afterMinutes: rule.afterMinutes }, ok: true, durationMs: Date.now() - started,
        });
        console.log(`[scheduler] auto-off: ${device.id} after ${rule.afterMinutes}min`);
      } catch (err) {
        audit({
          ts: new Date().toISOString(), user: `timer:${rule.id}`, deviceId: device.id,
          entityId: device.entityId, command: "auto_off",
          args: { afterMinutes: rule.afterMinutes }, ok: false, durationMs: Date.now() - started,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    console.error("[scheduler] timers tick failed:", err);
  }
}
