import { resolveWork } from '../pi-subagents/src/work-refs.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { join } from 'node:path'
import { readdirSync } from 'node:fs'
import { storeDir } from '../pi-todo-list/src/common/storage.ts'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { home, harness, sample } from './harness.ts'
import planMode from '../pi-plan-mode/src/index.ts'
import todo from '../pi-todo-list/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'

const read = async (a, opts = {}) => {
  const result = await a.tool('todo_read', opts)
  const model = JSON.parse(result.content[0].text)
  const { details } = result
  assert.equal(model.version, details.version)
  assert.equal(model.listId, details.listId)
  assert.equal(model.detailText, details.workText ?? details.detailText)
  if (opts.ref || !details.listId) {
    assert.equal(model.write, undefined)
  } else {
    assert.equal(model.write.tool, 'todo_update')
    assert.equal(model.write.example.version, details.version)
    if (model.item?.detail || model.items?.some(t => t.detail)) {
      assert.match(model.write.detail, /section.*itemId.*move_detail/)
    } else {
      assert.equal(model.write.detail, undefined)
    }
  }
  const summary = (t) => [t.id, t.status, (t.refs ?? []).map((r) => [r.ref, r.version, r.changedSections])]
  assert.deepEqual(model.items?.map(summary), details.items?.map(summary))
  for (const row of model.items ?? []) assert.equal(Object.hasOwn(row, 'ref'), false)
  if (details.item) {
    assert.equal(model.item.ref, details.item.ref)
    assert.deepEqual(summary(model.item), summary(details.item))
    const evidence = details.item.evidence
    assert.deepEqual(model.item.evidence, evidence && JSON.parse(JSON.stringify(evidence)))
  }
  return details
}
const update = async (a, changes, version?) => {
  const result = await a.tool('todo_update', { version, changes })
  const model = JSON.parse(result.content[0].text)
  assert.equal(model.ok, true)
  assert.equal(model.version, result.details.version)
  assert.deepEqual(model.applied.map((row) => row.op), changes.map((row) => row.op))
  return model
}
const removed = (ref) => ({ message: 'Work reference removed or outside this branch ' + ref })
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

test('approval, launch and revision leave the active manual list alone', async () => {
  const a = await harness([planMode, todo, questionnaire])
  await update(a, [{ op: 'add', id: 'M', title: '原有记录', detail: { constraints: ['独立详情'] } }])
  const before = await read(a)
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.ok(!a.tools.has('todo_delegate'))
  await a.command('plan', 'implement')
  assert.equal(a.plan().status, 'running')
  assert.deepEqual(await read(a), before)
  await a.command('plan', 'revise')
  await a.tool('plan_submit', {
    status: 'ready',
    baseDraft: a.plan().draftId,
    decisions: [{ id: 'D1', text: '并发5' }],
  })
  await a.command('plan', 'approve')
  await a.command('plan', 'exit')
  assert.deepEqual(await read(a), before)
  assert.deepEqual(a.errors(), [])
})

test('a real fork keeps local details but isolates list progress, tree follows the active branch', async () => {
  const sm = SessionManager.create(home, home)
  sm.appendMessage({ role: 'user', content: 'begin', timestamp: Date.now() })
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ready' }], timestamp: Date.now() })
  const a = await harness([todo], sm)
  await update(a, [{ op: 'add', id: 'T1', title: 'A', detail: { constraints: ['独有标记1'] } }])
  const branch = sm.getLeafId()
  await update(a, [{ op: 'start', id: 'T1' }])
  const started = sm.getLeafId(),
    original = await read(a)
  const b = await harness([todo], SessionManager.forkFrom(sm.getSessionFile(), home, home))
  const copied = await read(b)
  assert.notEqual(copied.listId, original.listId)
  assert.notEqual(copied.items[0].detail.file, original.items[0].detail.file)
  assert.match((await read(b, { id: 'T1', detail: true })).detailText, /独有标记1/)
  sm.branch(branch)
  await a.fire('session_tree', { oldLeafId: started, newLeafId: branch })
  assert.equal((await read(a)).items[0].status, 'pending')
  sm.branch(started)
  await a.fire('session_tree', { oldLeafId: branch, newLeafId: started })
  assert.equal((await read(a)).items[0].status, 'in_progress')
  assert.equal((await read(await harness([todo]))).listId, null)
})

