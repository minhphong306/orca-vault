// Vault panel. No build step: Orca strips the types and compiles the JSX when the panel loads.
// The panel holds metadata only; a value reaches it solely through Reveal and is dropped after
// REVEAL_MS or when the panel closes.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  CodeView,
  Code,
  EmptyState,
  Heading,
  host,
  Input,
  KeyValue,
  on,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  update,
  type PanelContext,
  type Tone
} from 'orca'
import type {
  AgentId,
  AgentIntegration,
  AuditRecord,
  HandoffView,
  IntegrationStatus,
  SaveInput,
  SecretView,
  VaultList
} from './protocol.ts'

export const REVEAL_MS = 30_000

type FormState = {
  id?: string
  key: string
  source: 'value' | 'env'
  value: string
  ref: string
  inject: boolean
  scope: 'global' | 'workspace'
  note: string
  verify?: { ok: boolean; text: string }
}
type Notice = { tone: Tone; text: string }
type Workspace = { id: string; name: string } | null
type LastHandoff = HandoffView & { message: string }

const vault = atom<VaultList | null>(null)
const workspace = atom<Workspace>(null)
const tab = atom('tab', 'secrets', { persist: 'plugin' })
const form = atom<FormState | null>(null)
const revealed = atom<Record<string, string>>({})
const confirmDelete = atom<string | null>(null)
const lastHandoff = atom<LastHandoff | null>(null)
const notice = atom<Notice | null>(null)
const audit = atom<AuditRecord[] | null>(null)
const busy = atom(false)
const integration = atom<IntegrationStatus | null>(null)

const revealTimers = new Map<string, ReturnType<typeof setTimeout>>()

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fail(error: unknown): void {
  set(notice, { tone: 'danger', text: message(error) })
}

async function refresh(): Promise<void> {
  try {
    // `undefined` is not JSON: Orca refuses the request if the field is present but unset.
    const id = read(workspace)?.id
    set(vault, await plugin.request('vault.list', id ? { workspaceId: id } : {}))
  } catch (error) {
    fail(error)
  }
}

async function refreshAudit(): Promise<void> {
  try {
    set(audit, (await plugin.request('vault.audit')).records)
  } catch (error) {
    fail(error)
  }
}

/** Runs an action with the busy flag up, turning a failure into a notice. */
async function act(task: () => Promise<void>): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  try {
    await task()
  } catch (error) {
    fail(error)
  } finally {
    set(busy, false)
  }
}

// ---------- actions ----------

function startCreate(): void {
  set(notice, null)
  set(form, {
    key: '',
    source: 'value',
    value: '',
    ref: '',
    inject: read(vault)?.defaults.inject ?? false,
    scope: 'global',
    note: ''
  })
}

function startEdit(secret: SecretView): void {
  set(notice, null)
  set(form, {
    id: secret.id,
    key: secret.key,
    source: secret.source,
    value: '',
    ref: secret.ref ?? '',
    inject: secret.inject,
    scope: secret.scope,
    note: secret.note ?? ''
  })
}

function patchForm(patch: Partial<FormState>): void {
  update(form, (current) => (current ? { ...current, ...patch } : current))
}

function saveForm(): Promise<void> {
  return act(async () => {
    const current = read(form)
    if (!current) return
    const input: SaveInput = {
      key: current.key.trim(),
      source: current.source,
      inject: current.inject,
      scope: current.scope,
      note: current.note
    }
    if (current.id) input.id = current.id
    if (current.source === 'value') input.value = current.value
    else input.ref = current.ref
    const workspaceId = read(workspace)?.id
    if (current.scope === 'workspace' && workspaceId) input.workspaceId = workspaceId
    await plugin.request('vault.save', input)
    set(form, null)
    set(notice, { tone: 'success', text: `Saved ${input.key}.` })
    await refresh()
  })
}

function verifyRef(): Promise<void> {
  return act(async () => {
    const current = read(form)
    if (!current) return
    const result = await plugin.request('vault.verify', { ref: current.ref })
    patchForm({
      verify: result.ok
        ? { ok: true, text: `Resolves (${result.length} characters).` }
        : { ok: false, text: result.error }
    })
  })
}

function hide(id: string): void {
  const timer = revealTimers.get(id)
  if (timer) clearTimeout(timer)
  revealTimers.delete(id)
  update(revealed, (all) => {
    const next = { ...all }
    delete next[id]
    return next
  })
}

