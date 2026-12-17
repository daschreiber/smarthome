import type { Device } from "./registry";

/**
 * Retired devices: hardware that is broken for good and must never run.
 *
 * The Sauna room's A/C (owner, 2026-12-17: "isn't working and won't ever").
 * Nothing may switch a retired device on — scenes, automations, followers
 * and the assistant all reach devices through executeOnDevice, which drops
 * every command for one except turn_off — and lib/retiredwatch switches it
 * off whenever it reads on, whoever turned it on.
 */
export const RETIRED_ENTITIES: readonly string[] = ["climate.ac_heating_a_c_sauna"];

export function isRetired(device: Pick<Device, "entityId">): boolean {
  return RETIRED_ENTITIES.includes(device.entityId);
}
