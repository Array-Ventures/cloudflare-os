# ChatGPT subscription as a model provider (`openai-codex`)

*Design for letting a user connect their own ChatGPT Plus/Pro account and use it as a model
provider, with no per-token cost. Companion to `plans/pi-impl.md`, which established the pi
layer this builds on.*

## Goal

A user clicks "Connect ChatGPT" in the model picker, approves a code in their browser, and
their ChatGPT plan's models appear alongside their API-key models. Inference is billed to
their subscription, i.e. not billed at all.

## RESOLVED: the blocker was the `cf-worker` header, and a relay fixes it

**Root cause, measured.** workerd stamps every outbound subrequest with a `cf-worker` header
naming the originating Worker, and `chatgpt.com` blocks on it. Proof: the *same* Node process,
same TLS stack, same second, forwarding to the same URL —

| Forwarded request | Result |
|---|---|
| with `cf-worker` | **403**, HTML block page |
| without `cf-worker` | **401** `{"detail":"Unauthorized"}` — reaches the API |

One header. Nothing else changed.

**The TLS-fingerprint theory below was wrong**, and is kept only because the observations in it
are real and someone will otherwise re-derive them. workerd's handshake *is* distinctive (JA4
`t13d0910 00`, no ALPN, 9 ciphers, versus curl's `t13d4907 h2`), and the Codex CLI issues
genuinely are about rustls fingerprints — but neither is what was stopping us. The header
explanation was available the whole time and would have been found sooner by dumping what
workerd actually sends instead of reasoning by elimination.

**The fix**: `scripts/codex-relay.mjs`, a pass-through that drops `cf-worker` and forwards
everything else. Set `CODEX_BASE_URL` to point at it (see `src/env.d.ts`); `getModelDirect` and
`fetchCodexModels` both honor it, so inference and the catalog follow the same route. pi still
builds every request and parses every stream inside the Worker — only the socket moves.

Development: run the relay locally. Production: it must run somewhere that is not a Worker,
since a Worker cannot remove its own `cf-worker` header — a Cloudflare Container or any small
Node host. Untested in production.

## Superseded analysis: `chatgpt.com` refuses requests from workerd

Measured 2026-08-13, after the implementation was complete. **This currently prevents the
feature from working on Cloudflare Workers at all.**

| From | `auth.openai.com` | `chatgpt.com/backend-api` |
|---|---|---|
| curl / Node, same machine | 200 | 401 JSON — request reaches the API |
| workerd (`wrangler dev`, and the vitest workers pool) | 200 | **403, an HTML block page** |

Identical URL, headers and machine; the only variable is the runtime. The 403 body is HTML
rather than the API's JSON, so the request is stopped at the edge before it is ever
authenticated — an unauthenticated curl gets a clean `{"detail":"Unauthorized"}`, which proves
the block is not about the token. It is not User-Agent driven either: `codex_cli_rs/…`,
`workerd`, a browser string and no UA at all all reach the API from curl.

The likely cause is TLS/HTTP client fingerprinting by the bot protection in front of
`chatgpt.com`, which workerd's stack does not satisfy. Nothing we can set from inside a Worker
changes that.

Consequences:

- **Sign-in works.** `auth.openai.com` is happy with workerd, so the whole device-code flow —
  the genuinely novel part — is verified working end to end.
- **Inference does not.** The 403 hits `/codex/responses` as well as `/codex/models`, so this is
  not a catalog problem that could be worked around by shipping a static model list.
- **Untested variable:** only local `wrangler dev` was measured. A *deployed* Worker egresses
  from Cloudflare's network rather than a laptop, and may be treated differently — in either
  direction. That is the one experiment left before calling this dead on Workers.
- If it is dead, the working alternative needs no new code: AI Gateway Unified Billing through
  the existing `openai` provider, which is already implemented (`getModelViaUserGateway`,
  `docs/ai-gateway-billing.md`). It bills per token instead of using the subscription.

### Why it cannot be worked around inside a Worker

Every published fix for this block is the same move — swap the TLS stack for one that
impersonates a browser (curl-impersonate, curl_cffi, tls-client, or on the Codex issue itself,
native-tls instead of rustls). All of them require owning the TLS client. A Worker does not,
and both routes to owning it are closed:

- **`fetch()`** exposes no TLS surface. `secureTransport` (`off`/`on`/`starttls`) and
  `startTls()` decide *whether* TLS happens, never how; the mTLS binding attaches a client
  certificate, which changes what we prove about ourselves, not the ClientHello fingerprint.
- **Raw TCP + a WASM TLS implementation** would work in principle, and is explicitly ruled out
  in practice: "Outbound TCP sockets to Cloudflare IP ranges are blocked", and `chatgpt.com`
  resolves into CLOUDFLARENET (104.18.32.47, 172.64.155.209). ChatGPT being behind Cloudflare
  is both the cause of the block and the reason the workaround is unavailable.

