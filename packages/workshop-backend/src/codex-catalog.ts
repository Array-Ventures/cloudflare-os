/**
 * The ChatGPT subscription's own model catalog.
 *
 * This endpoint is authoritative for context windows, and nothing else is: pi's build-time
 * catalog and SUGGESTED_MODELS disagreed with each other (272k vs 1.05M) for the same model
 * ids, and the per-account model list changes without notice. Fetching it at connect time and
 * again when the picker opens keeps the numbers correct on their own. See
 * plans/codex-subscription-provider.md.
 */
import type { CodexCredential } from "./codex-oauth.js";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api";

/**
 * Required by /codex/models -- it 400s without it -- and each model declares its own
 * `minimal_client_version` (0.144.0 for the 5.6 family). A stale value silently hides newer
 * models rather than failing, so bump this deliberately when models go missing.
 */
export const CODEX_CLIENT_VERSION = "0.147.0";

export type CodexModelInfo = {
  slug: string;
  displayName: string;
  /**
   * Already reduced by effective_context_window_percent, so callers use it directly as the
   * prompt budget. The raw window is not what the client is expected to fill.
   */
  contextWindow: number;
  inputModalities: string[];
  reasoningLevel?: string;
};

export async function fetchCodexModels(
    credential: CodexCredential, fetcher: typeof fetch = fetch,
    baseUrl: string = CODEX_BASE_URL): Promise<CodexModelInfo[]> {
  const url = `${baseUrl}/codex/models?client_version=${CODEX_CLIENT_VERSION}`;
  const response = await fetcher(url, {
    headers: {
      Authorization: `Bearer ${credential.access}`,
      "chatgpt-account-id": credential.accountId,
      // Verified-working values. Whether the endpoint actually checks them is unconfirmed, so
      // they stay as-is rather than being "cleaned up" to our own identifiers.
      originator: "codex_cli_rs",
      "User-Agent": `codex_cli_rs/${CODEX_CLIENT_VERSION}`,
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    // An HTML body means we were stopped at the edge rather than answered by the API, which is a
    // different problem from a bad token: surface the edge's own trace ids instead of a wall of
    // markup. `cf-mitigated` names the bot-management action when there is one.
    const html = body.trimStart().startsWith("<");
    const trace = [
      response.headers.get("cf-mitigated") && `cf-mitigated=${response.headers.get("cf-mitigated")}`,
      response.headers.get("cf-ray") && `cf-ray=${response.headers.get("cf-ray")}`,
    ].filter(Boolean).join(" ");
    throw new Error(
        `OpenAI Codex model catalog request failed (${response.status})` +
        (html
          ? `: blocked before reaching the API${trace ? ` (${trace})` : ""}`
          : body ? `: ${body.slice(0, 200)}` : ""));
  }

  const json = await response.json() as any;
  const models: CodexModelInfo[] = [];
  for (const entry of json?.models ?? []) {
    if (entry?.visibility !== "list") continue;
    const window = Number(entry.context_window);
    // Skip rather than defaulting: a guessed window is exactly the failure mode this endpoint
    // exists to prevent.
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
