import { describe, expect, it } from "vitest";
import { runCodexLoginPoll } from "../src/codex-login.js";
import type { CodexCredential, CodexDeviceAuth } from "../src/codex-oauth.js";

const CREDENTIAL: CodexCredential = {
  access: "a", refresh: "r", expires: Date.now() + 1000, accountId: "acct-9",
};

function device(overrides: Partial<CodexDeviceAuth> = {}): CodexDeviceAuth {
  return {
    deviceAuthId: "dev-1", userCode: "ABCD-1234", intervalSeconds: 1,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

describe("runCodexLoginPoll", () => {
  it("keeps polling while pending and completes on approval", async () => {
    const results = [
      { status: "pending" as const },
      { status: "pending" as const },
      { status: "complete" as const, credential: CREDENTIAL },
    ];
    let calls = 0;
    const outcome = await runCodexLoginPoll(device(), {
      poll: async () => results[calls++],
      sleep: async () => {},
      now: () => Date.now(),
    });
    expect(outcome.state).toBe("complete");
    expect(calls).toBe(3);
  });

  it("backs off after slow_down", async () => {
    const waits: number[] = [];
    let calls = 0;
    const outcome = await runCodexLoginPoll(device(), {
      poll: async () => calls++ === 0
          ? { status: "slow_down" as const }
          : { status: "complete" as const, credential: CREDENTIAL },
      sleep: async (ms: number) => { waits.push(ms); },
      now: () => Date.now(),
    });
    expect(outcome.state).toBe("complete");
    expect(waits[0]).toBeGreaterThan(device().intervalSeconds * 1000);
  });

  it("fails once the device code expires rather than looping forever", async () => {
    let clock = Date.now();
    const outcome = await runCodexLoginPoll(
      device({ expiresAt: clock + 5 }),
      {
        poll: async () => ({ status: "pending" as const }),
        sleep: async () => { clock += 10; },
        now: () => clock,
      });
    expect(outcome.state).toBe("failed");
    expect(outcome.state === "failed" && outcome.message).toMatch(/expired/i);
  });

  it("reports a thrown poll error instead of propagating it", async () => {
    const outcome = await runCodexLoginPoll(device(), {
      poll: async () => { throw new Error("device auth failed (500)"); },
      sleep: async () => {},
      now: () => Date.now(),
    });
    expect(outcome.state).toBe("failed");
    expect(outcome.state === "failed" && outcome.message).toMatch(/500/);
  });
});
