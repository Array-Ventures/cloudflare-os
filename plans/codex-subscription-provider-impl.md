# ChatGPT Subscription Provider — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user connect their own ChatGPT Plus/Pro account and use its models in
Cloudflare OS, billed to their subscription rather than per token.

**Architecture:** A new `openai-codex` provider that always takes the direct (non-gateway)
path. Login is OpenAI's device-code OAuth, reimplemented with `fetch` so it runs in workerd.
Rotating credentials live on the `UserDurableObject`, which mints a fresh access token into
`AiModelConfig.apiToken` inside `getChatContext()` — so nothing downstream of that call
changes. The model catalog is fetched live from `/codex/models` rather than hardcoded.

**Tech Stack:** TypeScript, Cloudflare Workers + Durable Objects, `@earendil-works/pi-ai`
0.83.0 (`api/openai-codex-responses`), capnweb RPC, React frontend, Vitest with
`@cloudflare/vitest-pool-workers`.

**Spec:** `plans/codex-subscription-provider.md` — read it first. It records what was verified
against a live account and what was not.

## Global Constraints

- Provider id is exactly `"openai-codex"` everywhere (storage, RPC, UI).
- OAuth client id: `app_EMoamEEZ73f0CkXaXp7hrann`. Auth host: `https://auth.openai.com`.
  Inference host: `https://chatgpt.com/backend-api`.
- `client_version` for `/codex/models` is `0.147.0`, as a named constant.
- **Never** send `max_output_tokens` to the codex endpoint — it 400s.
- Do **not** import `@earendil-works/pi-ai/auth/*` or any `providers/openai-codex` module;
  `nodejs_compat` is on and those paths pull `node:http`. Import only
  `@earendil-works/pi-ai/api/openai-codex-responses`.
- Every constant copied from pi carries a comment pinning it to
  `pi-ai 0.83.0 dist/auth/oauth/openai-codex.js`.
- A refresh rotates the refresh token and invalidates the old one. Network call and persist
  must happen in the same DO critical section.
- Credentials never cross the RPC boundary to the client.
- Test command, from `packages/workshop-backend`:
  `pnpm exec vitest run __tests__/<file>` (if the pool complains about missing artifacts, run
  `node build-browser-runtime.mjs` once first).

---

### Task 1: Add the provider to the shared type surface

Adding to `AiModelProvider` breaks three exhaustive `Record<AiModelProvider, …>` tables and
one exhaustive `switch`. This task's deliverable is "the repo typechecks again", which is why
the UI-label changes belong here rather than in the frontend task.

**Files:**
- Modify: `packages/workshop-shared/src/api.ts:947` (union), `:985` (`SUGGESTED_MODELS`)
- Modify: `packages/workshop-frontend/src/AddModelModal.tsx:19` (`PROVIDER_LABELS`), `:28`
  (`API_TOKEN_PLACEHOLDERS`)
- Modify: `packages/workshop-backend/src/ai-models.ts:121` (`catalogModel` switch)

**Interfaces:**
- Consumes: nothing.
- Produces: the literal type `"openai-codex"` as a member of `AiModelProvider`.

- [ ] **Step 1: Extend the union**

In `packages/workshop-shared/src/api.ts`:

```ts
// Supported AI providers.
export type AiModelProvider =
    "openai" | "anthropic" | "google" | "cloudflare" | "ollama" | "openai-codex";
```

- [ ] **Step 2: Run the typecheck to see the exhaustiveness failures**

Run: `pnpm run types:check`
Expected: FAIL — missing `openai-codex` in `SUGGESTED_MODELS`, `PROVIDER_LABELS`,
`API_TOKEN_PLACEHOLDERS`, and a `satisfies never` error in `catalogModel`.

- [ ] **Step 3: Add the empty catalog entry**

In `SUGGESTED_MODELS` (`api.ts:985`), after the `ollama` entry. The empty object is
deliberate — codex models come from the live catalog, not from here. Mirror the `ollama`
precedent:

```ts
  "ollama": {
  },
  // Populated at runtime from the user's own /codex/models response, not hardcoded: the
  // subscription catalog changes without notice and is per-account. See
  // plans/codex-subscription-provider.md.
  "openai-codex": {
  },
};
```

- [ ] **Step 4: Add the UI labels**

In `AddModelModal.tsx`, add to both records:

```ts
const PROVIDER_LABELS: Record<AiModelProvider, string> = {
  // ...existing entries...
  'openai-codex': 'ChatGPT subscription',
}

const API_TOKEN_PLACEHOLDERS: Record<AiModelProvider, string> = {
  // ...existing entries...
  // Never shown: this provider authenticates by sign-in, not by pasted token.
  'openai-codex': '',
}
```

- [ ] **Step 5: Add the catalogModel case**

In `ai-models.ts`, in the `catalogModel` switch. We do not consult pi's generated catalog for
this provider — the live per-user catalog supersedes it:

```ts
    // No build-time catalog: window/metadata come from the user's stored /codex/models
    // response, threaded in via AiModelConfig (see Task 5).
    case "openai-codex": return undefined;
```

- [ ] **Step 6: Verify the typecheck passes**

Run: `pnpm run types:check`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add packages/workshop-shared/src/api.ts packages/workshop-frontend/src/AddModelModal.tsx \
        packages/workshop-backend/src/ai-models.ts