This is not specific to us. OpenAI's own Codex CLI hits the same wall wherever its TLS stack
looks unfamiliar — openai/codex#17860 (rustls on Linux blocked, native-tls on macOS fine, same
network) and #18688. The workaround confirmed in that thread is to stop using the subscription
and use `OPENAI_API_KEY` against `api.openai.com`, which is exactly this repo's existing
AI Gateway path.

Anything that does work must therefore originate outside the Worker: a local relay process for
development, or a Cloudflare Container for production. Note that a container fixes the
fingerprint but not the second signal — Worker/container egress is datacenter IP space, which
strict origins score harshly on its own.

## Status of the underlying protocol

**Unsupported by OpenAI.** These endpoints exist for the Codex CLI; nothing here is
contractual and any of it can change without notice. `CONTRIBUTING.md` rules out upstreaming,
so this is fork-only. It is also unsuitable for a shared deployment where one subscription
backs many users — each user connects their own account or not at all.

## Verified by spike

Measured against a live Plus/Pro account on 2026-08-13 (throwaway script, not retained):

| Fact | Value |
|---|---|
| Device-code OAuth | Works headlessly. Pure `fetch`, no Node APIs, no localhost callback. |
| Access token lifetime | 864,000s (10 days) |
| Account id | JWT claim `https://api.openai.com/auth` → `chatgpt_account_id` |
| Plan | Same claim → `chatgpt_plan_type` (`pro`) |
| Inference endpoint | `POST https://chatgpt.com/backend-api/codex/responses` |
| `max_output_tokens` | **Rejected** — 400 `Unsupported parameter` |
| Model catalog | `GET /backend-api/codex/models?client_version=<v>` |
| Context window | 272,000 for the 5.6 family and 5.5/5.4; 128,000 for 5.3-codex-spark |
| Larger window | Only `gpt-5.4` declares `max_context_window: 1000000`; its default is still 272,000 |
| Effective window | `effective_context_window_percent: 95` → ~258,400 usable |
| Oversized input | HTTP **200**, then an SSE `error` event with `context_length_exceeded` |
| Refresh grant | Works; new access token also 864,000s. **The refresh token rotates on every use.** |
| Account id plumbing | pi derives it from the JWT via `extractAccountId(apiKey)` — callers pass only the token |

Not yet verified: execution under workerd, and tool-calling quality. See Risks.

### Device-code flow

1. `POST https://auth.openai.com/api/accounts/deviceauth/usercode` `{client_id}`
   → `{device_auth_id, user_code, interval, expires_at}`
2. Show the user `https://auth.openai.com/codex/device` and `user_code`
3. Poll `POST /api/accounts/deviceauth/token` `{device_auth_id, user_code}`; 403/404 and
   `deviceauth_authorization_pending` mean keep waiting, `slow_down` means back off
   → `{authorization_code, code_verifier}` (the server generates the PKCE verifier)
4. `POST /oauth/token` `grant_type=authorization_code`, with
   `redirect_uri=https://auth.openai.com/deviceauth/callback`
   → `{access_token, refresh_token, expires_in}`

No redirect URI of ours is involved, which is why this works in a hosted app at all: the
browser-login variant is pinned to `http://localhost:1455/auth/callback`, a redirect
registered against OpenAI's own client id that we cannot add to.

## Non-goals

- **AI Gateway routing.** Subscription auth is bound to `chatgpt.com/backend-api` and has no
  per-token price, so unified billing and gateway cost accounting are meaningless for it.
  A gateway *custom provider* could front it for logging, but that is not in scope.
- **The browser (localhost:1455) login variant.** Device code supersedes it and needs no
  Node APIs.
- **A `SUGGESTED_MODELS` entry.** The live catalog is authoritative; see below.

## Architecture

### A. Provider registration

- `AiModelProvider` gains `"openai-codex"` (`workshop-shared/src/api.ts:947`).
- `API_STREAMS` gains `"openai-codex-responses"`, imported per-module from
  `@earendil-works/pi-ai/api/openai-codex-responses` (`ai-models.ts:105`).
- `getModelDirect` gains a case building a `Model<Api>` with
  `api: "openai-codex-responses"`, `baseUrl: "https://chatgpt.com/backend-api"`,
  `input: ["text", "image"]`, `cost: ZERO_COST`.
- `getModel` gains a guard **above** the `userGateway` branch (`ai-models.ts:348`):

  ```ts
  // Subscription auth is bound to chatgpt.com/backend-api. It cannot be gateway-routed
  // or billed through a Cloudflare account, so it never takes either gateway path.
  if (config.provider === "openai-codex") {
    return getModelDirect(config, options.sessionAffinity);
  }
  ```

  Without this, a user who has connected Cloudflare billing would have their codex model
  routed into `gatewayNativeModel`, which has no case for it and throws at inference time.