function reveal(secret: SecretView): Promise<void> {
  return act(async () => {
    const { value } = await plugin.request('vault.reveal', { id: secret.id })
    update(revealed, (all) => ({ ...all, [secret.id]: value }))
    const existing = revealTimers.get(secret.id)
    if (existing) clearTimeout(existing)
    revealTimers.set(
      secret.id,
      setTimeout(() => hide(secret.id), REVEAL_MS)
    )
  })
}

function handOff(secret: SecretView): Promise<void> {
  return act(async () => {
    const result = await plugin.request('vault.handoff', { id: secret.id })
    set(lastHandoff, result)
    set(notice, null)
    await refresh()
  })
}

function revoke(id: string): Promise<void> {
  return act(async () => {
    await plugin.request('vault.revokeHandoff', { id })
    if (read(lastHandoff)?.id === id) set(lastHandoff, null)
    await refresh()
  })
}

function remove(secret: SecretView): Promise<void> {
  return act(async () => {
    await plugin.request('vault.remove', { id: secret.id })
    hide(secret.id)
    set(confirmDelete, null)
    set(notice, { tone: 'success', text: `Deleted ${secret.key}.` })
    await refresh()
  })
}

function clearActivity(): Promise<void> {
  return act(async () => {
    await plugin.request('vault.clearAudit')
    set(audit, [])
  })
}

async function refreshIntegration(): Promise<void> {
  try {
    set(integration, await plugin.request('vault.integration'))
  } catch (error) {
    fail(error)
  }
}

function setAgentHooks(agent: AgentId, install: boolean): Promise<void> {
  return act(async () => {
    const { message: text } = await plugin.request(install ? 'vault.installHooks' : 'vault.removeHooks', { agent })
    set(notice, { tone: 'success', text })
    await refreshIntegration()
  })
}

// ---------- lifecycle ----------

export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    plugin.on('vault.changed', ({ what }) => {
      if (what === 'audit') {
        if (read(audit) !== null) void refreshAudit()
      } else {
        void refresh()
      }
    }),
    on('workspace.changed', ({ context }) => {
      const next = context?.workspaceId ? { id: context.workspaceId, name: context.displayName } : null
      if (next?.id !== read(workspace)?.id) {
        set(workspace, next)
        void refresh()
      }
    })
  )
  void host
    .call('workspace.readContext')
    .then((context) => {
      if (context?.workspaceId) set(workspace, { id: context.workspaceId, name: context.displayName })
    })
    .catch(() => undefined)
    .then(refresh)
  if (read(tab) === 'activity') void refreshAudit()
  if (read(tab) === 'agents') void refreshIntegration()
  return () => {
    for (const timer of revealTimers.values()) clearTimeout(timer)
    revealTimers.clear()
    set(revealed, {})
  }
}

// ---------- views ----------

function SecretForm({ state }: { state: FormState }) {
  const ws = read(workspace)
  const working = read(busy)
  const editing = Boolean(state.id)
  return (
    <Box border radius="md" padding="sm" gap="sm" background="card">
      <Heading level={3}>{editing ? `Edit ${state.key}` : 'New secret'}</Heading>
      <Input
        label="Key"
        placeholder="GITHUB_TOKEN"
        value={state.key}
        maxLength={128}
        onChange={(key) => patchForm({ key })}
      />
      <RadioGroup
        label="Source"
        orientation="horizontal"
        value={state.source}
        options={[
          { value: 'value', label: 'Stored value', description: 'Encrypted in the OS keyring' },
          { value: 'env', label: 'Env reference', description: 'Read from ${env:NAME} when needed' }
        ]}
        onChange={(source) => patchForm({ source: source === 'env' ? 'env' : 'value', verify: undefined })}
      />
      {state.source === 'value' ? (
        <Input
          label="Value"
          type="password"
          placeholder={editing ? 'Leave empty to keep the current value' : 'Paste the secret'}
          value={state.value}
          onChange={(value) => patchForm({ value })}
        />
      ) : (
        <Stack gap="xs">
          <Input
            label="Reference"
            placeholder="${env:OPENAI_API_KEY}"
            value={state.ref}
            onChange={(ref) => patchForm({ ref, verify: undefined })}
          />
          <Row gap="xs" align="center">
            <Button size="xs" variant="outline" disabled={working || !state.ref} onPress={verifyRef}>
              Verify reference
            </Button>
            {state.verify ? (
              <Text size="xs" tone={state.verify.ok ? 'success' : 'danger'}>
                {state.verify.text}
              </Text>
            ) : null}
          </Row>
        </Stack>
      )}
      <Select
        label="Scope"
        value={state.scope}
        options={[
          { value: 'global', label: 'All workspaces' },
          {
            value: 'workspace',
            label: ws ? `This workspace (${ws.name})` : 'This workspace (none open)',
            disabled: !ws
          }
        ]}
        onChange={(scope) => patchForm({ scope: scope === 'workspace' ? 'workspace' : 'global' })}
      />
      <Switch
        label="Inject into agent launches"
        checked={state.inject}
        onChange={(inject) => patchForm({ inject })}
      />
      <Input label="Note" placeholder="Optional" value={state.note} maxLength={500} onChange={(note) => patchForm({ note })} />
      <Row gap="xs">
        <Button tone="accent" disabled={working || !state.key.trim()} onPress={saveForm}>
          {editing ? 'Save changes' : 'Add secret'}
        </Button>
        <Button variant="ghost" onPress={() => set(form, null)}>
          Cancel
        </Button>
      </Row>
    </Box>
  )
}