git commit -m "feat(codex): add openai-codex to the provider union"
```

---

### Task 2: Device-code OAuth module

**Files:**
- Create: `packages/workshop-backend/src/codex-oauth.ts`
- Test: `packages/workshop-backend/__tests__/codex-oauth.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export type CodexCredential = {
    access: string; refresh: string; expires: number; accountId: string; plan?: string;
  };
  export type CodexDeviceAuth = {
    deviceAuthId: string; userCode: string; intervalSeconds: number; expiresAt: number;
  };
  export type CodexPollResult =
    | { status: "pending" } | { status: "slow_down" }
    | { status: "complete"; credential: CodexCredential };

  export const CODEX_DEVICE_VERIFICATION_URI: string;
  export function startCodexDeviceAuth(fetcher?: typeof fetch): Promise<CodexDeviceAuth>;
  export function pollCodexDeviceAuth(
      device: CodexDeviceAuth, fetcher?: typeof fetch): Promise<CodexPollResult>;
  export function refreshCodexCredential(
      refreshToken: string, fetcher?: typeof fetch): Promise<CodexCredential>;
  ```
  Every function takes an optional `fetcher` so tests inject a stub. Callers in production
  omit it.

- [ ] **Step 1: Write the failing tests**

Create `packages/workshop-backend/__tests__/codex-oauth.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  startCodexDeviceAuth, pollCodexDeviceAuth, refreshCodexCredential,
} from "../src/codex-oauth.js";

// An access token whose payload carries the account id claim, base64url, unsigned (the code
// only decodes; it never verifies — OpenAI is the only issuer and TLS is the trust boundary).
function fakeJwt(accountId: string, plan = "pro"): string {
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan },
  })).toString("base64url");
  return `header.${payload}.signature`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("startCodexDeviceAuth", () => {
  it("returns the device code and coerces a string interval to a number", async () => {
    const fetcher = async () => jsonResponse({
      device_auth_id: "dev-1", user_code: "ABCD-1234", interval: "5",
      expires_at: "2026-08-13T06:10:58.053445+00:00",
    });
    const device = await startCodexDeviceAuth(fetcher as typeof fetch);
    expect(device.deviceAuthId).toBe("dev-1");
    expect(device.userCode).toBe("ABCD-1234");
    expect(device.intervalSeconds).toBe(5);
  });

  it("throws a clear error when device login is disabled server-side", async () => {
    const fetcher = async () => new Response("", { status: 404 });
    await expect(startCodexDeviceAuth(fetcher as typeof fetch))
        .rejects.toThrow(/device code login is not enabled/i);
  });
});

describe("pollCodexDeviceAuth", () => {
  const device = { deviceAuthId: "dev-1", userCode: "ABCD-1234", intervalSeconds: 5, expiresAt: 0 };

  it("reports pending on 403", async () => {
    const fetcher = async () => new Response("", { status: 403 });
    expect(await pollCodexDeviceAuth(device, fetcher as typeof fetch))
        .toEqual({ status: "pending" });
  });

  it("reports pending on an authorization_pending error code", async () => {
    const fetcher = async () =>
        jsonResponse({ error: { code: "deviceauth_authorization_pending" } }, 400);
    expect(await pollCodexDeviceAuth(device, fetcher as typeof fetch))
        .toEqual({ status: "pending" });
  });

  it("reports slow_down so the caller can back off", async () => {
    const fetcher = async () => jsonResponse({ error: { code: "slow_down" } }, 400);
    expect(await pollCodexDeviceAuth(device, fetcher as typeof fetch))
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
    const result = await pollCodexDeviceAuth(device, fetcher as unknown as typeof fetch);
    expect(result.status).toBe("complete");
    if (result.status !== "complete") return;
    expect(result.credential.accountId).toBe("acct-9");
    expect(result.credential.plan).toBe("pro");
    expect(result.credential.refresh).toBe("refresh-1");
    expect(result.credential.expires).toBeGreaterThan(Date.now());
    expect(calls.some(c => c.endsWith("/oauth/token"))).toBe(true);
  });
});