Note that no *blocking* work is needed for AI Gateway mode: `addModel` already rejects any
provider absent from `CF_AI_GATEWAY_PROVIDERS` (`user.ts:535`), and that set is env-driven and
empty by default (`ai-gateway.ts:36`).

### B. Auth module — `workshop-backend/src/codex-oauth.ts` (new)

Reimplements the device flow in ~120 lines of `fetch`. We deliberately do **not** import pi's
`dist/auth/oauth/openai-codex.js`: `nodejs_compat` is enabled
(`workshop-backend/wrangler.jsonc:32`), so `process.versions.node` is truthy and the module's
guarded `import("node:http")` would fire — and pi routes that import through a variable
specifier precisely so bundlers cannot follow it.

Constants (client id, the five `auth.openai.com` URLs) are copied, with a comment pinning
their source to `pi-ai 0.83.0 dist/auth/oauth/openai-codex.js` so drift stays traceable.

The exported surface mirrors pi's `OAuthAuth` — `login` / `refresh` / `toAuth` — so it can be
swapped for pi's own implementation if pi ever ships a fetch-only variant.

### C. Credential storage — `UserDurableObject`

A new typed-storage entry holding `{access, refresh, expires, accountId, plan}`.

A DO's single-threaded execution supplies exactly the invariant pi's `CredentialStore`
contract asks for: serialized read-modify-write, with refresh performed *inside* the critical
section so concurrent requests cannot double-refresh a rotated token. `getCodexAccessToken()`
refreshes when within an hour of `expires` and persists the rotated refresh token before
returning.

Credentials never leave the backend. This follows the existing rule at `overseer.ts:505`,
which deliberately avoids storing a resolved `AiModelConfig` because it contains a secret.

The 10-day access-token lifetime means refresh is rarely on the hot path, but it must still be
correct. Rotation is confirmed: every refresh returns a *new* refresh token and invalidates
the old one, so a write that fails after a successful refresh locks the user out until they
reconnect. That is precisely why the refresh must happen inside the DO's serialized write.

### Credential resolution: how the token reaches the request

`getModel()` takes an `AiModelConfig` whose `apiToken` is a plain string, and has no handle on
the user DO. The rotating credential nevertheless reaches it without any signature change,
because the config is *assembled on the DO in the first place*: the overseer calls
`user.getChatContext(modelId)` (`overseer.ts:1271`), which returns a `UserAiModelRecord`
carrying the config, and only then passes it to `getModel()`.

So for a codex model, `getChatContext()` calls `getCodexAccessToken()` — refreshing under the
DO lock if needed — and returns a config whose `apiToken` is a freshly minted access token.
Downstream code is unchanged and unaware: `getModelDirect` builds the handle from `apiToken`
exactly as it does for an API key, and pi extracts the account id from the token's own JWT.

Two things make this safe rather than a hack. The resolved config is already treated as
short-lived and secret-bearing — `overseer.ts:505` deliberately refuses to persist it — so a
10-minute-old bearer token is a *better* fit for that contract than a permanent API key. And
because resolution happens per chat-turn setup while tokens last ten days, expiry mid-turn is
not a practical concern.

### D. Login orchestration — `PendingCodexLogin` DO

A 15-minute poll cannot live inside one Worker request, so login gets its own short-lived DO,
modelled on the `PendingLogin` DO in `docs/oauth-signin.md`. To be explicit: we are borrowing
that *shape*, not the gatekeeper mechanism — model providers are a different layer.

1. `AuthenticatedApi.startCodexLogin()` creates the DO, runs step 1 of the device flow, and
   returns `{userCode, verificationUri, expiresAt}` plus a capability stub.
2. The DO polls on an alarm at the server-supplied `interval`, capped at 15 minutes.
3. On success it exchanges the code, writes the credential to the `UserDurableObject`, fetches
   the model catalog, and marks the stub complete.
4. The client subscribes to the stub for status.

### E. Model catalog — live, not hardcoded

On successful connect, `GET /backend-api/codex/models?client_version=<pinned>` and store the
result per user. Each entry gives `slug`, `display_name`, `context_window`,
`effective_context_window_percent`, `input_modalities`, and `visibility`; keep only
`visibility === "list"`.

Compaction budgets against

```
contextWindow = floor(context_window * effective_context_window_percent / 100)
```

The verified-working request is

```
GET https://chatgpt.com/backend-api/codex/models?client_version=0.147.0
Authorization: Bearer <access>   chatgpt-account-id: <id>
originator: codex_cli_rs         User-Agent: codex_cli_rs/0.147.0
```