test('one independent goal links T2 and T3, follows only approvals and preserves evidence and downstream state', async () => {
  const a = await harness([planMode, todo])
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  const index = JSON.parse((await a.tool('plan_read')).content[0].text)
  const [, two, three] = index.tasks.map((t) => t.ref)
  assert.ok(two && three)
  await a.command('plan', 'implement')
  assert.equal((await read(a)).listId, null)
  await update(a, [
    { op: 'add', id: 'W1', title: '联调', refs: [two, three], detail: { constraints: ['仅本次联调'] } },
    { op: 'add', id: 'W2', title: '整理结果', dependsOn: ['W1'] },
  ])
  const before = await read(a)
  assert.deepEqual(
    before.items.map((t) => t.id),
    ['W1', 'W2'],
  )
  assert.doesNotMatch(JSON.stringify(before), /仅本次联调|独有标记|并发10/)
  const linked = before.items[0].refs
  assert.deepEqual(
    linked.map((t) => [t.ref, t.offline]),
    [
      [two, false],
      [three, false],
    ],
  )
  assert.match((await read(a, { id: 'W1', section: 'constraints' })).detailText, /仅本次联调/)
  const query = { id: 'W1', ref: two, section: 'suggestions' }
  const section = await read(a, query)
  assert.match(section.workText, /独有标记2/)
  assert.doesNotMatch(section.workText, /独有标记3|本地验证/)
  await update(
    a,
    [
      { op: 'complete', id: 'W1', evidence: '首次联调通过' },
      { op: 'complete', id: 'W2' },
    ],
    before.version,
  )
  const done = await read(a)
  const evidence = done.items[0].evidence
  assert.equal(evidence.versions[two], linked[0].version)
  await a.command('plan', 'revise')
  await a.tool('plan_submit', {
    status: 'ready',
    baseDraft: a.plan().draftId,
    tasks: [
      { id: 'T2', detailPatch: [{ section: 'suggestions', op: 'add', text: '新建议' }] },
      { id: 'T4', title: '新增', details: { acceptance: ['单项测试'] } },
    ],
  })
  const offline = await harness([todo], a.sm)
  assert.doesNotMatch((await read(offline, query)).workText, /新建议/)
  assert.equal((await read(offline)).items[0].refs[0].offline, true)
  await a.command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  await a.command('plan', 'implement')
  assert.equal(a.plan().status, 'running')
  const after = await read(a)
  assert.deepEqual(
    after.items.map((t) => [t.id, t.status]),
    [
      ['W1', 'completed'],
      ['W2', 'completed'],
    ],
  )
  const w = after.items[0]
  assert.deepEqual(w.evidence, evidence)
  assert.deepEqual(w.refs[0].changedSections, ['suggestions'])
  assert.notEqual(w.refs[0].version, linked[0].version)
  assert.equal(w.refs[1].version, linked[1].version)
  assert.match((await read(a, query)).workText, /新建议/)
  await update(
    a,
    [{ op: 'complete', id: 'W1', evidence: '已核对新建议', verifiedVersions: { [two]: w.refs[0].version } }],
    after.version,
  )
  const verified = (await read(a, { id: 'W1', detail: true })).item.evidence
  assert.deepEqual(verified.versions, evidence.versions)
  assert.equal(verified.supplements[0].versions[two], w.refs[0].version)
  await a.command('plan', 'revise')
  await a.tool('plan_submit', {
    status: 'ready',
    baseDraft: a.plan().draftId,
    tasks: [{ id: 'T2', remove: true }],
  })
  await a.command('plan', 'approve')
  await a.command('plan', 'implement')
  await assert.rejects(read(a, query), removed(two))
  assert.equal((await read(a)).items[0].status, 'completed')
  assert.deepEqual(a.errors(), [])
})