function SecretCard({ secret }: { secret: SecretView }) {
  const value = read(revealed)[secret.id]
  const ws = read(workspace)
  const working = read(busy)
  const elsewhere = secret.scope === 'workspace' && secret.workspaceId !== ws?.id
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center" wrap>
        <Code>{secret.key}</Code>
        <Row gap="xs" wrap>
          {secret.inject ? <Badge tone="accent">inject</Badge> : null}
          {secret.source === 'env' ? <Badge tone={secret.available ? 'neutral' : 'warning'}>env</Badge> : null}
          {secret.scope === 'workspace' ? (
            <Badge tone={elsewhere ? 'neutral' : 'success'}>{elsewhere ? 'other workspace' : 'this workspace'}</Badge>
          ) : null}
          {secret.shadowed ? <Badge tone="warning">overridden here</Badge> : null}
        </Row>
      </Row>
      {secret.source === 'env' ? (
        <Text size="xs" muted>
          {secret.ref}
          {secret.available ? '' : ' (not set in Orca’s environment)'}
        </Text>
      ) : null}
      {secret.note ? (
        <Text size="xs" muted>
          {secret.note}
        </Text>
      ) : null}
      {value !== undefined ? <CodeView label={`${secret.key} value`} code={value} wrap maxHeight="sm" /> : null}
      <Row gap="xs" wrap>
        {value !== undefined ? (
          <Button key={`hide-${secret.id}`} size="xs" variant="ghost" icon="close" onPress={() => hide(secret.id)}>
            Hide
          </Button>
        ) : (
          <Button key={`reveal-${secret.id}`} size="xs" variant="ghost" icon="search" disabled={working} onPress={() => reveal(secret)}>
            Reveal
          </Button>
        )}
        <Button key={`handoff-${secret.id}`} size="xs" variant="ghost" icon="file" disabled={working} onPress={() => handOff(secret)}>
          Hand off
        </Button>
        <Button key={`edit-${secret.id}`} size="xs" variant="ghost" icon="edit" disabled={working} onPress={() => startEdit(secret)}>
          Edit
        </Button>
        <Button key={`delete-${secret.id}`} size="xs" variant="ghost" tone="danger" icon="delete" onPress={() => set(confirmDelete, secret.id)}>
          Delete
        </Button>
      </Row>
      {read(confirmDelete) === secret.id ? (
        <Row gap="xs" align="center" wrap>
          <Text size="xs" tone="danger">
            Delete {secret.key} and its hand-offs?
          </Text>
          <Button key={`confirm-${secret.id}`} size="xs" tone="danger" disabled={working} onPress={() => remove(secret)}>
            Confirm delete
          </Button>
          <Button size="xs" variant="ghost" onPress={() => set(confirmDelete, null)}>
            Keep
          </Button>
        </Row>
      ) : null}
    </Box>
  )
}

