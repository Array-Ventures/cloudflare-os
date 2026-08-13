import { describe, expect, it } from "vitest";
import { codexNeedsRefresh, CODEX_REFRESH_MARGIN_MS } from "../src/user.js";
import type { CodexCredential } from "../src/codex-oauth.js";

function credential(expires: number): CodexCredential {
  return { access: "a", refresh: "r", expires, accountId: "acct-9" };
}

// This predicate decides whether a turn refreshes. Getting it wrong either strands the user on
// an expired token or burns a rotation on every turn, so it is tested directly rather than
// through the DO.
describe("codexNeedsRefresh", () => {
  const now = 1_000_000_000_000;

  it("is false for a token well inside its lifetime", () => {
    expect(codexNeedsRefresh(credential(now + 10 * 24 * 3600 * 1000), now)).toBe(false);
  });

  it("is false just outside the safety margin", () => {
    expect(codexNeedsRefresh(credential(now + CODEX_REFRESH_MARGIN_MS + 1), now)).toBe(false);
  });

  it("is true once inside the safety margin", () => {
    expect(codexNeedsRefresh(credential(now + CODEX_REFRESH_MARGIN_MS - 1), now)).toBe(true);
  });

  it("is true for an already-expired token", () => {
    expect(codexNeedsRefresh(credential(now - 1), now)).toBe(true);
  });
});