test('approval and publication fail or succeed together for offline readers', async () => {
  const a = await harness([planMode])
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  const { ref } = JSON.parse((await a.tool('plan_read')).content[0].text).tasks[0]
  await a.command('plan', 'revise')
  await a.tool('plan_submit', { baseDraft: a.plan().draftId, status: 'ready', goal: 'Revised goal' })
  const leaf = a.sm.getLeafId()
  const append = a.sm.appendCustomEntry
  const attempts = []
  try {
    a.sm.appendCustomEntry = (key, record) => {
      attempts.push(record)
      throw Error('Simulated storage failure')
    }
    await a.command('plan', 'approve')
  } finally {
    a.sm.appendCustomEntry = append
  }
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].value.status, 'saved')
  assert.equal(attempts[0]['work:index:v1'][0].items[0].globalGoal, 'Revised goal')
  assert.equal(a.sm.getLeafId(), leaf)
  assert.equal(a.plan().status, 'ready')
  const offline = await harness([todo], a.sm)
  assert.equal(resolveWork(offline.ctx, ref).globalGoal, sample.goal)
  await a.command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.equal(resolveWork(offline.ctx, ref).globalGoal, 'Revised goal')
})

test('approved source changes require current reviews and a full atomic retry', async () => {
  const a = await harness([planMode, todo])
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  const index = JSON.parse((await a.tool('plan_read')).content[0].text)
  const [one, two, three] = index.tasks.map((t) => t.ref)
  await a.command('plan', 'implement')
  const { version } = await update(a, [
    { op: 'add', id: 'A', title: '准备', detail: { acceptance: ['原始条件'] } },
    { op: 'add', id: 'B', title: '桌面端联调', refs: [one, two, three], dependsOn: ['A'] },
    { op: 'add', id: 'C', title: '下游', dependsOn: ['B'] },
  ])
  const detail = (id) => read(a, { id, detail: true })
  const original = await detail('A')
  const initial = (await detail('B')).item.refs
  const revise = async (tasks) => {
    await a.command('plan', 'revise')
    await a.tool('plan_submit', { status: 'ready', baseDraft: a.plan().draftId, tasks })
    await a.command('plan', 'approve')
    assert.equal(a.plan().status, 'saved')
    await a.command('plan', 'implement')
    assert.equal(a.plan().status, 'running')
  }
  const suggestion = (text) => ({
    id: 'T2', detailPatch: [{ section: 'suggestions', op: 'add', text }],
  })
  await revise([
    suggestion('首次调整'),
    { id: 'T3', detailPatch: [{ section: 'acceptance', op: 'add', text: '移动端补充验收' }] },
  ])
  const batch = (fields = {}) => [
    { op: 'add_detail', id: 'A', section: 'acceptance', text: '本批条件' },
    { op: 'complete', id: 'A', evidence: '准备就绪' },
    { op: 'complete', id: 'B', evidence: '桌面端通过', ...fields },
    { op: 'start', id: 'C' },
  ]
  const conflict = async (fields = {}) => {
    const before = await read(a)
    const dir = storeDir(a.sm.getSessionId())
    const filesBefore = readdirSync(dir).sort()
    const [unchanged, second, third] = before.items[1].refs
    assert.equal(unchanged.version, initial[0].version)
    assert.notEqual(second.version, initial[1].version)
    assert.notEqual(third.version, initial[2].version)
    const expected = [
      { id: 'B', ref: two, version: second.version, sections: ['suggestions'] },
      { id: 'B', ref: three, version: third.version, sections: ['acceptance'] },
    ]
    let changes
    await assert.rejects(update(a, batch(fields), version), (err) => {
      assert.match(err.message, /^Review required /)
      changes = JSON.parse(err.message.slice('Review required '.length))
      assert.deepEqual(changes, expected)
      return true
    })
    assert.deepEqual(await read(a), before)
    assert.deepEqual(readdirSync(dir).sort(), filesBefore)
    assert.deepEqual(await detail('A'), original)
    assert.equal((await detail('B')).item.evidence, undefined)
    assert.deepEqual(before.items.map((item) => item.status), ['pending', 'pending', 'pending'])
    return changes
  }
  const [first, mobile] = await conflict()
  const verified = { ref: two, version: first.version, evidence: '首次调整已核对' }
  const excluded = { ref: three, version: mobile.version, reason: '变更仅适用于移动端' }
  await conflict({ reviews: [verified] })
  await conflict({ verifiedVersions: { [two]: initial[1].version, [three]: initial[2].version } })
  assert.match((await read(a, { id: 'B', ref: three, section: 'acceptance' })).workText, /移动端补充验收/)
  await revise([suggestion('再次调整')])
  const [latest, sameMobile] = await conflict({ reviews: [verified, excluded] })
  assert.notEqual(latest.version, first.version)
  assert.deepEqual(sameMobile, mobile)
  await conflict({ verifiedVersions: { [two]: first.version }, reviews: [excluded] })
  const source = await read(a, { id: 'B', ref: two, section: 'suggestions' })
  assert.match(source.workText, /首次调整[\s\S]*再次调整/)
  const reviews = [{ ref: two, version: latest.version, evidence: '两项调整均已验证' }, excluded]
  const receipt = await update(a, batch({ reviews }), version)
  assert.equal(receipt.version, version + 1)
  assert.deepEqual(receipt.applied.map((row) => row.id), ['A', 'A', 'B', 'C'])
  assert.deepEqual((await read(a)).items.map((item) => item.status), ['completed', 'completed', 'in_progress'])
  const prepared = await detail('A')
  assert.equal(prepared.detailText.match(/本批条件/g)?.length, 1)
  assert.equal(prepared.item.evidence.text, '准备就绪')
  const done = (await detail('B')).item
  assert.equal(done.evidence.text, '桌面端通过')
  assert.deepEqual(done.evidence.reviews, reviews)
  assert.deepEqual(done.evidence.versions, { [one]: initial[0].version, [two]: latest.version })
  assert.ok(done.refs.every((r) => r.changedSections === undefined))
  const summary = await a.tool('todo_read')
  assert.doesNotMatch(summary.content[0].text, /变更仅适用于移动端|两项调整均已验证|本批条件/)
  assert.doesNotMatch((receipt.warnings ?? []).join(' '), /Changed /)
  await update(a, [{ op: 'complete', id: 'B', evidence: '补充桌面端记录' }])
  const supplemented = (await detail('B')).item.evidence
  assert.deepEqual(supplemented.reviews, reviews)
  assert.deepEqual(supplemented.supplements[0].versions, done.evidence.versions)
  assert.deepEqual(a.errors(), [])
})

