import { describe, expect, it } from "vitest";
import {
  startCodexDeviceAuth, pollCodexDeviceAuth, refreshCodexCredential,
} from "../src/codex-oauth.js";

// An access token whose payload carries the account id claim: base64url, unsigned. The module
// only decodes the claim -- it never verifies the signature, because OpenAI is the sole issuer
// and TLS is the trust boundary.
function fakeJwt(accountId: string, plan = "pro"): string {
  const payload = btoa(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan },
  })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `header.${payload}.signature`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

// Bare-status responders; each test names the status it is exercising.
const notFound = async () => new Response("", { status: 404 });
const forbidden = async () => new Response("", { status: 403 });
const serverError = async () => new Response("boom", { status: 500 });

const DEVICE = {
  deviceAuthId: "dev-1", userCode: "ABCD-1234", intervalSeconds: 5, expiresAt: 0,
};

describe("startCodexDeviceAuth", () => {
  it("returns the device code and coerces a string interval to a number", async () => {
    const fetcher = async () => jsonResponse({
      device_auth_id: "dev-1", user_code: "ABCD-1234", interval: "5",
      expires_at: "2026-08-13T06:10:58.053445+00:00",
    });
    const device = await startCodexDeviceAuth(fetcher as unknown as typeof fetch);
    expect(device.deviceAuthId).toBe("dev-1");
    expect(device.userCode).toBe("ABCD-1234");
    expect(device.intervalSeconds).toBe(5);
    expect(device.expiresAt).toBeGreaterThan(Date.now());
  });

  it("throws a clear error when device login is disabled server-side", async () => {
    await expect(startCodexDeviceAuth(notFound as unknown as typeof fetch))
        .rejects.toThrow(/device code login is not enabled/i);
  });

  it("rejects a response missing the device id", async () => {
    const fetcher = async () => jsonResponse({ user_code: "ABCD-1234", interval: "5" });
    await expect(startCodexDeviceAuth(fetcher as unknown as typeof fetch))
        .rejects.toThrow(/invalid/i);
  });
});

describe("pollCodexDeviceAuth", () => {
  it("reports pending on 403", async () => {
    expect(await pollCodexDeviceAuth(DEVICE, forbidden as unknown as typeof fetch))
        .toEqual({ status: "pending" });
  });

  it("reports pending on an authorization_pending error code", async () => {
    const fetcher = async () =>
        jsonResponse({ error: { code: "deviceauth_authorization_pending" } }, 400);
    expect(await pollCodexDeviceAuth(DEVICE, fetcher as unknown as typeof fetch))
        .toEqual({ status: "pending" });
  });

  it("reports slow_down so the caller can back off", async () => {
    const fetcher = async () => jsonResponse({ error: { code: "slow_down" } }, 400);
    expect(await pollCodexDeviceAuth(DEVICE, fetcher as unknown as typeof fetch))
        .toEqual({ status: "slow_down" });
  });

  it("exchanges the authorization code and extracts the account id", async () => {
    const calls: string[] = [];
    const fetcher = async (url: string | URL) => {
      const href = url.toString();
      calls.push(href);
      if (href.endsWith("/deviceauth/token")) {
        return jsonResponse({ authorization_code: "auth-code", code_verifier: "verifier" });
      }
      return jsonResponse({
        access_token: fakeJwt("acct-9"), refresh_token: "refresh-1", expires_in: 864000,
      });
    };
    const result = await pollCodexDeviceAuth(DEVICE, fetcher as unknown as typeof fetch);
    expect(result.status).toBe("complete");
    if (result.status !== "complete") return;
    expect(result.credential.accountId).toBe("acct-9");
    expect(result.credential.plan).toBe("pro");
    expect(result.credential.refresh).toBe("refresh-1");
    expect(result.credential.expires).toBeGreaterThan(Date.now());
    expect(calls.some(c => c.endsWith("/oauth/token"))).toBe(true);
  });

  it("surfaces an unexpected failure rather than looping forever", async () => {
    await expect(pollCodexDeviceAuth(DEVICE, serverError as unknown as typeof fetch))
        .rejects.toThrow(/500/);
  });
});

describe("refreshCodexCredential", () => {
  it("returns the rotated refresh token, not the one passed in", async () => {
    const fetcher = async () => jsonResponse({
      access_token: fakeJwt("acct-9"), refresh_token: "refresh-2", expires_in: 864000,
    });
    const cred = await refreshCodexCredential("refresh-1", fetcher as unknown as typeof fetch);
    expect(cred.refresh).toBe("refresh-2");
    expect(cred.accountId).toBe("acct-9");
  });

  it("throws on invalid_grant so the caller can clear the credential", async () => {
    const fetcher = async () => jsonResponse({ error: "invalid_grant" }, 400);
    await expect(refreshCodexCredential("stale", fetcher as unknown as typeof fetch))
        .rejects.toThrow(/invalid_grant/);
  });

  it("rejects a token with no account id claim", async () => {
    const fetcher = async () => jsonResponse({
      access_token: "header.e30.signature", refresh_token: "r", expires_in: 100,
    });
    await expect(refreshCodexCredential("refresh-1", fetcher as unknown as typeof fetch))
        .rejects.toThrow(/chatgpt_account_id/);
  });
});
