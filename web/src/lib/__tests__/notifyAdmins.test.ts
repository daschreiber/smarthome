import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendEmail = vi.fn();
const sendPush = vi.fn();
const flags = { email: false, push: false, admins: ["a@example.test"] };

vi.mock("../email", () => ({ emailConfigured: () => flags.email, sendEmail: (...a: unknown[]) => sendEmail(...a) }));
vi.mock("../push", () => ({ pushConfigured: () => flags.push, sendPush: (...a: unknown[]) => sendPush(...a) }));
vi.mock("../users", () => ({ listUsers: () => flags.admins.map((email) => ({ email, role: "admin" })) }));

import { notifyAdmins } from "../hawatch";

describe("notifyAdmins", () => {
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    flags.email = false; flags.push = false; flags.admins = ["a@example.test"];
    sendEmail.mockReset().mockResolvedValue(true);
    sendPush.mockReset().mockResolvedValue(true);
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  it("with no channel set up, logs one line and sends nothing", async () => {
    await notifyAdmins("Home: x", "body", "t");
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
    expect(errors.mock.calls[0][0]).toContain("no alert channel");
  });
  it("sends on both channels, passing urgency to the phone", async () => {
    flags.email = true; flags.push = true;
    await notifyAdmins("Home: generator alarm", "body", "t", true);
    expect(sendEmail).toHaveBeenCalledWith(["a@example.test"], "Home: generator alarm", "body");
    expect(sendPush).toHaveBeenCalledWith("Home — generator alarm", "body", true);
    expect(errors).not.toHaveBeenCalled();
  });
  it("the phone alone works: no email key, or no admin users", async () => {
    flags.push = true; flags.admins = [];
    await notifyAdmins("Home: x", "body");
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPush).toHaveBeenCalledWith("Home — x", "body", false);
  });
  it("a failed email does not stop the phone alert, and is logged", async () => {
    flags.email = true; flags.push = true;
    sendEmail.mockResolvedValue(false);
    await notifyAdmins("Home: x", "body", "t");
    expect(sendPush).toHaveBeenCalled();
    expect(errors.mock.calls[0][0]).toContain("alert email failed");
  });
});