test('reusing display IDs cannot redirect standing refs across deletion, tree or a plan revision', async () => {
  const a = await harness([planMode, todo])
  await update(a, [{ op: 'add', title: 'common' }])
  const branch = a.sm.getLeafId()
  await update(a, [{ op: 'add', title: 'first branch' }])
  const [common, first] = (await read(a)).items
  const firstLeaf = a.sm.getLeafId()
  a.sm.branch(branch)
  await a.fire('session_tree', { oldLeafId: firstLeaf, newLeafId: branch })
  await update(a, [{ op: 'add', title: 'second branch' }])
  const second = (await read(a)).items
  assert.equal(common.ref, second[0].ref)
  assert.equal(first.id, second[1].id)
  assert.notEqual(first.ref, second[1].ref)
  assert.throws(() => resolveWork(a.ctx, first.ref), removed(first.ref))
  const changes = []
  a.events.on('work:changed', (e) => changes.push(...e.refs))
  await update(
    a,
    [
      { op: 'remove', id: second[1].id },
      { op: 'add', id: second[1].id, title: 'replacement' },
    ],
    (await read(a)).version,
  )
  const replacement = (await read(a)).items[1]
  assert.notEqual(second[1].ref, replacement.ref)
  assert.ok(changes.includes(second[1].ref) && changes.includes(replacement.ref))
  assert.throws(() => resolveWork(a.ctx, second[1].ref), removed(second[1].ref))
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  const refs = async () => JSON.parse((await a.tool('plan_read')).content[0].text).tasks.map((t) => t.ref)
  const original = await refs()
  await a.command('plan', 'revise')
  await a.tool('plan_submit', {
    baseDraft: a.plan().draftId,
    status: 'draft',
    tasks: [{ id: 'T3', remove: true }],
  })
  await a.tool('plan_submit', {
    baseDraft: a.plan().draftId,
    status: 'ready',
    tasks: [{ id: 'T3', title: '其他任务', details: { acceptance: ['验收'] } }],
  })
  assert.equal(resolveWork(a.ctx, original[2]).title, sample.tasks[2].title)
  await a.command('plan', 'approve')
  const current = await refs()
  assert.equal(current[0], original[0])
  assert.notEqual(current[2], original[2])
  assert.throws(() => resolveWork(a.ctx, original[2]), removed(original[2]))
  assert.equal(resolveWork(a.ctx, current[2]).title, '其他任务')
})
