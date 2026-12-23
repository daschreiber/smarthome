import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

/**
 * The generator route's refusals: each one is a flagged audit line, and
 * none of them reaches the controller.
 */
const audit = vi.fn();
const send = vi.fn();
let role: "admin" | "member" | "guest" = "admin";

vi.mock("../audit", () => ({ audit: (e: unknown) => audit(e) }));
vi.mock("../auth", () => ({ authenticate: () => ({ ok: true, user: "dev", role }) }));
vi.mock("../generator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../generator")>()),
  sendGeneratorCommand: (a: unknown) => send(a),
}));

import { POST } from "../../app/api/generator/route";

const post = (body: unknown) =>
  POST({ json: async () => body, headers: new Headers() } as unknown as NextRequest);

describe("POST /api/generator", () => {
  beforeEach(() => {
    audit.mockReset();
    send.mockReset();
    role = "admin";
  });

  it("no confirm: 428, audited as a refused security event, nothing sent", async () => {
    const res = await post({ action: "auto" });
    expect(res.status).toBe(428);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0]).toMatchObject({
      deviceId: "generator", command: "generator_auto", ok: false, security: true, error: "no confirmation",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("a guest: 403, audited, nothing sent", async () => {
    role = "guest";
    const res = await post({ action: "auto", confirm: true });
    expect(res.status).toBe(403);
    expect(audit.mock.calls[0][0]).toMatchObject({ ok: false, security: true, error: "guest account" });
    expect(send).not.toHaveBeenCalled();
  });

  it("Run with no user account behind the caller: 403, audited, nothing sent", async () => {
    const res = await post({ action: "run", confirm: true });
    expect(res.status).toBe(403);
    expect(audit.mock.calls[0][0]).toMatchObject({ command: "generator_run", ok: false, security: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("an unknown action: 400, nothing sent", async () => {
    expect((await post({ action: "test", confirm: true })).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("Auto with confirm: sent once and audited as done", async () => {
    send.mockResolvedValue({ status: "confirmed", mode: "auto" });
    const res = await post({ action: "auto", confirm: true });
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledExactlyOnceWith("auto");
    expect(audit.mock.calls[0][0]).toMatchObject({ ok: true, security: true, resultState: "confirmed:auto" });
  });
});