function HandoffResult({ handoff }: { handoff: LastHandoff }) {
  return (
    <Callout tone="success" title={`Hand-off ready: ${handoff.key}`} icon="file">
      <Stack gap="xs">
        <Text size="xs">
          Paste this to the agent. The file expires <RelativeTime at={handoff.expiresAt} />.
        </Text>
        <CodeView label="Message for the agent" code={handoff.message} wrap maxHeight="sm" />
        <Row gap="xs">
          <Button size="xs" tone="danger" variant="outline" onPress={() => revoke(handoff.id)}>
            Revoke now
          </Button>
          <Button size="xs" variant="ghost" onPress={() => set(lastHandoff, null)}>
            Dismiss
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function SecretsTab({ data }: { data: VaultList }) {
  const editing = read(form)
  const handoff = read(lastHandoff)
  return (
    <Stack gap="sm">
      {handoff ? <HandoffResult handoff={handoff} /> : null}
      {editing ? (
        <SecretForm state={editing} />
      ) : (
        <Button icon="add" tone="accent" onPress={startCreate}>
          New secret
        </Button>
      )}
      {data.secrets.length ? (
        data.secrets.map((secret) => <SecretCard key={secret.id} secret={secret} />)
      ) : (
        <EmptyState
          icon="database"
          title="No secrets yet"
          description="Add a token once, then inject it into agent launches or hand it off, instead of pasting it into chat."
        />
      )}
    </Stack>
  )
}

function HandoffsTab({ data }: { data: VaultList }) {
  if (!data.handoffs.length) {
    return <EmptyState icon="file" title="No active hand-offs" description="Hand off a secret to give one agent a private file that expires." />
  }
  return (
    <Stack gap="xs">
      {data.handoffs.map((handoff) => (
        <Box key={handoff.id} border radius="md" padding="sm" gap="xs">
          <Row justify="between" align="center">
            <Code>{handoff.key}</Code>
            <Text size="xs" muted>
              expires <RelativeTime at={handoff.expiresAt} />
            </Text>
          </Row>
          <Text size="xs" muted truncate>
            {handoff.path}
          </Text>
          <Row>
            <Button key={`revoke-${handoff.id}`} size="xs" variant="outline" tone="danger" onPress={() => revoke(handoff.id)}>
              Revoke
            </Button>
          </Row>
        </Box>
      ))}
    </Stack>
  )
}

const ACTION_LABELS: Record<AuditRecord['action'], string> = {
  create: 'created',
  update: 'updated',
  delete: 'deleted',
  reveal: 'revealed',
  handoff: 'handed off',
  'handoff.revoke': 'hand-off revoked',
  inject: 'injected',
  'guard.deny': 'leak blocked'
}

/** What each agent's hooks do, in a sentence. */
const AGENT_NOTES: Record<AgentId, string> = {
  claude:
    'A SessionStart hook makes Claude Code load the secrets before every Bash command; a PreToolUse hook runs the leak guard.',
  devin:
    'A PreToolUse hook runs the leak guard and prefixes each shell command with a Vault eval line. Two permission rules let exactly that line run; your own command still goes through your rules.'
}

function AgentCard({ status, bridgeReady }: { status: AgentIntegration; bridgeReady: boolean }) {
  const working = read(busy)
  const covered = status.installed && bridgeReady
  return (
    <Stack gap="xs">
      <Row gap="xs">
        <Heading level={3}>{status.label}</Heading>
        <Badge tone={covered ? 'success' : status.installed ? 'warning' : 'neutral'}>
          {covered ? 'covered' : status.installed ? 'installed, bridge off' : 'not installed'}
        </Badge>
      </Row>
      <Text size="sm" muted>
        {AGENT_NOTES[status.agent]}
      </Text>
      {status.error ? (
        <Callout tone="danger" title="Cannot read the settings file" icon="warning">
          {`${status.settingsPath}: ${status.error}`}
        </Callout>
      ) : null}
      <KeyValue
        label={`${status.label} integration`}
        items={[{ label: 'Settings file', value: status.settingsPath, code: true }]}
      />
      {status.installed ? null : (
        <CodeView
          label={`Entries Install adds to ${status.agent === 'devin' ? 'config.json' : 'settings.json'}`}
          code={status.preview}
          language="json"
          maxHeight="md"
        />
      )}
      <Row gap="xs">
        {status.installed ? (
          <Button
            tone="danger"
            variant="outline"
            icon="remove"
            key={`remove-${status.agent}`}
            disabled={working}
            onPress={() => setAgentHooks(status.agent, false)}
          >
            Remove hooks
          </Button>
        ) : (
          <Button
            tone="accent"
            icon="add"
            key={`install-${status.agent}`}
            disabled={working || Boolean(status.error)}
            onPress={() => setAgentHooks(status.agent, true)}
          >
            Install hooks
          </Button>
        )}
      </Row>
    </Stack>
  )
}

function AgentsTab() {
  const status = read(integration)
  if (!status) return <Text muted>Loading…</Text>
  const covered = status.agents.filter((agent) => agent.installed).map((agent) => agent.label)
  return (
    <Stack gap="md">
      <Text size="sm">
        Orca hooks terminal agents itself. Chat agents are not hooked, so Vault adds hooks to each agent that fetch
        secrets from this worker over a private local socket. They only act inside Orca, and no value is ever written
        to disk.
      </Text>
      <Callout
        tone={status.listening ? (covered.length ? 'success' : 'neutral') : 'warning'}
        title={
          !status.listening
            ? status.bridgeEnabled
              ? 'Bridge not running'
              : 'Bridge off'
            : covered.length
              ? `Covered: ${covered.join(', ')}`
              : 'No chat agent covered yet'
        }
        icon={status.listening && covered.length ? 'check' : 'info'}
      >
        {!status.listening
          ? status.bridgeEnabled
            ? 'The bridge could not start; see the plugin log.'
            : 'Turn on the Chat agent bridge setting so the hooks can reach the vault.'
          : 'New chat sessions of a covered agent get injected secrets and the leak guard.'}
      </Callout>
      <KeyValue
        label="Agent bridge"
        items={[
          { label: 'Bridge', value: status.listening ? 'listening' : status.bridgeEnabled ? 'not running' : 'off', tone: status.listening ? 'success' : 'warning' },
          { label: 'Hook script', value: status.scriptPath, code: true },
          { label: 'Socket', value: status.socketPath, code: true }
        ]}
      />
      {status.agents.map((agent) => (
        <AgentCard key={agent.agent} status={agent} bridgeReady={status.listening} />
      ))}
      <Row gap="xs">
        <Button variant="ghost" icon="refresh" onPress={refreshIntegration}>
          Refresh
        </Button>
      </Row>
      <Text size="xs" muted>
        Install backs up the settings file first and only touches Vault's own entries. Sessions started before installing
        are not covered.
      </Text>
    </Stack>
  )
}

function ActivityTab() {
  const records = read(audit)
  return (
    <Stack gap="xs">
      <Table
        label="Vault activity"
        loading={records === null}
        emptyText="Nothing yet"
        maxHeight="lg"
        columns={[
          { key: 'at', label: 'When', width: 'sm' },
          { key: 'action', label: 'What', width: 'sm' },
          { key: 'keys', label: 'Secrets' },
          { key: 'detail', label: 'Detail', hideBelow: 'md' }
        ]}
        rows={(records ?? []).map((record, index) => ({
          key: `${record.at}-${index}`,
          cells: {
            at: { type: 'relative', at: record.at, format: 'short' },
            action: ACTION_LABELS[record.action] ?? record.action,
            keys: record.keys.join(', '),
            detail: record.detail ?? ''
          }
        }))}
      />
      <Row gap="xs">
        <Button size="xs" variant="ghost" icon="refresh" onPress={refreshAudit}>
          Refresh
        </Button>
        <Button size="xs" variant="ghost" tone="danger" disabled={!records?.length} onPress={clearActivity}>
          Clear activity
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const data = read(vault)
  const current = read(notice)
  const selected = read(tab)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Vault</Heading>
        <Badge tone="accent">{data ? `${data.secrets.length} secret${data.secrets.length === 1 ? '' : 's'}` : '…'}</Badge>
      </Row>
      {data?.protection === 'unavailable' ? (
        <Callout tone="warning" title="OS keyring unavailable" icon="warning">
          Stored values cannot be encrypted on this machine, so they are refused. Env references still work.
        </Callout>
      ) : null}
      {current ? (
        <Callout tone={current.tone}>
          <Row justify="between" align="center">
            <Text size="sm">{current.text}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(notice, null)}>
              Dismiss
            </Button>
          </Row>
        </Callout>
      ) : null}
      {data ? (
        <Tabs
          label="Vault sections"
          value={selected}
          onChange={(value) => {
            set(tab, value)
            if (value === 'activity') void refreshAudit()
            if (value === 'agents') void refreshIntegration()
          }}
        >
          <Tab value="secrets" label="Secrets" icon="database">
            <SecretsTab data={data} />
          </Tab>
          <Tab value="handoffs" label={`Hand-offs${data.handoffs.length ? ` (${data.handoffs.length})` : ''}`} icon="file">
            <HandoffsTab data={data} />
          </Tab>
          <Tab value="agents" label="Agents" icon="agent">
            <AgentsTab />
          </Tab>
          <Tab value="activity" label="Activity" icon="activity">
            <ActivityTab />
          </Tab>
        </Tabs>
      ) : (
        <Text muted>Loading…</Text>
      )}
    </Stack>
  )
}
