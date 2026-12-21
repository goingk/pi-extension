import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { home, harness, sample } from './harness.ts'
import planMode from '../pi-plan-mode/src/index.ts'
import todo from '../pi-todo-list/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'

const read = async (a, opts = {}) => (await a.tool('todo_read', opts)).details
const update = (a, changes, version?) => a.tool('todo_update', { version, changes })
async function launch(sm?) {
  const a = await harness([planMode, todo, questionnaire], sm)
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  await a.command('todo', 'import')
  assert.deepEqual(a.errors(), [])
  assert.equal(a.plan().status, 'running')
  return a
}
test('approved top level stays fixed, task decomposition inherits constraints, dependencies and acceptance', async () => {
  const a = await launch()
  const { version, listId } = await read(a)
  await a.command('plan', 'implement')
  assert.equal((await read(a)).listId, listId)
  await assert.rejects(read(a, { detail: true }), /指定任务/)
  await assert.rejects(update(a, [{ op: 'add', title: '外部需求' }], version), /顶层/)
  await assert.rejects(update(a, [{ op: 'update', id: 'T1', dependsOn: ['T2'] }], version), /修订/)
  await assert.rejects(update(a, [{ op: 'cancel', id: 'T1' }]), /修订/)
  await update(a, [
    { op: 'add', id: 'T3a', title: '内部检查', parentId: 'T3', detail: { acceptance: ['子检查'] } },
  ])
  const child = await read(a, { id: 'T3a' })
  assert.equal(child.item.parents[0].id, 'T3')
  assert.equal(child.item.approvalId, a.plan().approvalId)
  assert.equal(child.item.parents[0].detail.counts.constraints, 1)
  assert.doesNotMatch(JSON.stringify(child), /子检查|独有标记/)
  await assert.rejects(update(a, [{ op: 'start', id: 'T3a' }]), /依赖/)
  await assert.rejects(update(a, [{ op: 'update', id: 'T3a', parentId: null }], child.version), /移出/)
  await assert.rejects(update(a, [{ op: 'update', id: 'T3a', parentId: 'T2' }], child.version), /移出/)
  await update(a, [{ op: 'complete', id: 'T1', evidence: '验证通过' }])
  await assert.rejects(update(a, [{ op: 'complete', id: 'T3', evidence: '不可提前通过' }]), /子任务/)
  await update(a, [{ op: 'complete', id: 'T3a' }])
  await assert.rejects(update(a, [{ op: 'complete', id: 'T3' }]), /证据/)
  await update(a, [{ op: 'complete', id: 'T3', evidence: '独立复核' }])
  assert.equal((await read(a, { id: 'T3' })).item.status, 'completed')
})
test('only approved changes steer a live worker; late replies and outdated evidence do not complete the new version', async () => {
  const a = await launch()
  const sent = []
  a.mock('list', () => ({ agents: [] }))
  a.mock('spawn', () => ({ id: 'w1' }))
  a.mock('get', () => ({ agent: { id: 'w1', status: 'running' } }))
  a.mock('steer', (x) => sent.push(x))
  await a.tool('todo_delegate', { id: 'T1' })
  const old = await read(a)
  await a.command('plan', 'revise')
  await a.tool('plan_submit', { decisions: [{ id: 'D1', text: '并发1001' }], status: 'ready' })
  assert.equal(sent.length, 0)
  assert.match(a.plan().changes.join('\n'), /验收细节/)
  await a.command('plan', 'approve')
  assert.deepEqual(a.errors(), [])
  assert.equal(sent.length, 1)
  assert.doesNotMatch(JSON.stringify(sent), /独有标记|并发1001/)
  const newList = await read(a)
  assert.equal(newList.listId, old.listId)
  assert.equal(newList.items[0].reverify, true)
  assert.equal(newList.items[2].detail.revision, 2)
  assert.equal(newList.items[1].detail.revision, 1)
  assert.match((await read(a, { id: 'T3', section: 'constraints' })).detailText, /并发1001/)
  a.events.emit('subagents:completed', { id: 'w1', status: 'completed' })
  const returned = await read(a, { id: 'T1' })
  assert.equal(returned.item.report.ok, false)
  assert.equal(returned.item.agentId, undefined)
  assert.notEqual(returned.item.status, 'completed')
  const proof = [{ op: 'complete', id: 'T1', evidence: '实测通过' }]
  await assert.rejects(update(a, proof, old.version), /版本/)
  await assert.rejects(update(a, proof), /版本/)
  await update(a, proof, returned.version)
  assert.equal((await read(a, { id: 'T1' })).item.status, 'completed')
})
test('real fork isolates list ids and old bindings and /tree recovers its own progress', async () => {
  const sm = SessionManager.create(home, home)
  sm.appendMessage({ role: 'user', content: '原会话', timestamp: Date.now() })
  const a = await launch(sm)
  const branch = sm.getLeafId()
  await update(a, [{ op: 'assign', id: 'T1', agentId: 'previous' }])
  const assigned = sm.getLeafId(),
    original = await read(a)
  const fork = SessionManager.forkFrom(sm.getSessionFile(), home, home)
  const b = await harness([planMode, todo], fork)
  const copied = await read(b)
  assert.notEqual(copied.listId, original.listId)
  assert.equal(copied.items[0].agentId, undefined)
  assert.equal(copied.items[0].takeover, true)
  assert.notEqual(copied.items[0].detail.file, original.items[0].detail.file)
  assert.match((await read(b, { id: 'T1', detail: true })).detailText, /独有标记1/)
  sm.branch(branch)
  await a.fire('session_tree', { oldLeafId: assigned, newLeafId: branch })
  assert.equal((await read(a)).items[0].status, 'pending')
  sm.branch(assigned)
  await a.fire('session_tree', { oldLeafId: branch, newLeafId: assigned })
  assert.equal((await read(a)).items[0].agentId, 'previous')
  const blank = await harness([planMode, todo])
  assert.equal(blank.plan(), undefined)
  assert.equal((await read(blank)).listId, null)
})
function fakeWorker(a) {
  const sent = []
  a.mock('list', () => ({ agents: [] }))
  a.mock('spawn', () => ({ id: 'child' }))
  a.mock('get', () => ({ agent: { id: 'child', status: 'running' } }))
  a.mock('steer', (x) => sent.push(x.message))
  return sent
}
test('a prerequisite edit suspends downstream work and rejects reused evidence', async () => {
  const a = await launch(),
    sent = fakeWorker(a)
  const initial = { id: 'T1', op: 'complete', evidence: '旧测试证据' }
  await update(a, [initial])
  await a.tool('todo_delegate', { id: 'T3' })
  await a.command('plan', 'revise')
  await a.tool('plan_submit', {
    status: 'ready',
    baseDraft: a.plan().draftId,
    tasks: [{ id: 'T1', detailPatch: [{ op: 'add', section: 'constraints', text: '前置变动' }] }],
  })
  await a.command('plan', 'approve')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /暂停/)
  assert.doesNotMatch(sent[0], /前置变动|独有标记/)
  a.events.emit('subagents:completed', { id: 'child', status: 'completed' })
  const task = (await read(a, { id: 'T3' })).item
  assert.equal(task.report.ok, false)
  assert.equal(task.reverify, true)
  await assert.rejects(update(a, [initial], (await read(a)).version), /旧验收证据/)
  await update(a, [{ ...initial, evidence: '新版独立测试通过' }], (await read(a)).version)
})
test('subtask edits steer workers and require proof, global rules are available via an opt-in file', async () => {
  const a = await launch(),
    sent = fakeWorker(a)
  await update(a, [
    { op: 'add', id: 'T1a', title: '内部测试', parentId: 'T1', detail: { acceptance: ['原验收'] } },
  ])
  await a.tool('todo_delegate', { id: 'T1a' })
  await update(
    a,
    [{ op: 'update', id: 'T1a', detail: { acceptance: ['新版验收'] } }],
    (await read(a)).version,
  )
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /原验收|新版验收/)
  await a.command('plan', 'revise')
  await a.tool('plan_submit', { status: 'ready', goal: '新的目标', constraints: ['全局要求更新'] })
  await a.command('plan', 'approve')
  assert.equal(sent.length, 2)
  const scope = JSON.parse(sent[1].slice(sent[1].indexOf('{'))).scopePath
  assert.doesNotMatch(sent[1], /新的目标|全局要求更新|新版验收/)
  assert.match(readFileSync(scope, 'utf8'), /全局要求更新/)
  a.events.emit('subagents:completed', { id: 'child', status: 'completed' })
  await assert.rejects(update(a, [{ op: 'complete', id: 'T1a' }]), /证据/)
})
test('after reload, a stale delegation is marked for takeover without automatic dispatch', async () => {
  const a = await launch()
  fakeWorker(a)
  await a.tool('todo_delegate', { id: 'T1' })
  await a.fire('session_shutdown', { reason: 'reload' })
  const b = await harness([planMode, todo], a.sm)
  const item = (await read(b, { id: 'T1' })).item
  assert.equal(item.takeover, true)
  assert.equal(item.agentId, undefined)
  assert.equal(b.messages.length, 0)
})
test('pi-fold classifies actual questionnaire outcomes', async () => {
  const output = join(home, 'fold-test.mjs')
  await build({
    entryPoints: ['node_modules/@notrico/pi-fold/src/modern-tools.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    tsconfigRaw: { compilerOptions: {} },
    outfile: output,
  })
  const { toolStatus } = await import(pathToFileURL(output).href)
  const a = await harness([questionnaire])
  const ask = () =>
    a.tool('ask_user_question', {
      questions: [{ header: '接口', question: '使用哪项？', options: [{ label: 'A' }, { label: 'B' }] }],
    })
  a.ctx.ui.select = async (_t, options) => options[0]
  assert.equal(toolStatus('ask_user_question', await ask()).status, 'answered')
  a.ctx.ui.select = async () => undefined
  assert.equal(toolStatus('ask_user_question', await ask()).status, 'cancelled')
  a.ctx.hasUI = false
  assert.equal(toolStatus('ask_user_question', await ask()).status, 'unavailable')
})
