import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { registerTools } from '../src/tools.ts'
import { ensureTodo } from '../src/core.ts'

test('SDK 参数转换前拒绝畸形版本、详情、结果和已移除的来源复核参数', async () => {
  const sm = SessionManager.inMemory(process.cwd())
  const ctx = { sessionManager: sm, hasUI: false }
  const tools: any[] = []
  const pi: any = {
    on() {}, events: { emit() {} }, registerTool(t: any) { tools.push(t) },
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  }
  registerTools(pi)
  const tool = tools.find(t => t.name === 'todo_update')
  const { name, description, parameters } = tool
  assert.ok(JSON.stringify({ name, description, parameters }).length <= 4033)
  const submit = async (changes: unknown[], version?: unknown) => {
    const raw = { changes, ...(version === undefined ? {} : { version }) }
    const args = validateToolArguments(tool, { type: 'toolCall', id: '0', name: tool.name, arguments: tool.prepareArguments(raw) })
    return tool.execute('0', args, undefined, undefined, ctx)
  }
  const add = { op: 'add', id: 'T', title: 'Example' }
  const complete = { op: 'complete', id: 'T', evidence: 'Before' }
  await submit([add, complete])
  await submit([{op:'reopen', id:'T'}, {op:'update', id:'T', goal:'New scope', parentId:null}], 1)
  const before = ensureTodo(pi, ctx)
  assert.equal(before.version, 2)
  assert.equal(before.active!.tasks[0].status, 'pending')
  assert.doesNotMatch(JSON.stringify(tool.parameters), /verifiedVersions|reviews|re-verification/)
  await assert.rejects(submit([{ ...complete, reviews: [{ ref: 'work:x', version: 'x', evidence: 'ok' }] }], 2),
    /Use complete with optional evidence/)
  for (const version of [true, 2.9, '2.9', '2', null, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(submit([{...complete, evidence:'New evidence'}], version), /Invalid version/)
  for (const value of [false, 1, null, { text: 'not a string' }]) {
    for (const change of [
      { ...complete, evidence: value },
      { ...complete, reviews: [{ ref: 'work:x', version: 'x', evidence: value }] },
      { ...complete, verifiedVersions: { ref: value } },
      { ...add, id: 'X', detail: { constraints: [value] } },
      { op: 'add_detail', id: 'T', section: 'constraints', text: value },
      { op: 'update', id: 'T', goal: value },
    ]) await assert.rejects(submit([change], 2), /Invalid arguments/)
  }
  await assert.rejects(submit([{...add, id:'X', detail:{constraints:'one'}}], 2), /Invalid arguments/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
  await submit([{ ...complete, evidence: 'After' }], 2)
  assert.equal(ensureTodo(pi, ctx).active!.tasks[0].status, 'completed')
})

function createCaller() {
  const sm = SessionManager.inMemory(process.cwd())
  const ctx = { sessionManager: sm, hasUI: false }
  const tools: any[] = []
  registerTools({
    on() {}, events: { emit() {} }, registerTool(t: any) { tools.push(t) },
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  } as any)
  return async (name: string, input: any) => {
    const t = tools.find(v => v.name === name)
    const args = validateToolArguments(t, { type: 'toolCall', id: '0', name, arguments: t.prepareArguments(input) })
    const r = await t.execute('0', args, undefined, undefined, ctx)
    return JSON.parse(r.content[0].text)
  }
}

test('已知编号可直接取清单版本并更新，其他任务变更后仍须防止过期写入', async () => {
  const call = createCaller()
  await call('todo_update', { changes: [
    { op: 'add', id: 'A', title: 'Publish' },
    { op: 'add', id: 'B', title: 'Unrelated' },
  ] })
  const first = await call('todo_read', { id: 'A' })
  assert.equal(first.item.id, 'A')
  assert.match(first.item.selfRef, /^work:/)
  assert.equal(first.items, undefined)
  assert.equal(first.detailText, undefined)
  assert.doesNotMatch(JSON.stringify(first), /Unrelated/)
  assert.equal(first.write, undefined)
  assert.ok(JSON.stringify(first).length <= 300)
  const updated = await call('todo_update', {
    version: first.version, changes: [{ op: 'update', id: 'A', goal: 'Ship' }],
  })
  assert.equal(updated.listId, undefined)
  const other = await call('todo_read', { id: 'B' })
  assert.equal(other.version, updated.version)
  await call('todo_update', { version: other.version, changes: [{ op: 'update', id: 'B', title: 'Other' }] })
  await assert.rejects(call('todo_update', {
    version: updated.version, changes: [{ op: 'update', id: 'A', goal: 'Stale' }],
  }), /Stale version/)
  const latest = await call('todo_read', { id: 'A' })
  assert.equal(latest.item.goal, 'Ship')
  assert.equal(latest.version, (await call('todo_read', {})).version)
})

test('模型索引省略空字段、示例及内部元数据，保留目标、父任务和前置', async () => {
  const call = createCaller()
  await call('todo_update', { changes: [
    { op: 'add', id: 'P', title: 'Release' },
    { op: 'add', id: 'A', title: 'Prepare' },
    { op: 'add', id: 'X', title: 'Publish', goal: 'Ship', parentId: 'P', dependsOn: ['A'] },
  ] })
  const index = await call('todo_read', {})
  assert.deepEqual(index.progress, { total: 3, completed: 0 })
  assert.deepEqual(index.items[0], { id: 'P', title: 'Release', status: 'pending' })
  assert.equal(index.write, undefined)
  assert.equal(index.items[2].goal, 'Ship')
  assert.equal(index.items[2].parentId, 'P')
  assert.deepEqual(index.items[2].dependsOn, ['A'])
  await assert.rejects(call('todo_update', { changes: [
    { op: 'add', id: 'Y', title: 'Verify', detail: { goal: 'Invalid' } },
  ] }), /goal next to title/)
  await assert.rejects(call('todo_update', { version: index.version, changes: [
    { op: 'update', id: 'X', refs: ['A'] },
  ] }), /dependsOn/)
  assert.equal((await call('todo_read', {})).version, index.version)
  await call('todo_update', { version: index.version, changes: [{ op: 'update', id: 'X', goal: 'Publish offline' }] })
  const next = await call('todo_read', {id: 'X'})
  assert.equal(next.version, index.version + 1)
  assert.equal(next.item.goal, 'Publish offline')
  assert.equal(next.item.sources, undefined)
  assert.equal(next.item.detail, undefined)
})

test('结果按需读取，完成可省略结果，替换已有结果需当前版本', async () => {
  const call = createCaller()
  const { version } = await call('todo_update', { changes: [
    { op: 'add', id: 'A', title: 'Check' },
    { op: 'complete', id: 'A', evidence: 'First result' },
    { op: 'add', id: 'B', title: 'Docs' },
    { op: 'complete', id: 'B' },
  ] })
  const all = () => call('todo_read', { id: 'A', section: 'all' })
  assert.doesNotMatch(JSON.stringify(await call('todo_read', { id: 'A' })), /First result|write|taskVersion/)
  assert.deepEqual((await all()).item.evidence, { text: 'First result' })
  const changes = [{ op: 'complete', id: 'A', evidence: 'New result' }]
  await assert.rejects(call('todo_update', { changes }), /Missing version/)
  await assert.rejects(call('todo_update', { changes, version: version - 1 }), /Stale version/)
  await call('todo_update', { changes, version })
  assert.deepEqual((await all()).item.evidence, { text: 'New result' })
  assert.equal((await call('todo_read', { id: 'B' })).item.status, 'completed')
  await call('todo_update', { changes: [{ op: 'reopen', id: 'A' }] })
  const reopened = await all()
  assert.deepEqual(reopened.item.evidence, { text: 'New result', previous: true })
  const finish = [{ op: 'complete', id: 'A' }]
  await assert.rejects(call('todo_update', { changes: finish }), /Missing version/)
  await call('todo_update', { version: reopened.version, changes: finish })
  assert.equal((await all()).item.evidence, undefined)
})

test('历史清单按需提供恢复编号，可用最新版本恢复', async () => {
  const call = createCaller()
  await call('todo_update', { changes: [{ op: 'add', id: 'A', title: 'Read' }] })
  const { version } = await call('todo_read', {})
  await call('todo_update', { version, changes: [{ op: 'archive' }] })
  const index = await call('todo_read', {})
  assert.equal(index.history, undefined)
  const { history } = await call('todo_read', { includeHistory: true })
  assert.ok(history[0].listId)
  await call('todo_update', { version: index.version, changes: [{ op: 'restore', listId: history[0].listId }] })
  assert.equal((await call('todo_read', {})).items[0].id, 'A')
})

test('未知编号和缺少定位参数提示重新读清单及正确的详情调用', async () => {
  const call = createCaller()
  await call('todo_update', { changes: [{ op: 'add', id: 'T', title: 'Task' }] })
  await assert.rejects(call('todo_read', { id: 'missing' }), /Unknown task: missing[\s\S]*todo_read\(\{\}\)/)
  await assert.rejects(call('todo_read', { section: 'constraints' }), /id or ref[\s\S]*todo_read/)
  await assert.rejects(call('todo_update', { changes: [{ op: 'start' }] }), /Missing task id.*todo_read/)
  await assert.rejects(call('todo_update', { changes: [{ op: 'start', id: 'wrong' }] }), /Unknown task: wrong[\s\S]*todo_read/)
  await assert.rejects(call('todo_update', { changes: [{ op: 'update', id: 'T', goal: 'New' }] }), /Missing version[\s\S]*alongside changes/)
  assert.equal((await call('todo_read', {})).version, 1)
})