Omitting `client_version` 400s. The `originator`/`User-Agent` values above are what was
tested; whether they matter is unconfirmed, so keep them.

This is why there is no `SUGGESTED_MODELS` entry for the provider. `modelTokenWindow`
(`ai-models.ts:134`) is a pure function of `(config, catalog)` with no access to per-user
storage, so rather than reaching into the DO from there, `AiModelConfig` gains optional
`contextWindow` / `maxTokens` overrides that `getChatContext()` fills from the stored catalog
alongside the token, and `modelTokenWindow` prefers them ahead of `SUGGESTED_MODELS`. The
function stays pure; the per-user data arrives the same way the credential does.

Hardcoding is what produced the 272k-vs-1.05M discrepancy between pi's catalog and
`SUGGESTED_MODELS` in the first place — the endpoint settles it and keeps settling it.

### F. Frontend — `AddModelModal.tsx`

A "Connect ChatGPT" option beside the API-key fields. Selecting it calls `startCodexLogin()`,
renders the code and a link to `https://auth.openai.com/codex/device`, polls the stub, and on
success lists the fetched models for the user to add. Failure and expiry both offer a retry.

## Error handling

- **A 200 is not success.** This is a streaming endpoint: `context_length_exceeded` and
  friends arrive as SSE `error` events *after* the response opens. Any code judging success by
  HTTP status is wrong. pi already surfaces these as `stopReason: "error"`, so the agent loop
  is fine; the concern is any new health-check or logging code we add around it.
- **Never send `max_output_tokens`** — the endpoint 400s on it. pi does not send it today;
  this is a note for anyone extending the request body.
- **401** → refresh once, retry once, then mark disconnected.
- **`invalid_grant` on refresh** → clear the credential and prompt re-login. A rotated refresh
  token cannot be recovered.
- **Cost accounting** returns nothing, by design: no gateway log route, no per-token price.
  Verify the zero-cost path doesn't error rather than assuming it degrades gracefully.

## Testing

1. **Unit** (`node --test`): expiry arithmetic, effective-window computation, catalog parsing,
   the SSE-error-after-200 parse. No network.
2. **Local** (`pnpm run-local`): full connect flow against a real account on workerd — this is
   the first real check that the flow runs outside Node.
3. **Manual**: one chat turn; one tool-calling turn (the `tool_mode` question below); a
   conversation driven past ~258k tokens to confirm compaction triggers before the endpoint
   rejects.

Do **not** test context limits by sending oversized payloads. The catalog endpoint reports the
window; probing burns subscription quota to rediscover a published number.

## Risks

1. **Unsupported use.** OpenAI can change or block this at any time. Fork-only; not for a
   shared deployment.
2. **`tool_mode: "code_mode_only"`** on the 5.6 family. This is client-side catalog metadata,
   not a server-side gate — `ModelInfo` is documented as overridable and `CodeModeConfigToml`
   lives in the client. pi ignores the field entirely and sends conventional top-level tools,
   which is decent evidence they are accepted. What is unmeasured is *quality*: a model tuned
   for code-mode tool presentation may be worse at plain function calling. Measure with a
   tool-calling turn; fall back to `gpt-5.5` (`tool_mode: null`) if it disappoints.
3. **`client_version` pinning.** `/codex/models` requires the parameter (it 400s without it)
   and each model declares a `minimal_client_version` — 0.144.0 for the 5.6 family. `0.147.0`
   is verified working and is the value to pin. It will eventually go stale and silently hide
   newer models, so make it a named constant, log it, and bump it deliberately.
4. **Refresh-token rotation is unforgiving.** Verified: each refresh invalidates the previous
   refresh token. A crash between "refresh succeeded" and "credential persisted" strands the
   user. Keep the network call and the write in the same DO critical section, and prefer
   re-running a failed turn over retrying a refresh with a token that may already be spent.
5. **Silent model drift.** The catalog is fetched at connect time only. A user connected for
   months keeps a stale list. Refetch periodically or on model-picker open.

## Decisions

Settled; do not re-litigate during implementation.

1. **Catalog refetch on model-picker open**, with the stored copy as fallback when the request
   fails. Keeps the list fresh with no scheduling machinery, and a connect-time-only fetch
   would leave long-connected users with a stale list.
2. **No reasoning-level UI in v1.** Use each model's `default_reasoning_level`. The endpoint
   offers six efforts (`low` … `ultra`), but Cloudflare OS has no user-facing concept of
   reasoning effort today — `ModelStreamOptions.thinking` is only a boolean that suppresses
   reasoning for one-shot calls. Adding the picker is a separate change.
3. **A dead credential greys the models out with a "Reconnect ChatGPT" prompt** rather than
   hiding them. Silently vanishing models are indistinguishable from a bug.
