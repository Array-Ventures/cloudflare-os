/**
 * ChatGPT Plus/Pro (Codex) device-code OAuth, implemented with `fetch` only so it runs in
 * workerd.
 *
 * Constants and protocol steps are transcribed from pi-ai 0.83.0
 * `dist/auth/oauth/openai-codex.js`. We deliberately do not import that module: it is guarded
 * for Node and pulls `node:http`/`node:crypto` for the localhost-callback login variant, which
 * we do not use. Re-check this file against pi when bumping the dependency.
 *
 * Why the device variant and not browser login: the browser flow's redirect URI is pinned to
 * http://localhost:1455/auth/callback, a redirect registered against OpenAI's own client id
 * that we cannot add a hosted callback to. The device flow needs no redirect URI of ours, and
 * OpenAI generates the PKCE verifier server-side and hands it back at poll time.
 *
 * These endpoints exist for the Codex CLI and are not a contractual API; see
 * plans/codex-subscription-provider.md.
 */

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_BASE_URL = "https://auth.openai.com";
const TOKEN_URL = `${AUTH_BASE_URL}/oauth/token`;
const DEVICE_USER_CODE_URL = `${AUTH_BASE_URL}/api/accounts/deviceauth/usercode`;
const DEVICE_TOKEN_URL = `${AUTH_BASE_URL}/api/accounts/deviceauth/token`;
const DEVICE_REDIRECT_URI = `${AUTH_BASE_URL}/deviceauth/callback`;
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

/** Where the user goes to enter their code. */
export const CODEX_DEVICE_VERIFICATION_URI = `${AUTH_BASE_URL}/codex/device`;

/** How long a device code stays usable. Matches pi's 15-minute cap. */
export const CODEX_DEVICE_TIMEOUT_MS = 15 * 60 * 1000;

export type CodexCredential = {
  access: string;
  refresh: string;
  /** Epoch millis at which `access` expires. Observed lifetime is 10 days. */
  expires: number;
  accountId: string;
  plan?: string;
};

export type CodexDeviceAuth = {
  deviceAuthId: string;
  userCode: string;
  intervalSeconds: number;
  /** Epoch millis after which polling should stop. */
  expiresAt: number;
};

export type CodexPollResult =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "complete"; credential: CodexCredential };

function decodeJwtClaims(token: string): Record<string, any> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
}

/**
 * Build a credential from a token response. The account id is a claim inside the access token
 * itself, and pi's stream implementation re-derives it the same way, so the access token is the
 * only credential that ever has to travel downstream.
 */
function credentialFromTokenResponse(json: any, operation: string): CodexCredential {
  if (!json?.access_token || !json.refresh_token || typeof json.expires_in !== "number") {
    throw new Error(`OpenAI Codex token ${operation} response missing fields`);
  }
  const claims = decodeJwtClaims(json.access_token)?.[JWT_CLAIM_PATH];
  const accountId = claims?.chatgpt_account_id;
  if (typeof accountId !== "string" || accountId === "") {
    throw new Error("OpenAI Codex token has no chatgpt_account_id claim");
  }
  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
    plan: typeof claims?.chatgpt_plan_type === "string" ? claims.chatgpt_plan_type : undefined,
  };
}

async function readJson(response: Response, operation: string): Promise<any> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
        `OpenAI Codex ${operation} failed (${response.status})` + (text ? `: ${text}` : ""));
  }
  return response.json();
}

export async function startCodexDeviceAuth(fetcher: typeof fetch = fetch)
    : Promise<CodexDeviceAuth> {
  const response = await fetcher(DEVICE_USER_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
  });
  if (response.status === 404) {
    throw new Error(
        "OpenAI Codex device code login is not enabled for this account. " +
        "Sign in with the Codex CLI instead.");
  }
  const json = await readJson(response, "device code request");
  const intervalSeconds = Number(json?.interval);
  if (!json?.device_auth_id || !json.user_code ||
      !Number.isFinite(intervalSeconds) || intervalSeconds < 0) {
    throw new Error("Invalid OpenAI Codex device code response");
  }
  return {
    deviceAuthId: json.device_auth_id,
    userCode: json.user_code,
    intervalSeconds,
    expiresAt: Date.now() + CODEX_DEVICE_TIMEOUT_MS,
  };
}

export async function pollCodexDeviceAuth(
    device: CodexDeviceAuth, fetcher: typeof fetch = fetch): Promise<CodexPollResult> {
  const response = await fetcher(DEVICE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
  });

  if (response.ok) {
    const json = await response.json() as any;
    if (!json?.authorization_code || !json.code_verifier) {
      throw new Error("Invalid OpenAI Codex device auth token response");
    }
    return {
      status: "complete",
      credential: await exchangeAuthorizationCode(
          json.authorization_code, json.code_verifier, fetcher),
    };
  }

  // 403 and 404 both mean "not approved yet" on this endpoint.
  if (response.status === 403 || response.status === 404) return { status: "pending" };

  const body = await response.text().catch(() => "");
  let code: string | undefined;
  try {
    const error = JSON.parse(body)?.error;
    code = typeof error === "object" ? error?.code : error;
  } catch { /* non-JSON error body */ }
  if (code === "deviceauth_authorization_pending") return { status: "pending" };
  if (code === "slow_down") return { status: "slow_down" };
  throw new Error(
      `OpenAI Codex device auth failed (${response.status})` + (body ? `: ${body}` : ""));
}

async function exchangeAuthorizationCode(
    code: string, verifier: string, fetcher: typeof fetch): Promise<CodexCredential> {
  const response = await fetcher(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: DEVICE_REDIRECT_URI,
    }),
  });
  return credentialFromTokenResponse(await readJson(response, "token exchange"), "exchange");
}

/**
 * Exchange a refresh token. Verified behavior: every refresh ROTATES the refresh token and
 * invalidates the previous one, so the returned credential must be persisted before the caller
 * does anything else with it.
 */
export async function refreshCodexCredential(
    refreshToken: string, fetcher: typeof fetch = fetch): Promise<CodexCredential> {
  const response = await fetcher(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }),
  });
  return credentialFromTokenResponse(await readJson(response, "token refresh"), "refresh");
}
