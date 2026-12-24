import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const audit = vi.fn();
const alertAdmins = vi.fn();
let role: "admin" | "member" | "guest" = "admin";

vi.mock("../audit", () => ({ audit: (e: unknown) => audit(e) }));
vi.mock("../auth", () => ({ authenticate: () => ({ ok: true, user: "dev", role }) }));
vi.mock("../hawatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hawatch")>()),
  alertAdmins: (...a: unknown[]) => alertAdmins(...a),
}));

import { POST } from "../../app/api/alerts/test/route";
import { _resetTestAlert } from "../hawatch";

const post = () => POST({ headers: new Headers() } as unknown as NextRequest);

describe("POST /api/alerts/test", () => {
  beforeEach(() => {
    audit.mockReset();
    alertAdmins.mockReset().mockResolvedValue({ email: "sent", push: "off" });
    role = "admin";
    _resetTestAlert();
  });

  it("only admins can send one", async () => {
    role = "member";
    expect((await post()).status).toBe(403);
    expect(alertAdmins).not.toHaveBeenCalled();
  });
  it("sends an ordinary alert, reports each channel, and audits it", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "sent", push: "off" });
    expect(alertAdmins.mock.calls[0][0]).toBe("Home: test alert");
    expect(alertAdmins.mock.calls[0][2]).toBeUndefined();
    expect(audit.mock.calls[0][0]).toMatchObject({ command: "test_alert", ok: true, resultState: "email sent, phone off" });
  });
  it("a second one within a minute is refused", async () => {
    await post();
    expect((await post()).status).toBe(429);
    expect(alertAdmins).toHaveBeenCalledTimes(1);
  });
  it("nothing delivered is audited as not ok", async () => {
    alertAdmins.mockResolvedValue({ email: "failed", push: "off" });
    await post();
    expect(audit.mock.calls[0][0]).toMatchObject({ ok: false });
  });
});
