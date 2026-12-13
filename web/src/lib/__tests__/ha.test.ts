import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { explainFetchError, haHealth } from "../ha";

/**
 * The wording of a failed call to Home Assistant. Node's fetch hides the
 * reason for a pre-HTTP failure under `cause`; on 2026-12-11 the server
 * logged a bare "fetch failed" every 30 seconds for five hours while
 * Railway could not reach the house's Nabu Casa address, and nobody could
 * tell from the logs whether the name failed to resolve, the connection
 * was refused or the certificate was bad. The message now says which.
 */

function nodeFetchError(cause: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

describe("explainFetchError", () => {
  it("puts a DNS failure's reason in the message", () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND abc.ui.nabu.casa"), { code: "ENOTFOUND" });
    expect(explainFetchError(nodeFetchError(cause), 5000).message).toBe(
      "fetch failed: getaddrinfo ENOTFOUND abc.ui.nabu.casa",
    );
  });

  it("adds the errno code when the cause's text lacks it", () => {
    const cause = Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
    expect(explainFetchError(nodeFetchError(cause), 5000).message).toBe(
      "fetch failed: CERT_HAS_EXPIRED certificate has expired",
    );
  });

  it("unpacks a happy-eyeballs AggregateError, one reason per address family", () => {
    const v4 = Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), { code: "ECONNREFUSED" });
    const v6 = Object.assign(new Error("connect ENETUNREACH ::1:443"), { code: "ENETUNREACH" });
    const cause = new AggregateError([v4, v6], "");
    expect(explainFetchError(nodeFetchError(cause), 5000).message).toBe(
      "fetch failed: connect ECONNREFUSED 1.2.3.4:443; connect ENETUNREACH ::1:443",
    );
  });

  it("says so when there is no cause at all", () => {
    expect(explainFetchError(nodeFetchError(undefined), 5000).message).toBe("fetch failed (no cause given)");
  });

  it("names our own timeout rather than parroting the abort", () => {
    const abort = new DOMException("This operation was aborted", "AbortError");
    expect(explainFetchError(abort, 5000).message).toBe("Home Assistant did not answer within 5s");
  });

  it("leaves every other error alone", () => {
    const e = new Error("HA_TOKEN is not set");
    expect(explainFetchError(e, 5000)).toBe(e);
  });
});

describe("haHealth", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    process.env.HA_BASE_URL = "https://abc.ui.nabu.casa";
    process.env.HA_TOKEN = "test-token";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.HA_BASE_URL;
    delete process.env.HA_TOKEN;
  });

  it("reports the cause of a connection failure, not a bare 'fetch failed'", async () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND abc.ui.nabu.casa"), { code: "ENOTFOUND" });
    globalThis.fetch = vi.fn(async () => { throw nodeFetchError(cause); }) as unknown as typeof fetch;
    const h = await haHealth();
    expect(h.ok).toBe(false);
    expect(h.message).toBe("fetch failed: getaddrinfo ENOTFOUND abc.ui.nabu.casa");
  });

  it("still reads a healthy API", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ message: "API running." }), { status: 200 })) as unknown as typeof fetch;
    expect(await haHealth()).toEqual({ ok: true, message: "API running." });
  });
});
