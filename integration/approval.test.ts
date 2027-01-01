import { resolveWork } from '../pi-subagents/src/work-refs.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { join } from 'node:path'
import { readdirSync } from 'node:fs'
import { makeDetail, storeDir } from '../pi-todo-list/src/common/storage.ts'
import { publishGroup, registerSource, workRef } from '../pi-todo-list/src/work-refs.ts'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { home, harness, sample } from './harness.ts'
import planMode from '../pi-plan-mode/src/index.ts'
import todo from '../pi-todo-list/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'

const read = async (a, opts = {}) => {
  const result = await a.tool(opts.id || opts.ref ? 'todo_get' : 'todo_list', opts)
  const model = JSON.parse(result.content[0].text)
  const { details } = result
  assert.equal(model.version, details.version)
  assert.equal(model.detailText, details.workText ?? details.detailText)
  assert.equal(model.write, undefined)
  assert.equal(model.listId, undefined)
  const summary = (t) => [t.id, t.status, t.title]
  assert.deepEqual(model.items?.map(summary), details.items?.map(summary))
  for (const row of model.items ?? []) {
    assert.equal(row.ref, undefined)
    assert.equal(row.refs, undefined)
    assert.equal(row.selfRef, undefined)
    assert.equal(row.sources, undefined)
    assert.equal(row.participants, undefined)
    assert.equal(row.evidence, undefined)
  }
  if (details.item) {
    assert.equal(model.item.selfRef, details.item.ref)
    assert.deepEqual(summary(model.item), summary(details.item))
    const sources = rows => rows?.map(({ ref, changed }) => [ref, changed])
    assert.deepEqual(sources(model.item.sources), sources(details.item.refs))
    for (const source of model.item.sources ?? []) {
      assert.equal(source.version, undefined)
      assert.equal(source.changedSections, undefined)
      if (source.changed) assert.ok(!model.item.warnings?.includes('Changed ' + source.ref))
    }
    assert.equal(model.item.detail?.file, undefined)
    assert.equal(model.item.detail?.hash, undefined)
    const all = !opts.ref && opts.section === 'all'
    assert.equal(model.item.evidence?.text, all ? details.item.evidence?.text : undefined)
  }
  return details
}
const write = async (a, name, changes, version?) => {
  const result = await a.tool(name, { changes, ...(version !== undefined && { version }) })
  const model = JSON.parse(result.content[0].text)
  assert.equal(model.ok, true)
  assert.equal(model.version, result.details.version)
  const field = name === 'todo_edit' ? 'op' : 'status'
  assert.deepEqual(model.applied.map(row => row[field]), changes.map(row => row[field]))
  return model
}
const create = async (a, tasks) => {
  const result = await a.tool('todo_create', { tasks })
  const model = JSON.parse(result.content[0].text)
  assert.equal(model.ok, true)
  assert.equal(model.version, result.details.version)
  assert.equal(model.applied.length, tasks.length)
  return model
}
const edit = (a, changes, version?) => write(a, 'todo_edit', changes, version)
const status = (a, changes, version?) => write(a, 'todo_status', changes, version)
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
  await create(a, [{ id: 'M', title: '原有记录', detail: { constraints: ['独立详情'] } }])
  const before = await read(a)
  const published = []
  a.events.on('work:changed', event => published.push(event))
  await a.command('plan', 'start')
  await a.tool('plan_write', sample)
  await a.command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.ok(!a.tools.has('todo_delegate'))
  await a.command('plan', 'implement')
  assert.equal(a.plan().status, 'running')
  assert.deepEqual(await read(a), before)
  await a.command('plan', 'revise')
  await a.tool('plan_write', {
    status: 'ready', baseDraft: a.plan().draftId, body: a.plan().body.replace('并发10', '并发5'),
  })
  await a.command('plan', 'approve')
  assert.equal(a.plan().body, sample.body.replace('并发10', '并发5'))
  await a.command('plan', 'exit')
  assert.deepEqual(published, [])
  for (const e of a.sm.getBranch().filter(e => e.customType === 'pw:plan:v2')) {
    assert.equal(e.data['work:index:v1'], undefined)
    assert.equal(e.data.value.tasks, undefined)
  }
  assert.deepEqual(await read(a), before)
  assert.deepEqual(a.errors(), [])
})

