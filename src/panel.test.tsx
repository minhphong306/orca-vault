// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { SaveInput, SecretView, VaultList } from './protocol.ts'
import * as panel from './panel.tsx'

const TOKEN: SecretView = {
  id: 's1',
  key: 'GITHUB_TOKEN',
  source: 'value',
  inject: true,
  scope: 'global',
  createdAt: 1,
  updatedAt: 1
}

function fakeWorker(initial: SecretView[] = [], protection: VaultList['protection'] = 'os-keyring') {
  const state = { secrets: [...initial], saved: [] as SaveInput[], removed: [] as string[] }
  const list = (): VaultList => ({ secrets: state.secrets, handoffs: [], protection, defaults: { inject: false } })
  const requests = {
    'vault.list': () => list(),
    'vault.save': (input: SaveInput) => {
      state.saved.push(input)
      state.secrets.push({ ...TOKEN, id: `s${state.secrets.length + 1}`, key: input.key, inject: input.inject })
      return { id: 'new' }
    },
    'vault.reveal': () => ({ value: 'ghp_secret' }),
    'vault.remove': ({ id }: { id: string }) => {
      state.removed.push(id)
      state.secrets = state.secrets.filter((s) => s.id !== id)
      return { removed: true }
    },
    'vault.handoff': ({ id }: { id: string }) => ({
      id: 'h1',
      secretId: id,
      key: 'GITHUB_TOKEN',
      path: '/run/user/1000/orca-vault-handoffs/GITHUB_TOKEN-h1.secret',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      message: 'GITHUB_TOKEN="$(cat \'/run/user/1000/orca-vault-handoffs/GITHUB_TOKEN-h1.secret\')" <command>'
    }),
    'vault.audit': () => ({ records: [] })
  }
  return { state, host: mockHost({ requests }) }
}

test('panel: empty vault invites adding a secret', async () => {
  const { host } = fakeWorker()
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'No secrets yet' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('panel: adds a secret through the form', async () => {
  const { host, state } = fakeWorker()
  const view = await mount(panel, { host })
  await view.press({ text: 'New secret' })
  await view.type({ label: 'Key' }, 'OPENAI_API_KEY')
  await view.type({ label: 'Value' }, 'sk-test')
  await view.toggle({ label: 'Inject into agent launches' })
  await view.press({ text: 'Add secret' })

  assert.deepEqual(state.saved, [
    { key: 'OPENAI_API_KEY', source: 'value', inject: true, scope: 'global', note: '', value: 'sk-test' }
  ])
  assert.ok(view.find({ text: 'Saved OPENAI_API_KEY.' }))
  assert.ok(view.find({ text: 'OPENAI_API_KEY' }))
  assert.equal(view.find({ label: 'Key' }), null, 'form closed')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel: reveals on demand and hides again', async () => {
  const { host } = fakeWorker([TOKEN])
  const view = await mount(panel, { host })
  assert.ok(!JSON.stringify(view.tree()).includes('ghp_secret'))
  await view.press({ testId: 'reveal-s1' })
  assert.ok(JSON.stringify(view.tree()).includes('ghp_secret'))
  await view.press({ testId: 'hide-s1' })
  assert.ok(!JSON.stringify(view.tree()).includes('ghp_secret'))
  await view.unmount()
})

test('panel: hand-off shows the message for the agent', async () => {
  const { host } = fakeWorker([TOKEN])
  const view = await mount(panel, { host })
  await view.press({ testId: 'handoff-s1' })
  assert.ok(view.find({ text: /Hand-off ready: GITHUB_TOKEN/ }) ?? view.find({ label: /Hand-off ready/ }))
  assert.ok(JSON.stringify(view.tree()).includes('$(cat'))
  await view.unmount()
})

test('panel: delete asks for confirmation first', async () => {
  const { host, state } = fakeWorker([TOKEN])
  const view = await mount(panel, { host })
  await view.press({ testId: 'delete-s1' })
  assert.deepEqual(state.removed, [])
  await view.press({ testId: 'confirm-s1' })
  assert.deepEqual(state.removed, ['s1'])
  assert.ok(view.find({ label: 'No secrets yet' }))
  await view.unmount()
})

test('panel: warns when the OS keyring is unavailable', async () => {
  const { host } = fakeWorker([], 'unavailable')
  const view = await mount(panel, { host })
  assert.ok(view.summary().some((line) => /OS keyring unavailable/.test(line)))
  await view.unmount()
})

test('panel: Agents tab previews and installs each agent’s hooks', async () => {
  const installed = { claude: false, devin: false }
  const agent = (id: 'claude' | 'devin', settingsPath: string) => ({
    agent: id,
    label: id === 'claude' ? 'Claude Code' : 'Devin',
    installed: installed[id],
    settingsPath,
    preview: '{"hooks":{"PreToolUse":[]}}'
  })
  const host = mockHost({
    requests: {
      'vault.list': () => ({ secrets: [], handoffs: [], protection: 'os-keyring', defaults: { inject: false } }),
      'vault.integration': () => ({
        bridgeEnabled: true,
        listening: true,
        scriptPath: '/home/me/.local/share/orca-vault/orca-vault-hook.mjs',
        socketPath: '/run/user/1000/orca-vault/agent.sock',
        agents: [agent('claude', '/home/me/.claude/settings.json'), agent('devin', '/home/me/.config/devin/config.json')]
      }),
      'vault.installHooks': (input) => {
        installed[input.agent] = true
        return { message: `Installed Vault hooks for ${input.agent}.` }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Vault sections' }, 'agents')
  await view.settled()
  assert.ok(view.find({ label: 'Entries Install adds to settings.json' }), 'Claude preview shown before install')
  assert.ok(view.find({ label: 'Entries Install adds to config.json' }), 'Devin preview shown before install')
  assert.ok(view.summary().some((line) => line.includes('No chat agent covered yet')))
  await view.press({ testId: 'install-devin' })
  assert.ok(view.find({ text: /Installed Vault hooks for devin/ }))
  assert.equal(installed.claude, false, 'only the pressed agent is installed')
  assert.equal(view.find({ label: 'Entries Install adds to config.json' }), null)
  assert.ok(view.summary().some((line) => line.includes('Covered: Devin')))
  assert.ok(view.find({ testId: 'remove-devin' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
