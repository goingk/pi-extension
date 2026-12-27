import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { registerTools } from '../src/tools.ts'
import { ensureTodo } from '../src/core.ts'

test('SDK 参数转换前拒绝畸形版本、详情、证据和来源复核字段', async () => {
  const sm = SessionManager.inMemory(process.cwd())
  const ctx = { sessionManager: sm, hasUI: false }
  const tools: any[] = []
  const pi: any = {
    on() {}, events: { emit() {} }, registerTool(t: any) { tools.push(t) },
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  }
  registerTools(pi)
  const tool = tools.find(t => t.name === 'todo_update')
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
  assert.equal(before.active!.tasks[0].reverify, true)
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
  assert.match(first.item.ref, /^work:/)
  assert.equal(first.items, undefined)
  assert.equal(first.detailText, undefined)
  assert.doesNotMatch(JSON.stringify(first), /Unrelated/)
  assert.equal(first.write.example.version, first.version)
  const updated = await call('todo_update', {
    version: first.version, changes: [{ op: 'update', id: 'A', goal: 'Ship' }],
  })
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

test('模型索引按写入字段展示目标、父任务和前置并提示当前版本', async () => {
  const call = createCaller()
  await call('todo_update', { changes: [
    { op: 'add', id: 'P', title: 'Release' },
    { op: 'add', id: 'A', title: 'Prepare' },
    { op: 'add', id: 'X', title: 'Publish', goal: 'Ship', parentId: 'P', dependsOn: ['A'] },
  ] })
  const index = await call('todo_read', {})
  assert.equal(index.write.example.version, index.version)
  assert.equal(index.items[0].goal, '')
  assert.equal(index.items[0].parentId, null)
  assert.equal(Object.hasOwn(index.items[0], 'refs'), false)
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
  assert.equal(next.write.example.version, index.version + 1)
  assert.equal(next.item.goal, 'Publish offline')
  assert.deepEqual(next.item.refs, [])
  assert.equal(next.item.detail, null)
})