test('a real fork keeps local details but isolates list progress, tree follows the active branch', async () => {
  const sm = SessionManager.create(home, home)
  sm.appendMessage({ role: 'user', content: 'begin', timestamp: Date.now() })
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ready' }], timestamp: Date.now() })
  const a = await harness([todo], sm)
  await create(a, [{ id: 'T1', title: 'A', detail: { constraints: ['独有标记1'] } }])
  const branch = sm.getLeafId()
  await status(a, [{ status: 'in_progress', id: 'T1' }])
  const started = sm.getLeafId(),
    original = await read(a)
  const b = await harness([todo], SessionManager.forkFrom(sm.getSessionFile(), home, home))
  const copied = await read(b)
  assert.notEqual(copied.listId, original.listId)
  assert.notEqual(copied.items[0].detail.file, original.items[0].detail.file)
  assert.match((await read(b, { id: 'T1', section: 'all' })).detailText, /独有标记1/)
  sm.branch(branch)
  await a.fire('session_tree', { oldLeafId: started, newLeafId: branch })
  assert.equal((await read(a)).items[0].status, 'pending')
  sm.branch(started)
  await a.fire('session_tree', { oldLeafId: branch, newLeafId: started })
  assert.equal((await read(a)).items[0].status, 'in_progress')
  assert.equal((await read(await harness([todo]))).listId, null)
})

// Independent publisher exercises Todo's public work index without a Plan dependency.
async function withSources() {
  let api
  const a = await harness([pi => {
    api = pi
    registerSource(pi, 'fixture')
  }, todo])
  const group = 'fixture:source'
  const publish = (suggestion = '独有标记2', acceptance = '独有标记3', removeSecond = false) => {
    const items = [
      { id: 'T1', title: '令牌', constraints: ['兼容现存 API'], detail: makeDetail(a.ctx, { constraints: ['独有标记1'] }) },
      { id: 'T2', title: '兄弟', detail: makeDetail(a.ctx, { suggestions: [suggestion], acceptance: ['本地验证'] }) },
      { id: 'T3', title: '登录接口', detail: makeDetail(a.ctx, { acceptance: [acceptance] }) },
    ]
    publishGroup(api, a.ctx, group, items.filter(t => !(removeSecond && t.id === 'T2')).map(t => ({ ...t, revision: 1 })))
  }
  publish()
  return { a, publish, refs: ['T1', 'T2', 'T3'].map(id => workRef(group, id)) }
}

test('a shared source is readable by ref only while linked on the active branch', async () => {
  const { a, refs: [one, two] } = await withSources()
  await create(a, [{ id: 'A', title: '准备材料' }])
  const unlinkedLeaf = a.sm.getLeafId()
  const query = { ref: one, section: 'constraints' }
  await assert.rejects(read(a, query), /[Uu]nlinked/)
  await create(a, [
    { id: 'B', title: '第一次检查', refs: [one] },
    { id: 'C', title: '第二次检查', refs: [one] },
  ])
  const linkedLeaf = a.sm.getLeafId()
  const source = await read(a, query)
  assert.equal(source.item, undefined)
  assert.match(source.workText, /兼容现存 API/)
  assert.match(source.workText, /独有标记1/)
  assert.doesNotMatch(source.workText, /独有标记2/)
  await assert.rejects(read(a, { ...query, id: 'A' }), /[Uu]nlinked/)
  await assert.rejects(read(a, { ref: two }), /[Uu]nlinked/)
  a.sm.branch(unlinkedLeaf)
  await a.fire('session_tree', { oldLeafId: linkedLeaf, newLeafId: unlinkedLeaf })
  await assert.rejects(read(a, query), /[Uu]nlinked/)
  a.sm.branch(linkedLeaf)
  await a.fire('session_tree', { oldLeafId: unlinkedLeaf, newLeafId: linkedLeaf })
  assert.equal((await read(a, query)).workText, source.workText)
})

