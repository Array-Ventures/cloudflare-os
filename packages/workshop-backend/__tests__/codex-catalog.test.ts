import { describe, expect, it } from "vitest";
import { fetchCodexModels, CODEX_CLIENT_VERSION } from "../src/codex-catalog.js";
import type { CodexCredential } from "../src/codex-oauth.js";

const CREDENTIAL: CodexCredential = {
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
    const models = await fetchCodexModels(CREDENTIAL, fetcher as unknown as typeof fetch);
    expect(models).toHaveLength(1);
    // floor(272000 * 0.95) -- the number compaction must budget against, not the raw window.
    expect(models[0].contextWindow).toBe(258400);
    expect(models[0].displayName).toBe("GPT-5.6-Sol");
    expect(models[0].reasoningLevel).toBe("low");
    expect(models[0].inputModalities).toEqual(["text", "image"]);
  });

  it("omits hidden models", async () => {
    const fetcher = async () => catalogResponse([
      { slug: "visible", display_name: "V", context_window: 1000,
        effective_context_window_percent: 100, input_modalities: ["text"], visibility: "list" },
      { slug: "hidden", display_name: "H", context_window: 1000,
        effective_context_window_percent: 100, input_modalities: ["text"], visibility: "hide" },
    ]);
    const models = await fetchCodexModels(CREDENTIAL, fetcher as unknown as typeof fetch);
    expect(models.map(m => m.slug)).toEqual(["visible"]);
  });

  it("defaults the percent to 100 when absent", async () => {
    const fetcher = async () => catalogResponse([{
      slug: "m", display_name: "M", context_window: 200000,
      input_modalities: ["text"], visibility: "list",
    }]);
    const models = await fetchCodexModels(CREDENTIAL, fetcher as unknown as typeof fetch);
    expect(models[0].contextWindow).toBe(200000);
  });

  it("skips entries with no usable context window rather than defaulting them", async () => {
    const fetcher = async () => catalogResponse([
      { slug: "broken", display_name: "B", visibility: "list", input_modalities: ["text"] },
      { slug: "ok", display_name: "O", context_window: 1000,
        effective_context_window_percent: 100, input_modalities: ["text"], visibility: "list" },
    ]);
    const models = await fetchCodexModels(CREDENTIAL, fetcher as unknown as typeof fetch);
    expect(models.map(m => m.slug)).toEqual(["ok"]);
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
    // The endpoint 400s without client_version.
    expect(seenUrl).toContain(`client_version=${CODEX_CLIENT_VERSION}`);
    expect(seenAccount).toBe("acct-9");
  });

  it("throws when the catalog request fails", async () => {
    const fetcher = async () => new Response("nope", { status: 400 });
    await expect(fetchCodexModels(CREDENTIAL, fetcher as unknown as typeof fetch))
        .rejects.toThrow(/catalog/i);
  });
});
