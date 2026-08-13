import { Button } from '@cloudflare/kumo'
import type { CodexConnection } from './useCodexConnection'

/**
 * The ChatGPT Plus/Pro connection panel, shown in place of the API-token fields when the user
 * selects the ChatGPT subscription entry. That provider signs in rather than taking a pasted
 * token, so it has no credential fields at all.
 *
 * All state lives in useCodexConnection; this renders it.
 */
export default function CodexConnectPanel({ codex }: { codex: CodexConnection }) {
  // Three mutually exclusive states, named rather than nested inline: a sign-in is in flight,
  // an account is connected, or neither.
  const phase = codex.pendingCode ? 'awaiting-approval'
    : codex.connected ? 'connected'
    : 'disconnected'

  return (
    <div className="rounded-md border border-kumo-line p-4 space-y-3">
      {phase === 'awaiting-approval' ? (
        <AwaitingApproval code={codex.pendingCode!} />
      ) : phase === 'connected' ? (
        <Connected codex={codex} />
      ) : (
        <Disconnected onConnect={codex.connect} busy={codex.busy} />
      )}

      {codex.error ? (
        <div className="text-sm text-kumo-danger">{codex.error}</div>
      ) : null}
    </div>
  )
}

function AwaitingApproval({ code }: { code: { userCode: string; verificationUri: string } }) {
  return (
    <>
      <div className="text-sm">
        Open{' '}
        <a href={code.verificationUri} target="_blank" rel="noreferrer" className="underline">
          {code.verificationUri}
        </a>
        {' '}and enter this code:
      </div>
      <div className="font-mono text-2xl tracking-widest select-all">{code.userCode}</div>
      <div className="text-sm text-kumo-subtle">
        Waiting for you to approve — this panel updates on its own.
      </div>
    </>
  )
}

function Connected({ codex }: { codex: CodexConnection }) {
  const { status, models, busy } = codex
  const expired = status?.expired === true
  // Connected with no models means the catalog call failed; the sign-in itself is still good, so
  // offer a retry rather than making the user approve a new code for nothing.
  const modelsUnavailable = models.length === 0

  return (
    <>
      <div className="text-sm">
        Connected{status?.plan ? ` — ChatGPT ${status.plan}` : ''}.
        {' '}{models.length} model{models.length === 1 ? '' : 's'} available.
      </div>

      {/* This panel is reached from the "Manage ChatGPT connection..." entry, which is not itself
          a model -- so "Add Model" is disabled here. Say where the models actually are rather
          than leaving a dead button. */}
      {modelsUnavailable ? null : (
        <div className="text-sm text-kumo-subtle">
          Pick one from <strong>ChatGPT subscription</strong> in the list above to add it — for
          example {models[0].displayName}.
        </div>
      )}

      {expired ? (
        <div className="text-sm text-kumo-danger">
          This sign-in has expired. Reconnect to use these models again.
        </div>
      ) : null}

      <div className="flex gap-2">
        {modelsUnavailable ? (
          <Button variant="primary" onClick={codex.retryModels} loading={busy}>
            Load models
          </Button>
        ) : null}
        <Button variant="secondary" onClick={codex.connect} loading={busy}>
          {expired ? 'Reconnect ChatGPT' : 'Reconnect'}
        </Button>
        <Button variant="secondary" onClick={codex.disconnect} disabled={busy}>
          Disconnect
        </Button>
      </div>
    </>
  )
}

function Disconnected({ onConnect, busy }: { onConnect: () => void; busy: boolean }) {
  return (
    <>
      <div className="text-sm">
        Sign in with your ChatGPT Plus or Pro account to use its models. Usage counts against
        your ChatGPT plan rather than being billed per token.
      </div>
      <Button variant="primary" onClick={onConnect} loading={busy}>
        Connect ChatGPT
      </Button>
    </>
  )
}
