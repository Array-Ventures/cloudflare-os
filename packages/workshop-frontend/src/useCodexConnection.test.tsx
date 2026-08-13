// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcStub } from "capnweb";
import type {
  AuthenticatedApi, CodexLoginStart, CodexModelOption, CodexStatus,
} from "@gadgets/workshop-shared/api";
import { useCodexConnection, type CodexConnection } from "./useCodexConnection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MODELS: CodexModelOption[] = [
  { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", contextWindow: 258_400 },
];

const VERIFICATION_URI = "https://auth.openai.com/codex/device";

/** Nothing to release until a test replaces it; hoisted so it isn't rebuilt per call. */
const NOOP = () => {};

type CodexApi = Pick<AuthenticatedApi,
    "getCodexStatus" | "refreshCodexModels" | "listCodexModels" | "disconnectCodex"
  | "startCodexLogin">;

/**
 * A stub exposing only the codex methods the hook calls. Typed against AuthenticatedApi so a
 * change to those signatures fails this file rather than silently passing against a stale shape.
 */
function stubApi(overrides: Partial<CodexApi> = {}): RpcStub<AuthenticatedApi> {
  const api: CodexApi = {
    getCodexStatus: vi.fn<AuthenticatedApi["getCodexStatus"]>(async () => ({ connected: false })),
    refreshCodexModels: vi.fn<AuthenticatedApi["refreshCodexModels"]>(async () => MODELS),
    listCodexModels: vi.fn<AuthenticatedApi["listCodexModels"]>(async () => MODELS),
    disconnectCodex: vi.fn<AuthenticatedApi["disconnectCodex"]>(async () => {}),
    startCodexLogin: vi.fn<AuthenticatedApi["startCodexLogin"]>(async () => loginStart()),
    ...overrides,
  };
  return api as unknown as RpcStub<AuthenticatedApi>;
}

/** A CodexLoginStart whose `wait()` resolves however the test needs. */
function loginStart(
  wait: CodexLoginStart["attempt"]["wait"] = async () => ({ state: "complete" }),
  userCode = "ABCD-1234",
): CodexLoginStart {
  return {
    userCode,
    verificationUri: VERIFICATION_URI,
    expiresAt: Date.now() + 60_000,
    attempt: { wait } as CodexLoginStart["attempt"],
  };
}

function connectedStatus(plan?: string): CodexStatus {
  return plan === undefined ? { connected: true } : { connected: true, plan };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

/** Mount the hook and return a live handle to its latest value. */
async function mountHook(
  api: RpcStub<AuthenticatedApi>,
  onDisconnected?: () => void,
): Promise<{ current?: CodexConnection }> {
  const seen: { current?: CodexConnection } = {};
  function Probe() {
    seen.current = useCodexConnection(api, { active: true, onDisconnected });
    return null;
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Probe />); });
  return seen;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

describe("useCodexConnection", () => {
  it("reports disconnected and fetches no catalog when no account is linked", async () => {
    const api = stubApi();
    const hook = await mountHook(api);
    expect(hook.current!.connected).toBe(false);
    expect(hook.current!.models).toEqual([]);
    // Fetching a catalog for an account that isn't connected would 401 for nothing.
    expect(api.refreshCodexModels).not.toHaveBeenCalled();
  });

  it("refreshes the catalog on open, because a cached list goes stale", async () => {
    const api = stubApi({
      getCodexStatus: vi.fn<AuthenticatedApi["getCodexStatus"]>(
          async () => connectedStatus("pro")),
    });
    const hook = await mountHook(api);
    expect(hook.current!.connected).toBe(true);
    expect(hook.current!.models).toEqual(MODELS);
    expect(api.refreshCodexModels).toHaveBeenCalledOnce();
  });

  it("stays usable when the catalog request fails", async () => {
    const api = stubApi({
      getCodexStatus: vi.fn<AuthenticatedApi["getCodexStatus"]>(async () => connectedStatus()),
      refreshCodexModels: vi.fn<AuthenticatedApi["refreshCodexModels"]>(async () => {
        throw new Error("network");
      }),
    });
    vi.spyOn(console, "error").mockImplementation(NOOP);
    const hook = await mountHook(api);
    // Connected, just without a list -- the rest of the picker must keep working.
    expect(hook.current!.connected).toBe(true);
    expect(hook.current!.models).toEqual([]);
  });

  it("exposes the device code while sign-in is pending, then clears it", async () => {
    let release: (value: { state: "complete" }) => void = NOOP;
    const api = stubApi({
      startCodexLogin: vi.fn<AuthenticatedApi["startCodexLogin"]>(async () => loginStart(
          () => new Promise(resolve => { release = resolve; }), "WXYZ-9999")),
      getCodexStatus: vi.fn<AuthenticatedApi["getCodexStatus"]>(
          async () => connectedStatus("pro")),
    });
    const hook = await mountHook(api);

    let connecting: Promise<void> | undefined;
    await act(async () => { connecting = hook.current!.connect(); });
    expect(hook.current!.pendingCode?.userCode).toBe("WXYZ-9999");
    expect(hook.current!.busy).toBe(true);

    await act(async () => { release({ state: "complete" }); await connecting; });
    expect(hook.current!.pendingCode).toBeNull();
    expect(hook.current!.busy).toBe(false);
    expect(hook.current!.models).toEqual(MODELS);
  });

  it("surfaces a warning as connected-with-a-problem, not as a failure", async () => {
    const api = stubApi({
      startCodexLogin: vi.fn<AuthenticatedApi["startCodexLogin"]>(async () => loginStart(
          async () => ({ state: "complete", warning: "no models" }))),
      getCodexStatus: vi.fn<AuthenticatedApi["getCodexStatus"]>(async () => connectedStatus()),
    });
    const hook = await mountHook(api);
    await act(async () => { await hook.current!.connect(); });
    // The sign-in stands: discarding it over a secondary call would waste the user's approval.
    expect(hook.current!.connected).toBe(true);
    expect(hook.current!.error).toBe("no models");
  });

  it("reports a failed sign-in and clears the code", async () => {
    const api = stubApi({
      startCodexLogin: vi.fn<AuthenticatedApi["startCodexLogin"]>(async () => loginStart(
          async () => ({ state: "failed", message: "code expired" }))),
    });
    const hook = await mountHook(api);
    await act(async () => { await hook.current!.connect(); });
    expect(hook.current!.error).toBe("code expired");
    expect(hook.current!.pendingCode).toBeNull();
  });

  it("clears everything on disconnect and tells the caller", async () => {
    const onDisconnected = vi.fn<() => void>();
    const api = stubApi({
      getCodexStatus: vi.fn<AuthenticatedApi["getCodexStatus"]>(
          async () => connectedStatus("pro")),
    });
    const hook = await mountHook(api, onDisconnected);

    await act(async () => { await hook.current!.disconnect(); });
    expect(hook.current!.connected).toBe(false);
    expect(hook.current!.models).toEqual([]);
    // The modal uses this to drop a selection pointing at a model that no longer exists.
    expect(onDisconnected).toHaveBeenCalledOnce();
  });
});
