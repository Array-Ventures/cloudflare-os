// Sign-in to a ChatGPT Plus/Pro account via OpenAI's device-code flow.
//
// The user approves a short code at https://auth.openai.com/codex/device while we poll for the
// result. That can take up to fifteen minutes, which is far longer than one Worker request, so
// the poll lives in a short-lived DO -- the same shape as the `PendingLogin` DO used for
// gatekeeper sign-in (see docs/oauth-signin.md and auth/login-flow.ts):
//
//   1. AuthenticatedApi.startCodexLogin() creates a PendingCodexLogin DO (random id), starts the
//      device auth, and returns {userCode, verificationUri, expiresAt, attempt} -- where
//      `attempt` is an RpcStub wrapping the DO, so the client waits via a capability rather than
//      a guessable id.
//   2. The user enters the code in their browser. The DO polls OpenAI meanwhile.
//   3. `attempt.wait()` resolves. The credential is written to the user DO by the *backend* side
//      of that call; only a non-secret status is returned to the client.
//
// Why device code and not a browser redirect: OpenAI's Codex OAuth client registers
// http://localhost:1455/auth/callback as its redirect URI, and we cannot add a hosted callback
// to a client we do not own. See plans/codex-subscription-provider.md.

import { DurableObject } from "cloudflare:workers";
import {
  pollCodexDeviceAuth, startCodexDeviceAuth,
  type CodexCredential, type CodexDeviceAuth, type CodexPollResult,
} from "./codex-oauth.js";
import { createWorkshopLogger } from "./observability";

const logger = createWorkshopLogger("workshop.codex-login");

export type CodexLoginOutcome =
  | { state: "complete"; credential: CodexCredential }
  | { state: "failed"; message: string };

export type CodexPollDeps = {
  poll: () => Promise<CodexPollResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

/**
 * Drive the device-code poll to a terminal state.
 *
 * Extracted from the DO so the interesting part -- pending, slow_down backoff, expiry, and
 * turning a thrown network error into a reportable failure -- is testable without Durable
 * Object plumbing.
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

/**
 * One in-flight ChatGPT sign-in attempt.
 *
 * Holds no durable storage, for the same reason PendingLogin doesn't: the in-flight
 * awaitResult() call keeps the DO alive, and an abandoned attempt is simply evicted when the
 * client disposes its stub.
 */
export class PendingCodexLogin extends DurableObject<Cloudflare.Env> {
  #outcome?: CodexLoginOutcome;
  #waiters: ((outcome: CodexLoginOutcome) => void)[] = [];
  #started = false;

  /** Start the device auth and begin polling. Returns what the UI must show the user. */
  async begin(): Promise<CodexDeviceAuth> {
    if (this.#started) throw new Error("This sign-in attempt has already started.");
    this.#started = true;
    const device = await startCodexDeviceAuth();
    this.ctx.waitUntil(this.#run(device));
    return device;
  }

  async #run(device: CodexDeviceAuth): Promise<void> {
    let outcome: CodexLoginOutcome;
    try {
      outcome = await runCodexLoginPoll(device, {
        poll: () => pollCodexDeviceAuth(device),
        sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
      });
    } catch (error) {
      // runCodexLoginPoll converts poll failures into an outcome, so reaching here means
      // something unexpected threw. Settle anyway: an unresolved waiter leaves the user's panel
      // spinning until they give up, which is worse than a reported failure.
      outcome = { state: "failed", message: `Sign-in failed unexpectedly: ${error}` };
    }
    if (outcome.state === "failed") {
      logger.info("codex sign-in did not complete", {
        event: "codex.login.failed", error: outcome.message,
      });
    }
    this.#settle(outcome);
  }

  #settle(outcome: CodexLoginOutcome): void {
    this.#outcome = outcome;
    for (const resolve of this.#waiters.splice(0)) resolve(outcome);
  }

  /**
   * Block until the attempt reaches a terminal state.
   *
   * Returns the credential to its caller, which runs in the backend. It must never be forwarded
   * to the client -- see CodexLoginAttemptImpl, which consumes it and returns only a status.
   */
  async awaitResult(): Promise<CodexLoginOutcome> {
    if (this.#outcome) return this.#outcome;
    return await new Promise<CodexLoginOutcome>(resolve => {
      this.#waiters.push(resolve);
    });
  }
}
