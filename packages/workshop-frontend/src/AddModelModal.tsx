import { useState, useEffect } from 'react'
import { Dialog, Button, Input, Select, SensitiveInput, Collapsible, useKumoToastManager } from '@cloudflare/kumo'
import { AiChatAuthorInfo, AiModelConfig, AiModelProvider, AiGatewayInfo, SUGGESTED_MODELS, CodexModelOption, CodexStatus, CODEX_MODEL_ID_PREFIX } from '@gadgets/workshop-shared/api'
import { RpcStub } from 'capnweb'
import { AuthenticatedApi } from '@gadgets/workshop-shared/api'

interface AddModelModalProps {
  visible: boolean
  onCancel: () => void
  onSuccess: () => void
  authenticatedApi: RpcStub<AuthenticatedApi>
  aiConfig: AiGatewayInfo | null
}

type SelectionType =
  | { type: 'suggested', provider: AiModelProvider, modelId: string, displayName: string }
  | { type: 'custom', provider: AiModelProvider }
  // The ChatGPT subscription has no API token to paste and no user-typed model id: you sign in,
  // and the account tells us which models it can reach. This selection shows the sign-in panel
  // instead of the credential fields.
  | { type: 'codex-connect', provider: 'openai-codex' }

// Literal, not widened to AiModelProvider: the codex-connect selection needs the narrow type.
const CODEX_PROVIDER = 'openai-codex' as const

const PROVIDER_LABELS: Record<AiModelProvider, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  cloudflare: 'Cloudflare Workers AI',
  ollama: 'Ollama',
  'openai-codex': 'ChatGPT subscription',
}

// Placeholder hinting at the shape of each provider's API token.
const API_TOKEN_PLACEHOLDERS: Record<AiModelProvider, string> = {
  anthropic: 'sk-ant-...',
  openai: 'sk-...',
  google: 'AIza...',
  cloudflare: 'Cloudflare API token',
  ollama: '(optional)',
  // Never shown: this provider authenticates by sign-in, not by a pasted token.
  'openai-codex': '',
}

// Example used in the custom-model placeholders for providers that have no suggested models
// (currently Ollama, which serves whatever the user has pulled locally).
const FALLBACK_EXAMPLE_MODEL = { modelId: 'gemma4:31b', name: 'Gemma 4 31B' }

// Pick an example model to show in the custom-model placeholders for the given provider.
function exampleModel(provider: AiModelProvider): { modelId: string, name: string } {
  const first = Object.entries(SUGGESTED_MODELS[provider])[0]
  return first ? { modelId: first[0], name: first[1].name } : FALLBACK_EXAMPLE_MODEL
}

// Encode a selection into a string value for the Select component.
function encodeSelection(provider: AiModelProvider, modelId?: string): string {
  return modelId ? `${provider}:${modelId}` : `other-${provider}`
}

// Decode a Select value back into a SelectionType. Codex models are not in SUGGESTED_MODELS --
// they come from the connected account's own catalog -- so they are resolved from `codexModels`.
function decodeSelection(value: string, codexModels: CodexModelOption[]): SelectionType {
  if (value.startsWith('other-')) {
    const provider = value.substring(6) as AiModelProvider
    if (provider === CODEX_PROVIDER) return { type: 'codex-connect', provider: CODEX_PROVIDER }
    return { type: 'custom', provider }
  }
  const colonIndex = value.indexOf(':')
  const provider = value.substring(0, colonIndex) as AiModelProvider
  const modelId = value.substring(colonIndex + 1)
  if (provider === CODEX_PROVIDER) {
    const model = codexModels.find(m => m.slug === modelId)
    return { type: 'suggested', provider, modelId, displayName: model?.displayName ?? modelId }
  }
  const displayName = SUGGESTED_MODELS[provider][modelId].name
  return { type: 'suggested', provider, modelId, displayName }
}

