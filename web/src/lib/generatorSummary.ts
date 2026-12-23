import type { GeneratorStatus } from "./generator";

/**
 * The generator tile's two lines, shared so every screen says the same
 * thing. Pure, and safe to import in the browser (types only from
 * lib/generator, which reads the volume).
 *
 * A stale reading is never dressed up as current: when the link to
 * Datakom's cloud is down the tile says so and dates what it last knew.
 */
export function generatorSummary(
  g: GeneratorStatus,
  clock: (iso: string) => string = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
): { headline: string; detail: string; running: boolean; attention: boolean } | null {
  if (!g.configured) return null;
  const r = g.reading;
  if (!r) return { headline: "no reading yet", detail: "waiting for the generator's controller", running: false, attention: true };

  const facts: string[] = [];
  if (r.mode) facts.push(r.mode === "auto" ? "Auto" : r.mode === "stop" ? "Stop mode" : r.mode === "test" ? "Test mode" : "Run mode");
  if (r.fuelPercent != null) facts.push(`fuel ${Math.round(r.fuelPercent)}%`);
  if (r.batteryVolts != null) facts.push(`battery ${r.batteryVolts.toFixed(1)} V`);
  if (r.runHours != null) facts.push(`${Math.round(r.runHours)} h run`);
  if (r.hoursToService != null) facts.push(`service in ${Math.round(r.hoursToService)} h`);
  const detail = facts.join(" · ");

  if (g.stale) {
    return { headline: `no reading since ${clock(r.at)}`, detail: detail ? `last known: ${detail}` : "", running: false, attention: true };
  }
  const trouble = r.condition === "alarm" ? "alarm" : r.condition === "warning" ? "warning" : r.condition === "caution" ? "caution" : null;
  // The controller's own step, when it is doing something: "cranking", "on load", "cooling down".
  const step = r.stateCode ? r.state : null;
  const state = step ?? (r.engineRunning === true ? "running" : r.engineRunning === false ? "standing by" : "state unknown");
  // Auto is the only mode in which it starts by itself in a power cut.
  const notAuto = r.mode !== null && r.mode !== "auto" && r.engineRunning !== true;
  return {
    headline: (trouble ? `${trouble} · ${state}` : state) + (notAuto ? " · will not start by itself" : ""),
    detail,
    running: r.engineRunning === true,
    attention: trouble !== null || notAuto,
  };
}
