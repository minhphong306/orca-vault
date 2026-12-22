// `orca plugin check` renders the panel once per scenario, each with the real worker on a fresh
// mock host seeded below. The values are fake.
import type { JsonValue } from 'orca'
import { defineCheck } from 'orca/testing'

const now = Date.now()
const secrets: JsonValue = {
  schemaVersion: 1,
  secrets: [
    { id: 'g1', key: 'GITHUB_TOKEN', source: 'value', inject: true, scope: 'global', note: 'Personal account', createdAt: now, updatedAt: now },
    { id: 'w1', key: 'GITHUB_TOKEN', source: 'value', inject: true, scope: 'workspace', workspaceId: 'ws-work', createdAt: now, updatedAt: now },
    { id: 'e1', key: 'OPENAI_API_KEY', source: 'env', ref: '${env:OPENAI_API_KEY}', inject: false, scope: 'global', createdAt: now, updatedAt: now }
  ]
}

export default defineCheck({
  fresh: { results: { 'secrets.protection': { status: 'os-keyring' } } },
  populated: {
    storage: { 'vault.secrets': secrets },
    secrets: { 'v:g1': 'ghp_example_personal', 'v:w1': 'ghp_example_work' },
    results: { 'secrets.protection': { status: 'os-keyring' } }
  },
  noKeyring: { results: { 'secrets.protection': { status: 'unavailable' } } }
})
