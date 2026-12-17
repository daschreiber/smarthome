import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeOnDevice } from "../execute";
import { callService } from "../ha";
import { registry } from "../registry";
import { isRetired } from "../retired";

vi.mock("../ha", async (orig) => ({
  ...(await orig<typeof import("../ha")>()),
  callService: vi.fn(async () => undefined), getStates: vi.fn(async () => []), getState: vi.fn(async () => null),
}));

/** Every path to a device runs through executeOnDevice: a retired one only ever takes "off". */
describe("executeOnDevice on a retired device", () => {
  const device = registry().devices.find(isRetired)!;
  beforeEach(() => vi.clearAllMocks());

  it("drops turn_on and a set-point without calling Home Assistant or throwing", async () => {
    await executeOnDevice(device, { command: "turn_on" });
    await executeOnDevice(device, { command: "set_temperature", temperature: 18 });
    expect(callService).not.toHaveBeenCalled();
  });

  it("still sends turn_off", async () => {
    await executeOnDevice(device, { command: "turn_off" });
    expect(callService).toHaveBeenCalled();
  });
});
