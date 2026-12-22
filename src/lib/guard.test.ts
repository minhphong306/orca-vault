import { assert, test } from 'orca/testing'
import { checkToolCall, type GuardContext } from './guard.ts'

const HANDOFF = '/run/user/1000/orca-vault-handoffs/GITHUB_TOKEN-0123456789abcdef.secret'
const ctx: GuardContext = { injectedKeys: ['GITHUB_TOKEN', 'OPENAI_API_KEY'], handoffPaths: [HANDOFF] }
const bash = (command: string) => checkToolCall({ command }, ctx)

test('guard: lets ordinary commands through', () => {
  for (const command of [
    'git status',
    'npm test',
    'gh pr list',
    'env FOO=1 npm test',
    'test -n "$GITHUB_TOKEN" && echo set',
    'echo hello',
    'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user'
  ]) {
    assert.equal(bash(command), null, command)
  }
})

test('guard: allows reading a hand-off through command substitution', () => {
  assert.equal(bash(`GITHUB_TOKEN="$(cat '${HANDOFF}')" gh api user`), null)
  assert.equal(bash(`export GITHUB_TOKEN="$(< "${HANDOFF}")"`), null)
  assert.equal(bash(`T=$(cat ${HANDOFF}) ./deploy.sh`), null)
})

test('guard: refuses printing a hand-off file', () => {
  assert.match(bash(`cat '${HANDOFF}'`) ?? '', /hand-off file/)
  assert.match(bash(`head -c 100 ${HANDOFF}`) ?? '', /hand-off file/)
  assert.match(bash(`T="$(cat '${HANDOFF}')"; cat ${HANDOFF}`) ?? '', /hand-off file/)
})

test('guard: refuses file tools on a hand-off file', () => {
  assert.match(checkToolCall({ file_path: HANDOFF }, ctx) ?? '', /file tool/)
})

test('guard: refuses environment dumps and printing injected keys', () => {
  for (const command of ['env', 'printenv', 'env | grep TOKEN', 'set', 'export -p', 'cat /proc/self/environ']) {
    assert.match(bash(command) ?? '', /dumping the environment/, command)
  }
  assert.match(bash('echo $GITHUB_TOKEN') ?? '', /print GITHUB_TOKEN/)
  assert.match(bash('printf "%s" "${OPENAI_API_KEY}"') ?? '', /print OPENAI_API_KEY/)
  assert.match(bash('printenv GITHUB_TOKEN') ?? '', /print GITHUB_TOKEN/)
})

test('guard: env checks only apply when something is injected', () => {
  assert.equal(checkToolCall({ command: 'printenv' }, { injectedKeys: [], handoffPaths: [] }), null)
})

test('guard: ignores inputs without commands or paths', () => {
  assert.equal(checkToolCall(null, ctx), null)
  assert.equal(checkToolCall('printenv', ctx), null)
  assert.equal(checkToolCall({ pattern: 'TOKEN' }, ctx), null)
})

test('guard: refuses calling the bridge directly, but not Vault’s own Devin prefix', () => {
  const context = { injectedKeys: [], handoffPaths: [], socketPath: '/run/user/1/orca-vault/agent.sock' }
  const prefix = 'eval "$(node /d/orca-vault-hook.mjs env --agent devin --socket /run/user/1/orca-vault/agent.sock)"; '
  assert.match(checkToolCall({ command: 'node ~/.local/share/orca-vault/orca-vault-hook.mjs env --socket x' }, context) ?? '', /directly/)
  assert.match(checkToolCall({ command: "echo '{\"op\":\"env\"}' | nc -U /run/user/1/orca-vault/agent.sock" }, context) ?? '', /directly/)
  assert.equal(checkToolCall({ command: `${prefix}git status` }, context), null)
  assert.match(checkToolCall({ command: `${prefix}node /d/orca-vault-hook.mjs env` }, context) ?? '', /directly/)
  assert.equal(checkToolCall({ command: 'grep -rn orca-vault-hook src' }, context), null, 'mentioning it is fine')
})