// Build the flat list of options for the Select dropdown.
function buildOptions(
  gatewayMode: boolean,
  enabledProviders: Set<string> | null,
  codexModels: CodexModelOption[],
  codexConnected: boolean,
) {
  const options: { value: string; label: string; provider: string }[] = []
  const providerOrder = Object.keys(SUGGESTED_MODELS) as AiModelProvider[]

  for (const provider of providerOrder) {
    if (enabledProviders && !enabledProviders.has(provider)) continue

    // The ChatGPT subscription's models are whatever the connected account reports, so its
    // options are built from live data rather than SUGGESTED_MODELS (which is empty for it).
    if (provider === CODEX_PROVIDER) {
      for (const model of codexModels) {
        options.push({
          value: encodeSelection(provider, model.slug),
          label: model.displayName,
          provider,
        })
      }
      options.push({
        value: encodeSelection(provider),
        label: codexConnected ? 'Manage ChatGPT connection...' : 'Connect ChatGPT account...',
        provider,
      })
      continue
    }

    // In gateway mode, suggested models are already built-in, so don't list them.
    if (!gatewayMode) {
      for (const [modelId, model] of Object.entries(SUGGESTED_MODELS[provider])) {
        options.push({
          value: encodeSelection(provider, modelId),
          label: model.name,
          provider,
        })
      }
    }

    options.push({
      value: encodeSelection(provider),
      label: `Other ${PROVIDER_LABELS[provider] || provider}...`,
      provider,
    })
  }

  return options
}