describe("refreshCodexCredential", () => {
  it("returns the rotated refresh token, not the one passed in", async () => {
    const fetcher = async () => jsonResponse({
      access_token: fakeJwt("acct-9"), refresh_token: "refresh-2", expires_in: 864000,
    });
    const cred = await refreshCodexCredential("refresh-1", fetcher as typeof fetch);
    expect(cred.refresh).toBe("refresh-2");
    expect(cred.accountId).toBe("acct-9");
  });

  it("throws on invalid_grant so the caller can clear the credential", async () => {
    const fetcher = async () => jsonResponse({ error: "invalid_grant" }, 400);
    await expect(refreshCodexCredential("stale", fetcher as typeof fetch))
        .rejects.toThrow(/invalid_grant/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-oauth.test.ts`
Expected: FAIL — cannot resolve `../src/codex-oauth.js`.

- [ ] **Step 3: Implement the module**

Create `packages/workshop-backend/src/codex-oauth.ts`:

```ts
/**
 * ChatGPT Plus/Pro (Codex) device-code OAuth, implemented with `fetch` only so it runs in
 * workerd.
 *
 * Constants and protocol steps are transcribed from pi-ai 0.83.0
 * `dist/auth/oauth/openai-codex.js`. We deliberately do not import that module: it is guarded
 * for Node and pulls `node:http`/`node:crypto` for the localhost-callback login variant, which
 * we do not use. Keep this file in step with pi when bumping the dependency.
 *
 * The device variant needs no redirect URI of our own -- the browser variant is pinned to
 * http://localhost:1455/auth/callback, a redirect registered against OpenAI's own client id.
 */

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_BASE_URL = "https://auth.openai.com";
const TOKEN_URL = `${AUTH_BASE_URL}/oauth/token`;
const DEVICE_USER_CODE_URL = `${AUTH_BASE_URL}/api/accounts/deviceauth/usercode`;
const DEVICE_TOKEN_URL = `${AUTH_BASE_URL}/api/accounts/deviceauth/token`;
const DEVICE_REDIRECT_URI = `${AUTH_BASE_URL}/deviceauth/callback`;
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

/** Where we tell the user to go to enter their code. */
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
 * itself; pi's stream implementation re-derives it the same way, so we only ever have to pass
 * the access token downstream.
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
    // The device flow's PKCE verifier is generated server-side and handed to us.
    return {
      status: "complete",
      credential: await exchangeAuthorizationCode(
          json.authorization_code, json.code_verifier, fetcher),
    };
  }

  // 403/404 both mean "not approved yet" on this endpoint.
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
 * Exchange a refresh token. Every refresh ROTATES the refresh token and invalidates the old
 * one, so the returned credential must be persisted before the caller does anything else.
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
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-oauth.test.ts`
Expected: PASS (8 tests)

- [ ] **Step 5: Commit**

```bash
git add packages/workshop-backend/src/codex-oauth.ts \
        packages/workshop-backend/__tests__/codex-oauth.test.ts
git commit -m "feat(codex): device-code OAuth module"
```

---

### Task 3: Model catalog fetch

**Files:**
- Create: `packages/workshop-backend/src/codex-catalog.ts`
- Test: `packages/workshop-backend/__tests__/codex-catalog.test.ts`

**Interfaces:**
- Consumes: `CodexCredential` from Task 2.
- Produces:
  ```ts
  export type CodexModelInfo = {
    slug: string; displayName: string; contextWindow: number;
    inputModalities: string[]; reasoningLevel?: string;
  };
  export const CODEX_CLIENT_VERSION: string;   // "0.147.0"
  export function fetchCodexModels(
      credential: CodexCredential, fetcher?: typeof fetch): Promise<CodexModelInfo[]>;
  ```
  `contextWindow` is already reduced by `effective_context_window_percent`; callers use it
  directly as the compaction budget.

- [ ] **Step 1: Write the failing tests**

Create `packages/workshop-backend/__tests__/codex-catalog.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { fetchCodexModels, CODEX_CLIENT_VERSION } from "../src/codex-catalog.js";

const CREDENTIAL = {
  access: "token", refresh: "r", expires: Date.now() + 1000, accountId: "acct-9",
};

function catalogResponse(models: unknown[]): Response {
  return new Response(JSON.stringify({ models }), { status: 200 });
}

describe("fetchCodexModels", () => {
  it("applies effective_context_window_percent to the window", async () => {
    const fetcher = async () => catalogResponse([{
      slug: "gpt-5.6-sol", display_name: "GPT-5.6-Sol", context_window: 272000,
      effective_context_window_percent: 95, input_modalities: ["text", "image"],
      visibility: "list", default_reasoning_level: "low",
    }]);
    const models = await fetchCodexModels(CREDENTIAL, fetcher as typeof fetch);
    expect(models).toHaveLength(1);
    // floor(272000 * 0.95)
    expect(models[0].contextWindow).toBe(258400);
    expect(models[0].displayName).toBe("GPT-5.6-Sol");
    expect(models[0].reasoningLevel).toBe("low");
  });

  it("omits hidden models", async () => {
    const fetcher = async () => catalogResponse([
      { slug: "visible", display_name: "V", context_window: 1000,
        effective_context_window_percent: 100, input_modalities: ["text"], visibility: "list" },
      { slug: "hidden", display_name: "H", context_window: 1000,
        effective_context_window_percent: 100, input_modalities: ["text"], visibility: "hide" },
    ]);
    const models = await fetchCodexModels(CREDENTIAL, fetcher as typeof fetch);
    expect(models.map(m => m.slug)).toEqual(["visible"]);
  });

  it("defaults the percent to 100 when absent", async () => {
    const fetcher = async () => catalogResponse([{
      slug: "m", display_name: "M", context_window: 200000,
      input_modalities: ["text"], visibility: "list",
    }]);
    const models = await fetchCodexModels(CREDENTIAL, fetcher as typeof fetch);
    expect(models[0].contextWindow).toBe(200000);
  });

  it("sends client_version and the account header", async () => {
    let seenUrl = "";
    let seenAccount: string | null = null;
    const fetcher = async (url: string | URL, init?: RequestInit) => {
      seenUrl = url.toString();
      seenAccount = new Headers(init?.headers).get("chatgpt-account-id");
      return catalogResponse([]);
    };
    await fetchCodexModels(CREDENTIAL, fetcher as unknown as typeof fetch);
    expect(seenUrl).toContain(`client_version=${CODEX_CLIENT_VERSION}`);
    expect(seenAccount).toBe("acct-9");
  });

  it("throws when the catalog request fails", async () => {
    const fetcher = async () => new Response("nope", { status: 400 });
    await expect(fetchCodexModels(CREDENTIAL, fetcher as typeof fetch))
        .rejects.toThrow(/catalog/i);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-catalog.test.ts`
Expected: FAIL — cannot resolve `../src/codex-catalog.js`.

- [ ] **Step 3: Implement the module**

Create `packages/workshop-backend/src/codex-catalog.ts`:

```ts
/**
 * The ChatGPT subscription's own model catalog. This endpoint is authoritative for context
 * windows: pi's build-time catalog and SUGGESTED_MODELS have both disagreed with it, and the
 * per-account model list changes without notice. See plans/codex-subscription-provider.md.
 */
import type { CodexCredential } from "./codex-oauth.js";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api";

/**
 * Required by /codex/models -- it 400s without it -- and each model declares its own
 * `minimal_client_version` (0.144.0 for the 5.6 family). A stale value silently hides newer
 * models, so bump this deliberately when models go missing.
 */
export const CODEX_CLIENT_VERSION = "0.147.0";

export type CodexModelInfo = {
  slug: string;
  displayName: string;
  /** Already reduced by effective_context_window_percent; use directly as the prompt budget. */
  contextWindow: number;
  inputModalities: string[];
  reasoningLevel?: string;
};

export async function fetchCodexModels(
    credential: CodexCredential, fetcher: typeof fetch = fetch): Promise<CodexModelInfo[]> {
  const url = `${CODEX_BASE_URL}/codex/models?client_version=${CODEX_CLIENT_VERSION}`;
  const response = await fetcher(url, {
    headers: {
      Authorization: `Bearer ${credential.access}`,
      "chatgpt-account-id": credential.accountId,
      // Verified-working values; whether the endpoint checks them is unconfirmed, so keep them.
      originator: "codex_cli_rs",
      "User-Agent": `codex_cli_rs/${CODEX_CLIENT_VERSION}`,
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
        `OpenAI Codex model catalog request failed (${response.status})` +
        (body ? `: ${body.slice(0, 200)}` : ""));
  }
  const json = await response.json() as any;
  const models: CodexModelInfo[] = [];
  for (const entry of json?.models ?? []) {
    if (entry?.visibility !== "list") continue;
    const window = Number(entry.context_window);
    if (!Number.isFinite(window) || window <= 0) continue;
    const percent = Number(entry.effective_context_window_percent);
    const effective = Number.isFinite(percent) && percent > 0 && percent <= 100 ? percent : 100;
    models.push({
      slug: String(entry.slug),
      displayName: String(entry.display_name ?? entry.slug),
      contextWindow: Math.floor(window * effective / 100),
      inputModalities: Array.isArray(entry.input_modalities)
          ? entry.input_modalities.map(String) : ["text"],
      reasoningLevel: typeof entry.default_reasoning_level === "string"
          ? entry.default_reasoning_level : undefined,
    });
  }
  return models;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-catalog.test.ts`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add packages/workshop-backend/src/codex-catalog.ts \
        packages/workshop-backend/__tests__/codex-catalog.test.ts
git commit -m "feat(codex): live model catalog fetch"
```

---

### Task 4: Route codex models through the direct path

**Files:**
- Modify: `packages/workshop-shared/src/api.ts` (`AiModelConfig`)
- Modify: `packages/workshop-backend/src/ai-models.ts` — `API_STREAMS` (:105),
  `modelTokenWindow` (:134), `getModel` (:342), `getModelDirect` (:481)
- Test: `packages/workshop-backend/__tests__/ai-models.test.ts` (append)

**Interfaces:**
- Consumes: `"openai-codex"` from Task 1.
- Produces: `AiModelConfig.contextWindow?: number` and `AiModelConfig.maxTokens?: number`,
  which Task 5 populates.

- [ ] **Step 1: Write the failing tests**

Append to `packages/workshop-backend/__tests__/ai-models.test.ts`:

```ts
describe("openai-codex provider", () => {
  const CODEX_CONFIG: AiModelConfig = {
    provider: "openai-codex",
    model: "gpt-5.6-sol",
    apiToken: "codex-access-token",
    contextWindow: 258400,
  };

  it("uses the codex responses API and backend base URL", () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), CODEX_CONFIG, INITIATOR);
    expect(handle.model.api).toBe("openai-codex-responses");
    expect(handle.model.baseUrl).toBe("https://chatgpt.com/backend-api");
    expect(handle.model.id).toBe("gpt-5.6-sol");
  });

  it("stays on the direct path even when a platform gateway is configured", () => {
    const handle = getModel(env(), CODEX_CONFIG, INITIATOR);
    expect(handle.model.baseUrl).toBe("https://chatgpt.com/backend-api");
    expect(handle.aiGatewayLogRoute).toBeUndefined();
  });

  it("stays on the direct path even when the user has connected Cloudflare billing", () => {
    const handle = getModel(env(), CODEX_CONFIG, INITIATOR, {
      userGateway: { accountId: "user-account", apiKey: "user-token" },
    });
    expect(handle.model.baseUrl).toBe("https://chatgpt.com/backend-api");
    expect(handle.aiGatewayLogRoute).toBeUndefined();
  });

  it("prefers the config's context window over the catalog default", () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), CODEX_CONFIG, INITIATOR);
    expect(handle.model.contextWindow).toBe(258400);
  });

  it("reports zero cost -- a subscription has no per-token price", () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), CODEX_CONFIG, INITIATOR);
    expect(handle.model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/ai-models.test.ts -t "openai-codex"`
Expected: FAIL — unknown provider / missing `contextWindow` on `AiModelConfig`.

- [ ] **Step 3: Add the config overrides**

In `packages/workshop-shared/src/api.ts`, inside `AiModelConfig`, after `apiUrl`:

```ts
  // Token limits resolved at config-assembly time rather than from a static catalog. Set for
  // providers whose limits are per-account and fetched live (openai-codex); when absent,
  // modelTokenWindow falls back to SUGGESTED_MODELS and pi's catalog as before.
  contextWindow?: number;
  maxTokens?: number;
```

- [ ] **Step 4: Register the stream implementation**

In `ai-models.ts`, add the import beside the other per-module API imports (never
`providers/all`):

```ts
import { stream as openaiCodexResponsesStream }
    from "@earendil-works/pi-ai/api/openai-codex-responses";
```

and the entry in `API_STREAMS`:

```ts
  "openai-codex-responses":
      openaiCodexResponsesStream as StreamFunction<Api, SimpleStreamOptions>,
```

- [ ] **Step 5: Let the config override the token window**

Replace the body of `modelTokenWindow` (`ai-models.ts:134`):

```ts
function modelTokenWindow(config: AiModelConfig, catalog: Model<Api> | undefined)
    : { contextWindow: number, maxTokens: number } {
  const suggested = SUGGESTED_MODELS[config.provider]?.[config.model];
  return {
    // config.contextWindow wins: it is resolved per-account at config-assembly time (see
    // UserDurableObject.getChatContext) and is more current than any static table.
    contextWindow:
        config.contextWindow ?? suggested?.contextWindow ?? catalog?.contextWindow ?? 128_000,
    maxTokens: config.maxTokens ?? suggested?.outputLimit ??
        (config.provider === "cloudflare" ? WORKERS_AI_OUTPUT_LIMIT : undefined) ??
        catalog?.maxTokens ?? 4096,
  };
}
```

- [ ] **Step 6: Add the direct-only guard**

At the very top of `getModel` (`ai-models.ts:342`), **above** the `options.userGateway` check:

```ts
  // Subscription auth is bound to chatgpt.com/backend-api and has no per-token price, so it
  // can be neither gateway-routed nor billed through a Cloudflare account. Both gateway paths
  // would fall through gatewayNativeModel's switch and throw at inference time.
  if (config.provider === "openai-codex") {
    return getModelDirect(config, options.sessionAffinity);
  }
```

- [ ] **Step 7: Add the getModelDirect case**

In the `getModelDirect` switch, before `default`:

```ts
    case "openai-codex":
      // pi extracts chatgpt-account-id from the access token's own JWT, so the token is the
      // only credential we pass. `apiToken` holds a short-lived access token, not an API key.
      return makeHandle({
        model: {
          id: config.model,
          name: config.model,
          api: "openai-codex-responses",
          provider: "openai-codex",
          baseUrl: config.apiUrl ?? "https://chatgpt.com/backend-api",
          reasoning: true,
          input: ["text", "image"],
          cost: ZERO_COST,
          ...window,
        },
        apiKey: config.apiToken,
        sessionAffinity,
      });
```

- [ ] **Step 8: Run the tests to verify they pass**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/ai-models.test.ts`
Expected: PASS — the five new tests plus all pre-existing ones.

- [ ] **Step 9: Commit**

```bash
git add packages/workshop-shared/src/api.ts packages/workshop-backend/src/ai-models.ts \
        packages/workshop-backend/__tests__/ai-models.test.ts
git commit -m "feat(codex): direct-path routing for openai-codex models"
```

---

### Task 5: Store credentials on the user DO and mint tokens into the config

**Files:**
- Modify: `packages/workshop-backend/src/user.ts` — storage schema (:148-200),
  `getChatContext` (:673)
- Test: `packages/workshop-backend/__tests__/codex-credential.test.ts` (create)

**Interfaces:**
- Consumes: `CodexCredential`, `refreshCodexCredential` (Task 2); `CodexModelInfo` (Task 3);
  `AiModelConfig.contextWindow` (Task 4).
- Produces, on `UserDurableObject`:
  ```ts
  saveCodexCredential(credential: CodexCredential, models: CodexModelInfo[]): Promise<void>;
  getCodexStatus(): Promise<{ connected: boolean; plan?: string; expired?: boolean }>;
  disconnectCodex(): Promise<void>;
  ```
  plus a private `#resolveCodexToken()` used by `getChatContext`.

- [ ] **Step 1: Write the failing tests**

Create `packages/workshop-backend/__tests__/codex-credential.test.ts`. Test the refresh
decision as a pure function so it needs no DO harness — this is the logic that can strand a
user, and it deserves direct coverage:

```ts
import { describe, expect, it } from "vitest";
import { codexNeedsRefresh, CODEX_REFRESH_MARGIN_MS } from "../src/user.js";

describe("codexNeedsRefresh", () => {
  const now = 1_000_000_000_000;

  it("is false for a token well inside its lifetime", () => {
    expect(codexNeedsRefresh({ expires: now + 10 * 24 * 3600 * 1000 } as any, now)).toBe(false);
  });

  it("is true once inside the safety margin", () => {
    expect(codexNeedsRefresh({ expires: now + CODEX_REFRESH_MARGIN_MS - 1 } as any, now))
        .toBe(true);
  });

  it("is true for an already-expired token", () => {
    expect(codexNeedsRefresh({ expires: now - 1 } as any, now)).toBe(true);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-credential.test.ts`
Expected: FAIL — `codexNeedsRefresh` is not exported from `user.ts`.

- [ ] **Step 3: Add the storage singleton**

In `makeUserStorage` (`user.ts:148`), inside `singletons`:

```ts
      // ChatGPT Plus/Pro OAuth credential and the model catalog fetched at connect time.
      // Secret: never leaves the backend. Null until the user connects.
      codex: <CodexConnection | null>null,
```

and near the other record types at the top of the file:

```ts
export type CodexConnection = {
  credential: CodexCredential;
  models: CodexModelInfo[];
  /** Epoch millis of the last successful catalog fetch. */
  modelsFetchedAt: number;
};
```

- [ ] **Step 4: Add the refresh predicate and constants**

In `user.ts`, at module scope:

```ts
/**
 * Refresh this far ahead of expiry. Observed access-token lifetime is 10 days, so this is
 * generous; the point is that a turn never starts with a token about to expire mid-flight.
 */
export const CODEX_REFRESH_MARGIN_MS = 60 * 60 * 1000;

export function codexNeedsRefresh(credential: CodexCredential, now = Date.now()): boolean {
  return credential.expires - now < CODEX_REFRESH_MARGIN_MS;
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-credential.test.ts`
Expected: PASS (3 tests)

- [ ] **Step 6: Add the credential methods**

On `UserDurableObject`:

```ts
  async saveCodexCredential(credential: CodexCredential, models: CodexModelInfo[])
      : Promise<void> {
    this.storage.codex.put({ credential, models, modelsFetchedAt: Date.now() });
  }

  async getCodexStatus(): Promise<{ connected: boolean; plan?: string; expired?: boolean }> {
    const connection = this.storage.codex.get();
    if (!connection) return { connected: false };
    return {
      connected: true,
      plan: connection.credential.plan,
      expired: connection.credential.expires <= Date.now(),
    };
  }

  async disconnectCodex(): Promise<void> {
    this.storage.codex.put(null);
    // Drop the user's codex model entries too, so the picker doesn't offer dead models.
    for (const model of this.storage.aiModels.list()) {
      if (model.config.provider === "openai-codex") {
        this.storage.aiModels.delete(model.profile.id);
      }
    }
  }

  /**
   * Return a usable access token, refreshing first if it is near expiry.
   *
   * A refresh rotates the refresh token and invalidates the previous one, so the write must
   * land before we hand the token out. A DO runs single-threaded, so this method is already
   * the critical section the rotation requires -- do not make it concurrent.
   */
  async #resolveCodexToken(): Promise<CodexCredential> {
    const connection = this.storage.codex.get();
    if (!connection) throw new Error("ChatGPT account is not connected.");
    if (!codexNeedsRefresh(connection.credential)) return connection.credential;

    let refreshed: CodexCredential;
    try {
      refreshed = await refreshCodexCredential(connection.credential.refresh);
    } catch (error) {
      // invalid_grant means the refresh token is spent and unrecoverable. Clear it so the UI
      // prompts a reconnect instead of failing every turn.
      if (String(error).includes("invalid_grant")) {
        this.storage.codex.put(null);
        throw new Error("ChatGPT sign-in expired. Reconnect your ChatGPT account.");
      }
      throw error;
    }
    this.storage.codex.put({ ...connection, credential: refreshed });
    return refreshed;
  }
```

- [ ] **Step 7: Mint the token into the resolved config**

In `getChatContext` (`user.ts:673`), after the model is resolved and before returning. Do the
same for `result.quickModel` if it is a codex model:

```ts
    // Codex configs are stored without a usable secret; the live access token is minted here,
    // at config-assembly time, because this is the last point that runs on the user's own DO.
    // Everything downstream (getModel, getModelDirect, pi) sees an ordinary apiToken.
    if (result.aiModel?.config.provider === "openai-codex") {
      result.aiModel = {
        ...result.aiModel,
        config: await this.#applyCodexCredential(result.aiModel.config),
      };
    }
    if (result.quickModel?.provider === "openai-codex") {
      result.quickModel = await this.#applyCodexCredential(result.quickModel);
    }
```

with the helper:

```ts
  async #applyCodexCredential(config: AiModelConfig): Promise<AiModelConfig> {
    const credential = await this.#resolveCodexToken();
    const stored = this.storage.codex.get()?.models
        ?.find(m => m.slug === config.model);
    return {
      ...config,
      apiToken: credential.access,
      contextWindow: stored?.contextWindow ?? config.contextWindow,
    };
  }
```

- [ ] **Step 8: Verify the whole backend suite still passes**

Run: `cd packages/workshop-backend && pnpm exec vitest run`
Expected: PASS

- [ ] **Step 9: Commit**

```bash
git add packages/workshop-backend/src/user.ts \
        packages/workshop-backend/__tests__/codex-credential.test.ts
git commit -m "feat(codex): store credentials on the user DO and mint tokens per turn"
```

---

### Task 6: Login orchestration

A 15-minute poll cannot live in one Worker request, so login gets a short-lived DO. Modelled on
the `PendingLogin` DO described in `docs/oauth-signin.md` — read that first and copy its
lifetime and capability conventions rather than inventing new ones.

**Files:**
- Create: `packages/workshop-backend/src/codex-login.ts` (`PendingCodexLogin` DO)
- Modify: `packages/workshop-backend/src/server.ts` (`AuthenticatedApi` implementation)
- Modify: `packages/workshop-shared/src/api.ts` (`AuthenticatedApi` interface)
- Modify: `packages/workshop-backend/wrangler.jsonc` (durable object binding + migration)
- Test: `packages/workshop-backend/__tests__/codex-login.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3, 5.
- Produces, on `AuthenticatedApi`:
  ```ts
  startCodexLogin(): Promise<CodexLoginStart>;
  getCodexStatus(): Promise<CodexStatus>;
  disconnectCodex(): Promise<void>;
  ```
  ```ts
  export type CodexLoginStart = {
    userCode: string; verificationUri: string; expiresAt: number;
    attempt: RpcStub<CodexLoginAttempt>;
  };
  export interface CodexLoginAttempt extends RpcTarget {
    // Resolves when the user approves, the code expires, or an error occurs.
    poll(): Promise<
        { state: "pending" } | { state: "complete" } | { state: "failed"; message: string }>;
  }
  export type CodexStatus = { connected: boolean; plan?: string; expired?: boolean };
  ```
  No login id is exposed to the client; the stub is the capability, matching the
  `PendingLogin` precedent.

- [ ] **Step 1: Write the failing test**

Create `packages/workshop-backend/__tests__/codex-login.test.ts`. Assert the polling state
machine — the piece with real logic — against a fake device-auth backend:

```ts
import { describe, expect, it } from "vitest";
import { runCodexLoginPoll } from "../src/codex-login.js";

const DEVICE = {
  deviceAuthId: "dev-1", userCode: "ABCD-1234", intervalSeconds: 1,
  expiresAt: Date.now() + 60_000,
};

describe("runCodexLoginPoll", () => {
  it("keeps polling while pending and completes on approval", async () => {
    const results = [
      { status: "pending" as const },
      { status: "pending" as const },
      { status: "complete" as const, credential: {
        access: "a", refresh: "r", expires: Date.now() + 1000, accountId: "acct" } },
    ];
    let calls = 0;
    const outcome = await runCodexLoginPoll(DEVICE, {
      poll: async () => results[calls++],
      sleep: async () => {},
      now: () => Date.now(),
    });
    expect(outcome.state).toBe("complete");
    expect(calls).toBe(3);
  });

  it("backs off on slow_down and still completes", async () => {
    const waits: number[] = [];
    let calls = 0;
    const outcome = await runCodexLoginPoll(DEVICE, {
      poll: async () => calls++ === 0
          ? { status: "slow_down" as const }
          : { status: "complete" as const, credential: {
              access: "a", refresh: "r", expires: 1, accountId: "acct" } },
      sleep: async (ms: number) => { waits.push(ms); },
      now: () => Date.now(),
    });
    expect(outcome.state).toBe("complete");
    expect(waits[1]).toBeGreaterThan(waits[0]);
  });

  it("fails once the device code expires", async () => {
    let clock = Date.now();
    const outcome = await runCodexLoginPoll(
      { ...DEVICE, expiresAt: clock + 5 },
      {
        poll: async () => ({ status: "pending" as const }),
        sleep: async () => { clock += 10; },
        now: () => clock,
      });
    expect(outcome.state).toBe("failed");
    expect(outcome.state === "failed" && outcome.message).toMatch(/expired/i);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-login.test.ts`
Expected: FAIL — cannot resolve `../src/codex-login.js`.

- [ ] **Step 3: Implement the poll loop**

Create `packages/workshop-backend/src/codex-login.ts` with the loop extracted from any DO
concern, so it stays testable:

```ts
import type { CodexCredential, CodexDeviceAuth, CodexPollResult } from "./codex-oauth.js";

export type CodexLoginOutcome =
  | { state: "complete"; credential: CodexCredential }
  | { state: "failed"; message: string };

export type CodexPollDeps = {
  poll: () => Promise<CodexPollResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

/**
 * Drive the device-code poll to a terminal state. Extracted from the DO so the state machine
 * -- pending, slow_down backoff, expiry -- is testable without Durable Object plumbing.
 */
export async function runCodexLoginPoll(
    device: CodexDeviceAuth, deps: CodexPollDeps): Promise<CodexLoginOutcome> {
  let waitMs = Math.max(device.intervalSeconds, 1) * 1000;
  while (deps.now() < device.expiresAt) {
    let result: CodexPollResult;
    try {
      result = await deps.poll();
    } catch (error) {
      return { state: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    if (result.status === "complete") return { state: "complete", credential: result.credential };
    if (result.status === "slow_down") waitMs += 2000;
    await deps.sleep(waitMs);
  }
  return { state: "failed", message: "The sign-in code expired. Try connecting again." };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd packages/workshop-backend && pnpm exec vitest run __tests__/codex-login.test.ts`
Expected: PASS (3 tests)

- [ ] **Step 5: Add the PendingCodexLogin DO**

In the same file, a DO that owns one login attempt. It starts the device auth, runs the poll on
its own, and on success writes through to the user DO and fetches the catalog:

```ts
export class PendingCodexLogin extends DurableObject<Cloudflare.Env> {
  #outcome: CodexLoginOutcome | null = null;
  #started = false;

  /** Begin an attempt. Returns what the UI must display. */
  async begin(userId: string): Promise<CodexDeviceAuth> {
    if (this.#started) throw new Error("This sign-in attempt has already started.");
    this.#started = true;
    const device = await startCodexDeviceAuth();
    // Run the poll in the background; `poll()` reports progress to the client meanwhile.
    this.ctx.waitUntil(this.#run(device, userId));
    return device;
  }

  async #run(device: CodexDeviceAuth, userId: string): Promise<void> {
    const outcome = await runCodexLoginPoll(device, {
      poll: () => pollCodexDeviceAuth(device),
      sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
      now: () => Date.now(),
    });
    if (outcome.state === "complete") {
      try {
        const models = await fetchCodexModels(outcome.credential);
        const user = this.env.USER.get(this.env.USER.idFromName(userId));
        await user.saveCodexCredential(outcome.credential, models);
      } catch (error) {
        this.#outcome = {
          state: "failed",
          message: `Signed in, but could not load your models: ${error}`,
        };
        return;
      }
    }
    this.#outcome = outcome;
  }

  async poll(): Promise<{ state: "pending" } | { state: "complete" }
                       | { state: "failed"; message: string }> {
    if (!this.#outcome) return { state: "pending" };
    if (this.#outcome.state === "complete") return { state: "complete" };
    return { state: "failed", message: this.#outcome.message };
  }
}
```

Check the exact `USER` binding name and `idFromName` keying against the existing code in
`server.ts` before wiring this up — `docs/oauth-signin.md` notes accounts are addressed by
verified email.

- [ ] **Step 6: Register the DO binding**

In `packages/workshop-backend/wrangler.jsonc`, add `PendingCodexLogin` to `durable_objects.bindings`
and add a `new_classes` migration entry. Follow the shape of the existing entries exactly.

- [ ] **Step 7: Expose the RPC methods**

Add `startCodexLogin`, `getCodexStatus`, and `disconnectCodex` to the `AuthenticatedApi`
interface in `workshop-shared/src/api.ts` (with the types from the Interfaces block above) and
implement them in `server.ts` beside `addModel` (`server.ts:134`), delegating to the DO and the
user DO respectively.

- [ ] **Step 8: Verify typecheck and full suite**

Run: `pnpm run types:check && cd packages/workshop-backend && pnpm exec vitest run`
Expected: PASS

- [ ] **Step 9: Commit**

```bash
git add packages/workshop-backend/src/codex-login.ts packages/workshop-backend/src/server.ts \
        packages/workshop-backend/wrangler.jsonc packages/workshop-shared/src/api.ts \
        packages/workshop-backend/__tests__/codex-login.test.ts
git commit -m "feat(codex): device-code login orchestration"
```

---

### Task 7: Connect flow in the model picker

**Files:**
- Modify: `packages/workshop-frontend/src/AddModelModal.tsx`
- Modify: `packages/workshop-frontend/src/routes/providers.tsx`

**Interfaces:**
- Consumes: `startCodexLogin`, `getCodexStatus`, `disconnectCodex` (Task 6); the stored model
  list surfaced via `listModels()`.
- Produces: no new exports.

- [ ] **Step 1: Add the connect option**

`AddModelModal` currently builds its options from `SUGGESTED_MODELS` (`:65-85`). Because the
codex entry is intentionally empty, the provider yields only an "Other ChatGPT subscription…"
row today. Replace that with a dedicated branch: when the user picks the ChatGPT subscription
provider and no account is connected, render a **Connect ChatGPT** button in place of the API
token field.

- [ ] **Step 2: Render the device code**

On click, call `startCodexLogin()` and show the returned `userCode` in a large monospace
block plus a link to `verificationUri` (`https://auth.openai.com/codex/device`), opening in a
new tab. Show a countdown to `expiresAt`.

- [ ] **Step 3: Poll the attempt**

Poll `attempt.poll()` every 2 seconds while mounted. On `complete`, refresh the model list and
show the connected models for selection. On `failed`, show `message` with a Try Again button
that restarts from Step 2. Stop polling on unmount.

- [ ] **Step 4: Show connected state and disconnect**

When `getCodexStatus()` reports `connected`, show the plan (e.g. "ChatGPT Pro") and a
Disconnect action calling `disconnectCodex()`. When it reports `expired`, grey the codex models
in the picker and show a **Reconnect ChatGPT** prompt rather than hiding them — a model that
silently vanishes is indistinguishable from a bug (design decision 3).

- [ ] **Step 5: Refetch the catalog when the picker opens**

Per design decision 1, refetch on picker open and fall back to the stored list if the request
fails. Wire this to whatever the backend exposes for it — if Task 6 did not add a refresh
method, add `refreshCodexModels(): Promise<void>` to `AuthenticatedApi` here, implemented as
`fetchCodexModels` + `saveCodexCredential` on the user DO.

- [ ] **Step 6: Verify the build and lint**

Run: `pnpm run lint`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add packages/workshop-frontend/src/AddModelModal.tsx \
        packages/workshop-frontend/src/routes/providers.tsx
git commit -m "feat(codex): connect ChatGPT account from the model picker"
```

---

### Task 8: End-to-end verification on workerd

Nothing before this has run the flow under workerd. This task is the first proof it does.

**Files:** none — this is a manual checklist. Record results in the PR description.

- [ ] **Step 1: Start the stack**

Run: `pnpm run-local`, then open http://localhost:8787

- [ ] **Step 2: Connect an account**

Add a model → ChatGPT subscription → Connect. Approve the code at
`https://auth.openai.com/codex/device`. Expected: the modal advances to a model list within
~10 seconds of approval, showing `GPT-5.6-Sol` and siblings.

- [ ] **Step 3: Confirm the window came from the endpoint, not a default**

Expected: the stored context window is 258,400 (272,000 × 95%), not 128,000 and not 272,000.
Check via the model's compaction budget or a temporary log in `#applyCodexCredential`.

- [ ] **Step 4: Run a plain chat turn**

Expected: a normal streamed reply.

- [ ] **Step 5: Run a tool-calling turn**

Ask for something that requires a tool (e.g. "make a tic tac toe game"). This is the
`tool_mode: "code_mode_only"` risk from the spec — the 5.6 family advertises code-mode tool
presentation while pi sends conventional top-level tools. Expected: tools are called normally.
If quality is visibly poor, retry with `gpt-5.5` (`tool_mode: null`) and record the comparison;
that decides whether the default model should change.

- [ ] **Step 5b: Approve slowly**

Start a connect, then wait 2-3 minutes before entering the code. This is the path that departs
from the `PendingLogin` precedent it was modelled on: that DO's blocking wait lasts seconds,
this one holds the client RPC and the DO's in-memory outcome open for up to fifteen minutes. If
the connection drops after approval but before `wait()` resolves, the DO is evicted and the
approval is wasted. Expected: it still completes. If it does not, the recovery is "try again
with a new code" — acceptable for v1, but note it rather than redesigning toward alarms.

- [ ] **Step 6: Force a refresh**

Temporarily set `CODEX_REFRESH_MARGIN_MS` to a value larger than the token's remaining life so
the next turn refreshes. Expected: the turn succeeds, and a second turn also succeeds —
proving the rotated refresh token was persisted. Revert the constant afterwards.

- [ ] **Step 7: Simulate a dead credential**

Corrupt the stored refresh token, then start a turn. Expected: the models grey out with a
Reconnect prompt; no unhandled error, no repeated failing turns.

- [ ] **Step 8: Confirm nothing regressed for other providers**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 9: Commit the verification notes**

```bash
git add plans/codex-subscription-provider.md
git commit -m "docs(codex): record end-to-end verification results"
```

---

## Self-review notes

**Spec coverage.** Section A → Tasks 1 and 4. Section B → Task 2. Section C, including the
credential-resolution path → Task 5. Section D → Task 6. Section E → Tasks 3 and 7 step 5.
Section F → Task 7. Error handling → Tasks 2 (invalid_grant), 5 (refresh/disconnect), 8
(steps 6-7). Decisions 1-3 → Task 7 steps 4-5. Risks 2 and 4 → Task 8 steps 5-6.

**Deliberately not covered.** The SSE-error-after-200 parsing noted in the spec needs no task:
pi already surfaces those as `stopReason: "error"` and we add no health-check code that would
misread a 200. Task 8 step 7 is the behavioural check that this holds.

**Known soft spots.** Task 6 steps 5-7 and Task 7 describe intent rather than final code,
because the DO binding conventions, the capnweb stub pattern, and the modal's component
structure all need to be read before they can be written faithfully. Both tasks say what to
read first. Everything with real logic — OAuth, catalog parsing, routing, refresh timing, the
poll state machine — ships with concrete code and tests.
