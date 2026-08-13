import { useCallback, useEffect, useState } from 'react'
import { RpcStub } from 'capnweb'
import { AuthenticatedApi, CodexModelOption, CodexStatus } from '@gadgets/workshop-shared/api'

/** The device code the user must enter in their browser, while a sign-in is in flight. */
export type CodexPendingCode = {
  userCode: string
  verificationUri: string
}

export type CodexConnection = {
  /** Null until the first status load completes. */
  status: CodexStatus | null
  connected: boolean
  /** Models the connected account can reach. Empty when disconnected or not yet loaded. */
  models: CodexModelOption[]
  /** Set while a sign-in is waiting for the user to approve the code. */
  pendingCode: CodexPendingCode | null
  /** A request is in flight; disable the panel's actions. */
  busy: boolean
  /** Human-readable problem to show in the panel, or null. */
  error: string | null
  connect: () => Promise<void>
  /** Retry only the catalog fetch, for when sign-in worked but loading models did not. */
  retryModels: () => Promise<void>
  disconnect: () => Promise<void>
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/**
 * Owns the ChatGPT Plus/Pro connection: its status, model catalog, and the device-code sign-in.
 *
 * Split out of AddModelModal because none of this is about adding a model -- the modal only
 * needs `models` for its dropdown and a panel to render. Keeping it here also keeps the
 * credential discipline in one place: nothing in this hook ever holds a token, because the
 * backend stores it and returns only status.
 *
 * `onDisconnected` lets the modal clear a selection that no longer exists.
 */
export function useCodexConnection(
  authenticatedApi: RpcStub<AuthenticatedApi>,
  { active, onDisconnected }: { active: boolean; onDisconnected?: () => void },
): CodexConnection {
  const [status, setStatus] = useState<CodexStatus | null>(null)
  const [models, setModels] = useState<CodexModelOption[]>([])
  const [pendingCode, setPendingCode] = useState<CodexPendingCode | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Reload whenever the picker opens. The catalog is per-account and changes without notice, so
  // a list cached at connect time goes stale; refreshCodexModels falls back to the stored list
  // when the network call fails, so a transient error cannot empty the dropdown.
  useEffect(() => {
    if (!active) {
      setPendingCode(null)
      setError(null)
      setBusy(false)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const next = await authenticatedApi.getCodexStatus()
        if (cancelled) return
        setStatus(next)
        if (!next.connected) {
          setModels([])
          return
        }
        const fresh = await authenticatedApi.refreshCodexModels()
        if (!cancelled) setModels(fresh)
      } catch (loadError) {
        // Only the ChatGPT group is affected; the rest of the picker still works.
        console.error('Failed to load ChatGPT connection:', loadError)
      }
    })()
    return () => { cancelled = true }
  }, [active, authenticatedApi])

  const connect = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const start = await authenticatedApi.startCodexLogin()
      setPendingCode({ userCode: start.userCode, verificationUri: start.verificationUri })
      // Resolves when the user approves, the code expires, or the attempt fails. The credential
      // is already stored server-side by then -- it never reaches the client.
      const result = await start.attempt.wait()
      setPendingCode(null)
      if (result.state === 'failed') {
        setError(result.message)
        return
      }
      // `complete` with a warning means the account is connected and saved but its model list
      // did not load. That is a connected state with a warning, not a failure.
      const [nextStatus, nextModels] = await Promise.all([
        authenticatedApi.getCodexStatus(),
        authenticatedApi.listCodexModels(),
      ])
      setStatus(nextStatus)
      setModels(nextModels)
      setError(result.warning ?? null)
    } catch (connectError) {
      console.error('ChatGPT sign-in failed:', connectError)
      setPendingCode(null)
      setError(messageOf(connectError, 'Sign-in failed. Try again.'))
    } finally {
      setBusy(false)
    }
  }, [authenticatedApi])

  const retryModels = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const fresh = await authenticatedApi.refreshCodexModels()
      setModels(fresh)
      if (fresh.length === 0) setError('Still could not load models for this account.')
    } catch (retryError) {
      setError(messageOf(retryError, 'Could not load models.'))
    } finally {
      setBusy(false)
    }
  }, [authenticatedApi])

  const disconnect = useCallback(async () => {
    setBusy(true)
    try {
      await authenticatedApi.disconnectCodex()
      setStatus({ connected: false })
      setModels([])
      setPendingCode(null)
      setError(null)
      onDisconnected?.()
    } catch (disconnectError) {
      console.error('Failed to disconnect ChatGPT:', disconnectError)
      setError(messageOf(disconnectError, 'Could not disconnect.'))
    } finally {
      setBusy(false)
    }
  }, [authenticatedApi, onDisconnected])

  return {
    status,
    connected: status?.connected === true,
    models,
    pendingCode,
    busy,
    error,
    connect,
    retryModels,
    disconnect,
  }
}