export default function AddModelModal({ visible, onCancel, onSuccess, authenticatedApi, aiConfig }: AddModelModalProps) {
  const toasts = useKumoToastManager()

  const [loading, setLoading] = useState(false)
  const [selection, setSelection] = useState<SelectionType | null>(null)
  const [selectValue, setSelectValue] = useState<string | undefined>(undefined)

  // Form fields (used for custom models)
  const [modelId, setModelId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [apiToken, setApiToken] = useState('')
  const [accountId, setAccountId] = useState('')
  const [apiUrl, setApiUrl] = useState('')

  // Validation errors
  const [errors, setErrors] = useState<Record<string, string>>({})

  // Advanced settings collapsible state
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // ChatGPT subscription connection state.
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null)
  const [codexModels, setCodexModels] = useState<CodexModelOption[]>([])
  const [codexCode, setCodexCode] = useState<{ userCode: string, verificationUri: string } | null>(null)
  const [codexBusy, setCodexBusy] = useState(false)
  const [codexError, setCodexError] = useState<string | null>(null)

  const gatewayMode = aiConfig?.enabled === true
  const enabledProviders: Set<string> | null = gatewayMode
    ? new Set(aiConfig.enabledProviders)
    : null

  // Reset all state when dialog closes
  useEffect(() => {
    if (!visible) {
      setSelection(null)
      setSelectValue(undefined)
      setModelId('')
      setDisplayName('')
      setApiToken('')
      setAccountId('')
      setApiUrl('')
      setErrors({})
      setAdvancedOpen(false)
      setCodexCode(null)
      setCodexError(null)
      setCodexBusy(false)
    }
  }, [visible])

  // Refresh the ChatGPT connection whenever the picker opens. The catalog is per-account and
  // changes without notice, so a list cached at connect time goes stale; refreshCodexModels
  // falls back to the stored list if the network call fails.
  useEffect(() => {
    if (!visible) return
    let cancelled = false
    void (async () => {
      try {
        const status = await authenticatedApi.getCodexStatus()
        if (cancelled) return
        setCodexStatus(status)
        if (!status.connected) {
          setCodexModels([])
          return
        }
        const models = await authenticatedApi.refreshCodexModels()
        if (!cancelled) setCodexModels(models)
      } catch (error) {
        // A failure here only means the ChatGPT group is empty; the rest of the picker works.
        console.error('Failed to load ChatGPT connection:', error)
      }
    })()
    return () => { cancelled = true }
  }, [visible, authenticatedApi])

  const handleCodexConnect = async () => {
    setCodexBusy(true)
    setCodexError(null)
    try {
      const start = await authenticatedApi.startCodexLogin()
      setCodexCode({ userCode: start.userCode, verificationUri: start.verificationUri })
      // Resolves when the user approves, the code expires, or the attempt fails. The credential
      // is already stored server-side by the time this returns -- it never reaches the client.
      const result = await start.attempt.wait()
      if (result.state === 'failed') {
        setCodexError(result.message)
        setCodexCode(null)
        return
      }
      // `complete` with a warning means the account is connected and saved but its model list
      // did not load. Show the connected state and the warning, not an error -- the sign-in
      // stands and the list can be retried.
      const [status, models] = await Promise.all([
        authenticatedApi.getCodexStatus(),
        authenticatedApi.listCodexModels(),
      ])
      setCodexStatus(status)
      setCodexModels(models)
      setCodexCode(null)
      setCodexError(result.warning ?? null)
      toasts.add({
        title: result.warning ? 'ChatGPT connected, models unavailable' : 'ChatGPT account connected',
        variant: result.warning ? 'warning' : 'success',
      })
    } catch (error: any) {
      console.error('ChatGPT sign-in failed:', error)
      setCodexError(error?.message ?? 'Sign-in failed. Try again.')
    } finally {
      setCodexBusy(false)
    }
  }

  // Retry just the catalog fetch. Used when the sign-in succeeded but loading the model list
  // did not -- reconnecting would work too, but it would make the user re-approve for nothing.
  const handleCodexRetryModels = async () => {
    setCodexBusy(true)
    setCodexError(null)
    try {
      const models = await authenticatedApi.refreshCodexModels()
      setCodexModels(models)
      if (models.length === 0) {
        setCodexError('Still could not load models for this account.')
      }
    } catch (error: any) {
      setCodexError(error?.message ?? 'Could not load models.')
    } finally {
      setCodexBusy(false)
    }
  }

  const handleCodexDisconnect = async () => {
    setCodexBusy(true)
    try {
      await authenticatedApi.disconnectCodex()
      setCodexStatus({ connected: false })
      setCodexModels([])
      setCodexCode(null)
      setCodexError(null)
      setSelection(null)
      setSelectValue(undefined)
      toasts.add({ title: 'ChatGPT account disconnected', variant: 'success' })
    } catch (error) {
      console.error('Failed to disconnect ChatGPT:', error)
      toasts.add({ title: 'Failed to disconnect', variant: 'error' })
    } finally {
      setCodexBusy(false)
    }
  }

  const handleModelSelect = (value: string) => {
    setSelectValue(value)
    setErrors({})
    setCodexError(null)
    const sel = decodeSelection(value, codexModels)
    setSelection(sel)

    if (sel.type === 'custom' || sel.type === 'codex-connect') {
      setModelId('')
      setDisplayName('')
    } else {
      setModelId(sel.modelId)
      setDisplayName(sel.displayName)
    }
    setApiToken('')
    setAccountId('')
    setApiUrl(sel.provider === 'ollama' ? 'http://localhost:11434' : '')
  }

  const validate = (): boolean => {
    const newErrors: Record<string, string> = {}

    if (!selection) {
      newErrors.selection = gatewayMode ? 'Please select a provider' : 'Please select a model'
    }

    if (selection?.type === 'custom') {
      if (!modelId.trim()) newErrors.modelId = 'Please enter the model ID'
      if (!displayName.trim()) newErrors.displayName = 'Please enter a display name'
    }

    const isOllama = selection?.provider === 'ollama'
    const isCloudflare = selection?.provider === 'cloudflare'
    // Codex authenticates by sign-in; there is no token for the user to supply here.
    const isCodex = selection?.provider === CODEX_PROVIDER
    const showCredentials = !gatewayMode

    if (showCredentials && selection && !isOllama && !isCodex && !apiToken.trim()) {
      newErrors.apiToken = 'Please enter your API token'
    }

    if (showCredentials && isCloudflare && !accountId.trim()) {
      newErrors.accountId = 'Please enter your Cloudflare account ID'
    }

    if (showCredentials && isOllama && !apiUrl.trim()) {
      newErrors.apiUrl = 'Please enter the Ollama API URL'
    }

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  const handleSubmit = async () => {
    if (!validate()) return

    setLoading(true)
    try {
      const isSuggested = selection!.type === 'suggested'
      const finalModelId = isSuggested ? selection!.modelId : modelId.trim()
      const finalDisplayName = isSuggested ? selection!.displayName : displayName.trim()

      // Codex slugs collide with the OpenAI API catalog and the model collection is keyed by
      // this id, so subscription models are prefixed to keep both addable. config.model below
      // keeps the bare slug the endpoint expects.
      const profile: AiChatAuthorInfo = {
        type: 'agent',
        id: selection!.provider === CODEX_PROVIDER
          ? `${CODEX_MODEL_ID_PREFIX}${finalModelId}`
          : finalModelId,
        name: finalDisplayName,
      }

      const config: AiModelConfig = {
        provider: selection!.provider,
        model: finalModelId,
        apiToken: gatewayMode ? '' : apiToken.trim(),
        ...(!gatewayMode && accountId.trim() && { accountId: accountId.trim() }),
        ...(!gatewayMode && apiUrl.trim() && { apiUrl: apiUrl.trim() }),
      }

      await authenticatedApi.addModel(profile, config)
      toasts.add({ title: 'AI model added successfully', variant: 'success' })
      onSuccess()
    } catch (error: any) {
      console.error('Failed to add model:', error)
      toasts.add({ title: 'Failed to add model', variant: 'error' })
    } finally {
      setLoading(false)
    }
  }

  const codexConnected = codexStatus?.connected === true
  const options = buildOptions(gatewayMode, enabledProviders, codexModels, codexConnected)
  const showCustomFields = selection?.type === 'custom'
  const example = selection ? exampleModel(selection.provider) : null
  const isOllama = selection?.provider === 'ollama'
  const isCloudflare = selection?.provider === 'cloudflare'
  const isCodex = selection?.provider === CODEX_PROVIDER
  const showCodexPanel = selection?.type === 'codex-connect'
  // Codex needs no pasted credentials -- the token comes from the sign-in, server-side.
  const showCredentials = !gatewayMode && !isCodex

  // Group options by provider for rendering with visual separators.
  const groupedOptions: { provider: string; items: typeof options }[] = []
  for (const opt of options) {
    const last = groupedOptions[groupedOptions.length - 1]
    if (last && last.provider === opt.provider) {
      last.items.push(opt)
    } else {
      groupedOptions.push({ provider: opt.provider, items: [opt] })
    }
  }

  return (
    <Dialog.Root open={visible} onOpenChange={(open) => { if (!open) onCancel() }}>
      <Dialog className="p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold mb-4">
          Add AI Model
        </Dialog.Title>

        <div className="space-y-4">
          {/* Model / Provider selection */}
          <Select
            label={gatewayMode ? 'Select Provider' : 'Select Model'}
            className="w-full text-sm"
            placeholder={gatewayMode ? 'Choose a provider...' : 'Choose an AI model...'}
            value={selectValue}
            onValueChange={(v) => handleModelSelect(v as string)}
            error={errors.selection}
            renderValue={(v) => {
              const opt = options.find(o => o.value === v)
              return opt?.label ?? String(v)
            }}
          >
            {groupedOptions.map((group, groupIndex) => (
              <div key={group.provider}>
                {groupIndex > 0 && (
                  <div className="h-px bg-kumo-line my-1 mx-2" />
                )}
                <div className="px-3 py-1.5 text-xs font-medium text-kumo-subtle select-none">
                  {PROVIDER_LABELS[group.provider as AiModelProvider] || group.provider}
                </div>
                {group.items.map(opt => (
                  <Select.Option key={opt.value} value={opt.value}>
                    {opt.label}
                  </Select.Option>
                ))}
              </div>
            ))}
          </Select>

          {/* ChatGPT subscription: sign-in panel instead of credential fields. */}
          {showCodexPanel && (
            <div className="rounded-md border border-kumo-line p-4 space-y-3">
              {codexConnected && !codexCode ? (
                <>
                  <div className="text-sm">
                    Connected{codexStatus?.plan ? ` — ChatGPT ${codexStatus.plan}` : ''}.
                    {' '}{codexModels.length} model{codexModels.length === 1 ? '' : 's'} available.
                  </div>
                  {/* This panel is reached from the "Manage ChatGPT connection..." entry, which
                      is not itself a model -- so "Add Model" is disabled here. Say where the
                      models actually are rather than leaving a dead button. */}
                  {codexModels.length > 0 && (
                    <div className="text-sm text-kumo-subtle">
                      Pick one from <strong>ChatGPT subscription</strong> in the list above to
                      add it — for example {codexModels[0].displayName}.
                    </div>
                  )}
                  {codexStatus?.expired && (
                    <div className="text-sm text-kumo-danger">
                      This sign-in has expired. Reconnect to use these models again.
                    </div>
                  )}
                  <div className="flex gap-2">
                    {/* Connected with no models means the catalog call failed; the sign-in is
                        still good, so offer a retry rather than making them reconnect. */}
                    {codexModels.length === 0 && (
                      <Button variant="primary" onClick={handleCodexRetryModels} loading={codexBusy}>
                        Load models
                      </Button>
                    )}
                    <Button variant="secondary" onClick={handleCodexConnect} loading={codexBusy}>
                      {codexStatus?.expired ? 'Reconnect ChatGPT' : 'Reconnect'}
                    </Button>
                    <Button variant="secondary" onClick={handleCodexDisconnect} disabled={codexBusy}>
                      Disconnect
                    </Button>
                  </div>
                </>
              ) : codexCode ? (
                <>
                  <div className="text-sm">
                    Open{' '}
                    <a
                      href={codexCode.verificationUri}
                      target="_blank"
                      rel="noreferrer"
                      className="underline"
                    >
                      {codexCode.verificationUri}
                    </a>
                    {' '}and enter this code:
                  </div>
                  <div className="font-mono text-2xl tracking-widest select-all">
                    {codexCode.userCode}
                  </div>
                  <div className="text-sm text-kumo-subtle">
                    Waiting for you to approve... this window will update automatically.
                  </div>
                </>
              ) : (
                <>
                  <div className="text-sm">
                    Sign in with your ChatGPT Plus or Pro account to use its models. Usage counts
                    against your ChatGPT plan rather than being billed per token.
                  </div>
                  <Button variant="primary" onClick={handleCodexConnect} loading={codexBusy}>
                    Connect ChatGPT
                  </Button>
                </>
              )}
              {codexError && (
                <div className="text-sm text-kumo-danger">{codexError}</div>
              )}
            </div>
          )}

          {/* Custom model fields */}
          {showCustomFields && (
            <>
              <Input
                label="Model ID"
                placeholder={`e.g., ${example!.modelId}`}
                description={`The model identifier as specified by the provider (e.g., '${example!.modelId}')`}
                value={modelId}
                onChange={(e) => { setModelId(e.target.value); setErrors(prev => ({ ...prev, modelId: '' })) }}
                error={errors.modelId}
                variant={errors.modelId ? 'error' : 'default'}
              />

              <Input
                label="Display Name"
                placeholder={`e.g., ${example!.name}`}
                description="Human-readable name shown in the UI"
                value={displayName}
                onChange={(e) => { setDisplayName(e.target.value); setErrors(prev => ({ ...prev, displayName: '' })) }}
                error={errors.displayName}
                variant={errors.displayName ? 'error' : 'default'}
              />
            </>
          )}

          {/* Cloudflare account ID (the Workers AI REST endpoint is account-scoped) */}
          {showCredentials && isCloudflare && (
            <Input
              label="Cloudflare Account ID"
              placeholder="e.g., 0123456789abcdef0123456789abcdef"
              description="The Cloudflare account to bill for Workers AI usage"
              value={accountId}
              onChange={(e) => { setAccountId(e.target.value); setErrors(prev => ({ ...prev, accountId: '' })) }}
              error={errors.accountId}
              variant={errors.accountId ? 'error' : 'default'}
            />
          )}

          {/* API Token */}
          {showCredentials && selection && (
            <SensitiveInput
              label="API Token"
              placeholder={API_TOKEN_PLACEHOLDERS[selection.provider]}
              description={
                isOllama
                  ? 'Optional for local Ollama access'
                  : isCloudflare
                  ? 'An API token with Workers AI Read + Edit permissions (in the dashboard: Workers AI > Use REST API > Create a Workers AI API Token)'
                  : `Your ${PROVIDER_LABELS[selection.provider]} API token for billing`
              }
              value={apiToken}
              onValueChange={(v) => { setApiToken(v); setErrors(prev => ({ ...prev, apiToken: '' })) }}
              error={errors.apiToken}
              variant={errors.apiToken ? 'error' : 'default'}
            />
          )}

          {/* Ollama API URL (always visible for Ollama) */}
          {showCredentials && isOllama && (
            <Input
              label="API URL"
              placeholder="http://localhost:11434"
              description="URL of your Ollama server"
              value={apiUrl}
              onChange={(e) => { setApiUrl(e.target.value); setErrors(prev => ({ ...prev, apiUrl: '' })) }}
              error={errors.apiUrl}
              variant={errors.apiUrl ? 'error' : 'default'}
            />
          )}

          {/* Advanced Settings for non-Ollama, non-Cloudflare providers */}
          {showCredentials && selection && !isOllama && !isCloudflare && (
            <Collapsible.Root
              open={advancedOpen}
              onOpenChange={setAdvancedOpen}
            >
              <Collapsible.DefaultTrigger>Advanced Settings</Collapsible.DefaultTrigger>
              <Collapsible.DefaultPanel>
                <Input
                  label="API URL"
                  placeholder="https://..."
                  description="Override the default API endpoint (useful for proxies like Cloudflare AI Gateway)"
                  value={apiUrl}
                  onChange={(e) => setApiUrl(e.target.value)}
                />
              </Collapsible.DefaultPanel>
            </Collapsible.Root>
          )}
        </div>

        {/* Footer */}
        <div className="mt-6 flex justify-end gap-2">
          <Dialog.Close render={(props) => (
            <Button variant="secondary" {...props} disabled={loading}>
              Cancel
            </Button>
          )} />
          <Button
            variant="primary"
            onClick={handleSubmit}
            loading={loading}
            // The ChatGPT panel manages its own connection; there is no model to add from it.
            disabled={!selection || showCodexPanel}
          >
            Add Model
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  )
}