test('one independent goal follows two sources and preserves evidence and downstream state', async () => {
  const { a, publish, refs: [, two, three] } = await withSources()
  assert.equal((await read(a)).listId, null)
  await create(a, [
    { id: 'W1', title: '联调', refs: [two, three], detail: { constraints: ['仅本次联调'] } },
    { id: 'W2', title: '整理结果', dependsOn: ['W1'] },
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
  await status(
    a,
    [
      { status: 'completed', id: 'W1', evidence: '首次联调通过' },
      { status: 'completed', id: 'W2' },
    ],
    before.version,
  )
  const done = await read(a)
  const evidence = done.items[0].evidence
  assert.equal(evidence.versions, undefined)
  assert.equal((await read(a, { id: 'W1', section: 'all' })).item.evidence.text, '首次联调通过')
  const offline = await harness([todo], a.sm)
  assert.doesNotMatch((await read(offline, query)).workText, /新建议/)
  assert.equal((await read(offline)).items[0].refs[0].offline, true)
  publish('新建议')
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
  assert.equal(w.refs[0].changed, true)
  assert.equal(w.refs[1].changed, undefined)
  assert.notEqual(w.refs[0].version, linked[0].version)
  assert.equal(w.refs[1].version, linked[1].version)
  assert.match((await read(a, query)).workText, /新建议/)
  await status(
    a,
    [{ status: 'completed', id: 'W1', evidence: '已核对新建议' }],
    after.version,
  )
  const verified = (await read(a, { id: 'W1', section: 'all' })).item.evidence
  assert.equal(verified.text, '已核对新建议')
  assert.equal(verified.supplements, undefined)
  publish('新建议', '独有标记3', true)
  await assert.rejects(read(a, query), (e) => {
    assert.equal(e.message.split('\n')[0], removed(two).message)
    assert.match(e.message, /todo_get/)
    return true
  })
  assert.equal((await read(a)).items[0].status, 'completed')
  assert.deepEqual(a.errors(), [])
})

test('a broken status widget cannot interrupt a write or launch, failed dispatch allows a retry', async () => {
  const a = await harness([planMode])
  a.ctx.ui.setStatus = () => { throw Error('No status widget') }
  await a.command('plan', 'start')
  await a.tool('plan_write', sample)
  assert.equal(a.plan().status, 'ready')
  await a.command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.deepEqual(a.errors(), [])
  const send = a.runtime.sendMessage
  a.runtime.sendMessage = () => { throw Error('Dispatch failed') }
  await a.command('plan', 'implement')
  assert.equal(a.plan().status, 'saved')
  assert.match(a.errors().at(-1).text, /未能发送启动请求/)
  await assert.rejects(a.tool('write'), /Tool denied/)
  a.runtime.sendMessage = send
  await a.command('plan', 'implement')
  assert.equal(a.plan().status, 'running')
  assert.equal(a.sm.getBranch().filter(e => e.customType === 'pw:plan:action:v2').length, 1)
})

test('a failed approval append leaves the document ready and unpublished', async () => {
  const a = await harness([planMode])
  await a.command('plan', 'start')
  await a.tool('plan_write', sample)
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
  assert.equal(attempts[0]['work:index:v1'], undefined)
  assert.equal(a.sm.getLeafId(), leaf)
  assert.equal(a.plan().status, 'ready')
  assert.equal(a.plan().body, sample.body)
  await a.command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.equal(a.plan().body, sample.body)
})

test('source changes warn without blocking completion, invalid operations still roll back the whole batch', async () => {
  const { a, publish, refs: [one, two, three] } = await withSources()
  const { version } = await create(a, [
    { id: 'A', title: '准备', detail: { acceptance: ['原始条件'] } },
    { id: 'B', title: '桌面端联调', refs: [one, two, three], dependsOn: ['A'] },
    { id: 'C', title: '下游', dependsOn: ['B'] },
  ])
  const detail = (id) => read(a, { id, section: 'all' })
  const original = await detail('A')
  publish('优先复用', '移动端补充验收')
  const before = await read(a)
  assert.equal(before.version, version)
  const [unchanged, second, third] = (await detail('B')).item.refs
  assert.equal(unchanged.changed, undefined)
  assert.equal(second.changed, true)
  assert.equal(third.changed, true)
  assert.match((await read(a, { id: 'B', ref: two, section: 'suggestions' })).workText, /优先复用/)
  assert.match((await read(a, { id: 'B', ref: three, section: 'acceptance' })).workText, /移动端补充验收/)
  const edits = [{ op: 'patch', id: 'A', detail: { acceptance: ['原始条件', '本批条件'] } }]
  const dir = storeDir(a.sm.getSessionId())
  const filesBefore = readdirSync(dir).sort()
  await assert.rejects(edit(a, edits, version - 1), /Stale version/)
  await assert.rejects(edit(a, [...edits, { op: 'remove', id: 'missing' }], version), /Unknown task/)
  assert.deepEqual(await read(a), before)
  assert.deepEqual(await detail('A'), original)
  assert.deepEqual(readdirSync(dir).sort(), filesBefore)

  const edited = await edit(a, edits, version)
  assert.equal(edited.version, version + 1)
  const batch = [
    { status: 'completed', id: 'A', evidence: '准备就绪' },
    { status: 'completed', id: 'B' },
    { status: 'in_progress', id: 'C' },
  ]
  const afterEdit = await read(a)
  await assert.rejects(status(a, batch, version), /Stale version/)
  await assert.rejects(status(a, [...batch, { status: 'in_progress', id: 'missing' }], edited.version), /Unknown task/)
  assert.deepEqual(await read(a), afterEdit)
  assert.equal((await detail('A')).item.evidence, undefined)
  const receipt = await status(a, batch, edited.version)
  assert.equal(receipt.version, edited.version + 1)
  assert.deepEqual(receipt.applied.map((row) => row.id), ['A', 'B', 'C'])
  assert.deepEqual((await read(a)).items.map((item) => item.status), ['completed', 'completed', 'in_progress'])
  assert.equal((await detail('A')).detailText.match(/本批条件/g)?.length, 1)
  assert.equal((await detail('A')).item.evidence.text, '准备就绪')
  assert.equal((await detail('B')).item.evidence, undefined)
  assert.ok(receipt.warnings.includes('Changed ' + two))
  assert.ok(receipt.warnings.includes('Changed ' + three))
  const summary = JSON.parse((await a.tool('todo_list')).content[0].text)
  assert.equal(summary.items[1].warningCount, 2)
  assert.doesNotMatch(JSON.stringify(summary), /优先复用|准备就绪|本批条件|work:/)
  assert.deepEqual(a.errors(), [])
})

test('reusing display IDs cannot redirect standing refs across deletion or tree changes', async () => {
  const a = await harness([todo])
  await create(a, [{ title: 'common' }])
  const branch = a.sm.getLeafId()
  await create(a, [{ title: 'first branch' }])
  const [common, first] = (await read(a)).items
  const firstLeaf = a.sm.getLeafId()
  a.sm.branch(branch)
  await a.fire('session_tree', { oldLeafId: firstLeaf, newLeafId: branch })
  await create(a, [{ title: 'second branch' }])
  const second = (await read(a)).items
  assert.equal(common.ref, second[0].ref)
  assert.equal(first.id, second[1].id)
  assert.notEqual(first.ref, second[1].ref)
  assert.throws(() => resolveWork(a.ctx, first.ref), removed(first.ref))
  const changes = []
  a.events.on('work:changed', (e) => changes.push(...e.refs))
  await edit(a, [{ op: 'remove', id: second[1].id }], (await read(a)).version)
  await create(a, [{ id: second[1].id, title: 'replacement' }])
  const replacement = (await read(a)).items[1]
  assert.notEqual(second[1].ref, replacement.ref)
  assert.ok(changes.includes(second[1].ref) && changes.includes(replacement.ref))
  assert.throws(() => resolveWork(a.ctx, second[1].ref), removed(second[1].ref))
})

test('legacy structured Plan state and mode notes do not activate the document workflow', async () => {
  const sm = SessionManager.inMemory(home)
  const owner = sm.getSessionId()
  sm.appendCustomEntry('pw:plan:v1', { pw: 1, owner, value: {
    owner, status: 'ready', title: '旧版', body: '旧版正文', tasks: [{ id: 'T1', title: '旧版任务' }],
  } })
  sm.appendCustomMessageEntry('pw:mode:v1', 'Planning only.', false, {})
  const a = await harness([planMode, todo], sm)
  assert.equal(a.plan(), undefined)
  assert.deepEqual(await a.fire('tool_call', { toolName: 'write' }), [])
  await assert.rejects(a.tool('plan_read'), /unavailable/)
  await a.command('plan', 'start')
  assert.equal((await a.fire('before_agent_start'))[0].message.customType, 'pw:mode:v2')
  await a.tool('plan_write', sample)
  assert.equal(a.plan().body, sample.body)
  assert.doesNotMatch(JSON.stringify(a.plan()), /旧版/)
  await a.command('plan', 'approve')
  await a.command('plan', 'implement')
  assert.equal((await read(a)).listId, null)
})
