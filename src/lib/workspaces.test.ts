import { assert, test } from 'orca/testing'
import { WorkspaceIndex } from './workspaces.ts'

const ROWS = [
  { id: 'identity:wt2:local:repo', path: '/home/me/code/repo' },
  { id: 'identity:wt2:local:feature', path: '/home/me/orca/workspaces/repo/feature/' },
  { id: 'identity:wt2:local:nested', path: '/home/me/code/repo/packages/app' }
]

function index(rows = ROWS) {
  let calls = 0
  let now = 0
  const workspaces = new WorkspaceIndex(
    async () => {
      calls++
      return rows
    },
    () => now
  )
  return { workspaces, calls: () => calls, tick: (ms: number) => (now += ms) }
}

test('workspaces: maps every id form to the workspace.list id', async () => {
  const { workspaces } = index()
  assert.equal(await workspaces.canonical('identity:wt2:local:repo'), 'identity:wt2:local:repo')
  assert.equal(await workspaces.canonical('3b55bc16::/home/me/orca/workspaces/repo/feature'), 'identity:wt2:local:feature')
  assert.equal(await workspaces.canonical('/home/me/code/repo/src'), 'identity:wt2:local:repo')
  assert.equal(await workspaces.canonical(null), null)
})

test('workspaces: the deepest containing workspace wins, siblings do not match', async () => {
  const { workspaces } = index()
  assert.equal(await workspaces.forPath('/home/me/code/repo/packages/app/src'), 'identity:wt2:local:nested')
  assert.equal(await workspaces.forPath('/home/me/code/repo-other'), null)
  assert.equal(await workspaces.forPath('/tmp'), null)
})

test('workspaces: caches the list and limits refreshes on misses', async () => {
  const { workspaces, calls, tick } = index()
  await workspaces.forPath('/home/me/code/repo')
  await workspaces.forPath('/home/me/code/repo/x')
  assert.equal(calls(), 1)
  await workspaces.forPath('/tmp') // a miss right after loading: no second call
  assert.equal(calls(), 1)
  tick(6000)
  await workspaces.forPath('/tmp') // a miss later: one early refresh
  assert.equal(calls(), 2)
  tick(31_000)
  await workspaces.forPath('/home/me/code/repo') // stale: refresh
  assert.equal(calls(), 3)
})
