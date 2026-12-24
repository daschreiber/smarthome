import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pushConfigured, pushForm, sendPush } from "../push";

const K = { app: "app-key", user: "user-key" };

describe("pushForm", () => {
  it("an ordinary alert is a normal-priority notification", () => {
    const f = pushForm("Home — fuel is low", "Order fuel.", false, K);
    expect(Object.fromEntries(f)).toEqual({
      token: "app-key", user: "user-key", title: "Home — fuel is low", message: "Order fuel.", priority: "0",
    });
  });
  it("an urgent alert is an emergency: repeats every minute for an hour", () => {
    const f = pushForm("t", "m", true, K);
    expect(f.get("priority")).toBe("2");
    expect(f.get("retry")).toBe("60");
    expect(f.get("expire")).toBe("3600");
  });
  it("clips to Pushover's limits", () => {
    const f = pushForm("T".repeat(400), "M".repeat(3000), false, K);
    expect(f.get("title")).toHaveLength(250);
    expect(f.get("message")).toHaveLength(1024);
    expect(f.get("message")?.endsWith("…")).toBe(true);
  });
});

describe("sendPush", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    process.env.PUSHOVER_APP = K.app;
    process.env.PUSHOVER_USER = K.user;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    delete process.env.PUSHOVER_APP;
    delete process.env.PUSHOVER_USER;
    vi.unstubAllGlobals();
  });

  it("is off, and sends nothing, unless both keys are set", async () => {
    delete process.env.PUSHOVER_USER;
    expect(pushConfigured()).toBe(false);
    expect(await sendPush("t", "m")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("posts the form to Pushover", async () => {
    fetchMock.mockResolvedValue({ ok: true });
    expect(await sendPush("t", "m", true)).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.pushover.net/1/messages.json");
    expect(init.method).toBe("POST");
    expect((init.body as URLSearchParams).get("priority")).toBe("2");
  });
  it("a refusal or a network error is false, never a throw", async () => {
    fetchMock.mockResolvedValue({ ok: false });
    expect(await sendPush("t", "m")).toBe(false);
    fetchMock.mockRejectedValue(new Error("offline"));
    expect(await sendPush("t", "m")).toBe(false);
  });
});
