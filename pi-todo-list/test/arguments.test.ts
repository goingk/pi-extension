import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { Value } from 'typebox/value'
import { errorZh } from '../src/render.ts'
import { registerTools } from '../src/tools.ts'
import { applyChanges } from '../src/core.ts'

const missingVersion = /Missing version[\s\S]*No changes saved[\s\S]*version at the top level/
const staleVersion = /Stale version[\s\S]*No changes saved[\s\S]*version at the top level/

const forbidden = [
  ...['start', 'pending', 'block', 'unblock', 'cancel', 'complete', 'reopen'].map(op => ({ op, id: 'T1' })),
  { op: 'status', id: 'T1', status: 'completed' }, { op: 'update', id: 'T1', title: 'Legacy' },
  { op: 'archive' }, { op: 'clear' }, { op: 'restore', listId: 'old' },
]

test('五工具声明保持精简，序列化后的枚举和操作字段仍受约束', () => {
  const tools: any[] = []
  registerTools({ registerTool(t: any) { tools.push(t) } } as any)
  const declarations = tools.map(({ name, description, parameters }) => JSON.stringify({ name, description, parameters }))
  const size = declarations.reduce((total, text) => total + text.length, 0)
  assert.ok(size <= 3650, 'Tool declaration characters: ' + size)
  const schemas = new Map(declarations.map(text => {
    const { name, parameters } = JSON.parse(text)
    return [name, parameters]
  }))
  const get = schemas.get('todo_get')
  assert.match(tools.find(t => t.name === 'todo_list').description, /version.*known IDs/i)
  const getDescription = tools.find(t => t.name === 'todo_get').description
  assert.match(getDescription, /version.*selfRef.*hand[ -]?off/i)
  assert.doesNotMatch(declarations.join(''), /itemId|move_detail|replace_detail|add_detail|remove_detail/)
  assert.match(getDescription, /ref=selfRef.*ref=sources\[\]\.ref/)
  assert.match(getDescription, /all.*evidence/i)
  assert.match(getDescription, /applied.*version.*request.*missing/i)
  assert.match(tools.find(t => t.name === 'todo_status').description, /batch.*prerequisites.*skip in_progress.*completed.*omit evidence.*result/i)
  assert.doesNotMatch(tools.find(t => t.name === 'todo_edit').description, /100 max/i)
  assert.equal(Value.Check(get, { ref: 'T1' }), false)
  assert.equal(Value.Check(get, { id: 'T1', section: 'all' }), true)
  const status = schemas.get('todo_status')
  assert.match(status.properties.version.description, /omit unless replacing or clearing prior evidence/i)
  for (const value of ['pending', 'in_progress', 'blocked', 'completed', 'cancelled', 'start', false]) {
    const row = { id: 'T1', status: value }
    const valid = value !== 'start' && value !== false
    assert.equal(Value.Check(status, row), valid)
    assert.equal(Value.Check(status, { changes: [row] }), valid)
  }
  assert.equal(Value.Check(schemas.get('todo_list'), { includeHistory: true }), false)
  assert.doesNotMatch(declarations.join(''), /verifiedVersions|reviews|re-verification|includeHistory/)
  const edit = schemas.get('todo_edit')
  assert.equal(edit.properties.changes.maxItems, 100)
  const move = { op: 'move_detail', id: 'T1', section: 'constraints', itemId: 'C1', to: 'acceptance' }
  assert.equal(Value.Check(edit, { changes: [move] }), false)
  assert.equal(Value.Check(edit, { version: 1, changes: [move] }), false)
  assert.equal(Value.Check(edit, { version: 1, changes: [{ id: 'T1', detail: { suggestions: [] } }] }), true)
  const create = schemas.get('todo_create')
  const row = { title: 'New' }
  assert.equal(Value.Check(create, { tasks: [row] }), true)
  assert.equal(Value.Check(create, { tasks: [{ ...row, op: 'add' }] }), false)
  assert.equal(Value.Check(edit, { version: 1, changes: [{ ...row, op: 'add' }] }), false)
  for (const row of [...forbidden, { ...move, to: 'all' }, { ...move, op: 'remove_detail' }, { ...move, op: 'move' },
    { op: 'patch', id: 'T1', status: 'pending' }])
    assert.equal(Value.Check(edit, { version: 1, changes: [row] }), false)
})

function createCaller(raw = false, { withHistory = false, allowRecovery = true } = {}) {
  const sm = SessionManager.inMemory(process.cwd())
  const tools: any[] = []
  const ctx = {
    sessionManager: sm, hasUI: false,
    async executeTool(name: string, args: any) {
      if (!allowRecovery) throw Error('Denied')
      return { result: await tools.find(t => t.name === name).execute('nested', args, undefined, undefined, ctx) }
    },
  }
  const pi = {
    on() {}, events: { emit() {} }, registerTool(t: any) { tools.push(t) },
    getActiveTools: () => tools.map(t => t.name),
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  } as any
  registerTools(pi)
  if (withHistory) applyChanges(pi, ctx, { version: 0, changes: [
    { op: 'add', id: 'X', title: 'Archived' }, { op: 'archive' },
  ] })
  return async (name: string, input: any) => {
    const t = tools.find(v => v.name === name)
    assert.ok(t, name)
    const args = raw ? input : validateToolArguments(t, {
      type: 'toolCall', id: '0', name, arguments: t.prepareArguments ? t.prepareArguments(input) : input,
    })
    const r = await t.execute('0', args, undefined, undefined, ctx)
    return JSON.parse(r.content[0].text)
  }
}

test('仅开放创建工具即可顺序建单和追加，无需内部调用其他工具', async () => {
  const sm = SessionManager.inMemory(process.cwd())
  let create: any
  const pi = {
    on() {}, events: { emit() {} },
    registerTool(tool: any) { if (tool.name === 'todo_create') create = tool },
    getActiveTools: () => ['todo_create'],
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  } as any
  registerTools(pi)
  assert.equal(create.executionMode, 'sequential')
  const ctx = { sessionManager: sm, hasUI: false }
  const add = (title: string) => create.execute('new', { tasks: [{ title }] }, undefined, undefined, ctx)
  const first = await add('Build')
  const second = await add('Check')
  assert.equal(first.details.listId, second.details.listId)
  assert.equal(second.details.total, 2)
  assert.notEqual(first.details.applied[0].id, second.details.applied[0].id)
})

for (const raw of [true, false]) {
  const path = raw ? 'execute' : 'SDK'
  test(path + ' 创建只接受任务数组，不能越权编辑、变更状态或混批', async () => {
    const call = createCaller(raw)
    const parent = { id: 'P', title: 'Parent' }
    const tasks = [parent]
    for (const args of [{}, parent, { tasks: parent }, { tasks: [] }, { tasks, version: 0 },
      { tasks, changes: [] }, { tasks: Array(101).fill({ title: 'New' }) }])
      await assert.rejects(call('todo_create', args))
    for (const fields of [{ op: 'add' }, { op: 'patch' }, { op: 'remove' }, { status: 'pending' },
      { status: 'completed' }, { evidence: 'Done' }, { detailPatch: [] }, { version: 0 }])
      await assert.rejects(call('todo_create', { tasks: [parent, { title: 'Next', ...fields }] }))
    await assert.rejects(call('todo_create', { tasks: [parent, { title: 'Bad', dependsOn: ['X'] }] }), /Change 2/)
    assert.equal((await call('todo_list', {})).version, 0)
    const created = await call('todo_create', { tasks: [
      parent, { id: 'A', title: 'First', parentId: 'P' },
      { title: 'Second', parentId: 'P', dependsOn: ['A'], detail: { constraints: ['Offline'] } },
    ] })
    assert.equal(created.version, 1)
    assert.deepEqual(created.progress, { total: 3, completed: 0 })
    const id = created.applied[2].id
    assert.ok(id)
    assert.match((await call('todo_get', { id, section: 'all' })).detailText, /Offline/)
    assert.ok(created.applied.every((r: any) => r.status === 'pending' && r.op === 'add' && !('result' in r)))
    const before = await call('todo_list', {})
    const patch = { op: 'patch', id: 'P', title: 'Renamed' }
    const add = { op: 'add', title: 'Extra' }
    for (const changes of [[add], [patch, add], [add, patch]])
      await assert.rejects(call('todo_edit', { version: created.version, changes }), /todo_create/)
    await assert.rejects(call('todo_create', { tasks: [{ title: 'Extra' }, { ...parent, title: 'Renamed' }] }), /Task id exists/)
    assert.deepEqual(await call('todo_list', {}), before)
    const next = await call('todo_create', { tasks: [{ title: 'Extra', dependsOn: [id] }] })
    assert.equal(next.version, 2)
    assert.deepEqual(next.progress, { total: 4, completed: 0 })
  })

  test(path + ' 编辑工具拒绝旧操作、状态和管理字段，批次中途失败不写入', async () => {
    const call = createCaller(raw)
    const { version } = await call('todo_create', { tasks: [{ id: 'T1', title: 'Publish' }] })
    const before = await call('todo_list', {})
    const patch = { op: 'patch', id: 'T1', title: 'Rename' }
    const reject = (row: object) => assert.rejects(call('todo_edit', { version, changes: [patch, row] }), JSON.stringify(row))
    for (const row of forbidden) {
      const hint = row.op === 'update' ? /patch/ : ['archive', 'clear', 'restore'].includes(row.op) ? /\/todo/ : /todo_status/
      await assert.rejects(call('todo_edit', { version, changes: [patch, row] }), hint)
    }
    for (const status of ['pending', 'in_progress', 'blocked', 'completed', 'cancelled']) {
      await reject({ ...patch, status })
      await reject({ op: 'add', title: 'Extra', status })
    }
    const complete = { id: 'T1', status: 'completed' }
    await assert.rejects(call('todo_edit', complete), /todo_status/)
    await assert.rejects(call('todo_edit', { version, changes: [{ ...patch, extra: true }] }), /extra/)
    await assert.rejects(call('todo_edit', { version, changes: [patch, complete] }), /Change 2[\s\S]*todo_status/)
    await assert.rejects(call('todo_status', { changes: [complete, patch] }), /Change 2/)
    await assert.rejects(call('todo_edit', { version, changes: [patch, { ...patch, id: 'missing' }] }), /Change 2/)
    for (const bad of [true, 1.9, '1.9', '1', null, Number.MAX_SAFE_INTEGER + 1])
      await assert.rejects(call('todo_edit', { version: bad, changes: [patch] }), /Invalid version/)
    for (const value of [false, 1, null, { text: 'not a string' }]) {
      await assert.rejects(call('todo_create', { tasks: [{ title: 'Extra', detail: { constraints: [value] } }] }))
      await reject({ id: 'T1', detail: { constraints: [value] } })
      await reject({ ...patch, goal: value })
      await assert.rejects(call('todo_status', { ...complete, evidence: value }))
    }
    await assert.rejects(call('todo_create', { tasks: [{ title: 'Extra', detail: { constraints: 'one' } }] }))
    await assert.rejects(call('todo_status', { ...complete, reviews: [{ ref: 'work:x', version: 'x', evidence: 'ok' }] }))
    await assert.rejects(call('todo_status', { ...complete, verifiedVersions: {} }))
    assert.deepEqual(await call('todo_list', {}), before)
    const result = await call('todo_edit', { version, changes: [{ ...patch, parentId: null }] })
    assert.equal(result.applied[0].op, 'patch')
  })

  test(path + ' 清单和单项读取互不越界，空选择器不能退回清单', async () => {
    const call = createCaller(raw, { withHistory: true })
    await call('todo_create', { tasks: [
      { id: 'A', title: 'Publish' }, { id: 'B', title: 'Verify' },
    ] })
    const index = await call('todo_list', {})
    assert.equal(index.history, undefined)
    assert.doesNotMatch(JSON.stringify(index), /Archived|listId|history/i)
    assert.deepEqual(index.items.map((t: any) => t.id), ['A', 'B'])
    for (const input of [
      { id: 'A' }, { ref: 'work:x' }, { section: 'all' }, { detail: true },
      { includeHistory: 'true' }, { includeHistory: true }, { includeHistory: false },
    ]) await assert.rejects(call('todo_list', input), JSON.stringify(input))
    for (const input of [
      {}, { id: '' }, { id: ' ' }, { ref: '' }, { section: 'all' }, { detail: true }, { includeHistory: true },
      { id: 'A', includeHistory: true }, { id: 'A', section: 'unknown' }, { id: 'A', ref: '' }, { id: 'A', status: 'pending' },
    ]) await assert.rejects(call('todo_get', input), JSON.stringify(input))
    const summary = await call('todo_get', { id: 'A' })
    const all = await call('todo_get', { id: 'A', section: 'all' })
    assert.deepEqual(await call('todo_get', { id: 'A', detail: true }), all)
    const ref = summary.item.selfRef
    assert.deepEqual(await call('todo_get', { ref }), summary)
    assert.deepEqual(await call('todo_get', { ref, section: 'all' }), all)
    await assert.rejects(call('todo_get', { ref, section: 'other' }), /Invalid get arguments/)
    await assert.rejects(call('todo_get', { ref: ref + 'x' }), /Unlinked ref/)
    for (const result of [summary, all, await call('todo_get', { id: 'A', ref: summary.item.selfRef })]) {
      assert.equal(result.item.id, 'A')
      assert.equal(result.items, undefined)
      assert.equal(result.history, undefined)
      assert.equal(result.version, index.version)
    }
  })

  test(path + ' 编辑和状态批次仅兼容每行一致的清单版本，保留严格校验与原子性', async () => {
    const call = createCaller(raw)
    const { version } = await call('todo_create', { tasks: ['A', 'B'].map(id => ({ id, title: id })) })
    const before = await call('todo_list', {})
    for (const [name, fields] of [['todo_edit', { goal: 'New' }], ['todo_status', { status: 'completed' }]] as const) {
      const a = { id: 'A', ...fields, version }
      const b = { id: 'B', ...fields }
      for (const input of [
        { changes: [a, b] }, { changes: [b, a] }, { changes: [a, { ...b, version: version + 1 }] },
        { version, changes: [a] }, { version: version + 1, changes: [a] },
      ]) await assert.rejects(call(name, input), (error: Error) => {
        assert.match(error.message, /version at the top level/)
        assert.match(errorZh(error), /顶层.*整数版本号/)
        return true
      })
      for (const bad of [true, '1', null, 1.1, Number.MAX_SAFE_INTEGER + 1])
        await assert.rejects(call(name, { changes: [{ ...a, version: bad }] }), /Invalid version/)
      await assert.rejects(call(name, { changes: [a, { ...b, version, extra: true }] }), /Change 2/)
      await assert.rejects(call(name, { changes: [a, { ...b, version, id: 'missing' }] }), /Change 2/)
      assert.deepEqual(await call('todo_list', {}), before)
    }
    const changes = ['A', 'B'].map(id => ({ id, version, goal: 'New' }))
    const edited = await call('todo_edit', { changes })
    assert.equal(edited.version, version + 1)
    assert.equal(changes[0].version, version)
    const finish = { id: 'A', status: 'completed', evidence: 'First', version: edited.version }
    const done = await call('todo_status', { changes: [finish] })
    await assert.rejects(call('todo_status', { changes: [{ ...finish, evidence: 'Overwrite' }] }), staleVersion)
    await assert.rejects(call('todo_edit', { changes: [{ id: 'B', version: edited.version, detail: { constraints: [] } }] }), staleVersion)
    const get = () => call('todo_get', { id: 'A', section: 'all' })
    assert.equal((await get()).item.evidence.text, 'First')
    const saved = await call('todo_status', { changes: [
      { ...finish, version: done.version, evidence: 'Second' },
      { id: 'B', status: 'completed', version: done.version },
    ] })
    assert.equal(saved.version, done.version + 1)
    assert.equal(saved.progress.completed, 2)
    assert.equal((await get()).item.evidence.text, 'Second')
  })

  test(path + ' 状态工具只接受状态变更，拒绝错配字段和类型转换', async () => {
    const call = createCaller(raw)
    await call('todo_create', { tasks: [
      { id: 'A', title: 'Publish' }, { id: '1', title: 'Numeric ID' },
    ] })
    const before = await call('todo_list', {})
    const start = { id: 'A', status: 'in_progress' }
    const reject = (input: object) => assert.rejects(call('todo_status', input), JSON.stringify(input))
    for (const row of [
      {}, { id: 'A' }, { status: 'completed' }, { ...start, id: '' }, { ...start, id: 1 }, { ...start, status: 'reopen' },
      { ...start, title: 'Rename' }, { ...start, goal: 'Edit' }, { ...start, op: 'start' },
      { op: 'remove', id: 'A' }, { op: 'add', title: 'Other' }, { ...start, dependsOn: [] },
      { ...start, reason: 'Busy' }, { ...start, evidence: 'Done' },
      { id: 'A', status: 'completed', reason: 'Busy' }, { id: 'A', status: 'blocked', evidence: 'Done' },
      { id: 'A', status: 'completed', evidence: 1 }, { id: 'A', status: 'blocked', reason: false },
    ]) {
      await reject(row)
      await reject({ changes: [row] })
    }
    await reject({ changes: [] })
    await reject({ ...start, changes: [start] })
    for (const version of [true, '1', null, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
      await reject({ ...start, version })
      await reject({ changes: [start], version })
    }
    assert.deepEqual(await call('todo_list', {}), before)
    await call('todo_status', start)
    await call('todo_status', { changes: [{ id: '1', status: 'completed' }] })
    assert.deepEqual((await call('todo_list', {})).items.map((t: any) => t.status), ['in_progress', 'completed'])
  })
}

test('自身引用不能绕过本地任务读取权限', async () => {
  const call = createCaller(false, { allowRecovery: false })
  await call('todo_create', { tasks: [{ id: 'A', title: 'Private' }] })
  const { item } = await call('todo_get', { id: 'A' })
  await assert.rejects(call('todo_get', { ref: item.selfRef, section: 'all' }), /Denied|unavailable/)
})

test('取消父项不改变已完成子项，恢复父项后可继续交接', async () => {
  const call = createCaller()
  await call('todo_create', { tasks: [
    { id: 'P', title: '发布' },
    { id: 'C', title: '编译', parentId: 'P' },
  ] })
  await call('todo_status', { changes: [
    { id: 'C', status: 'completed', evidence: '通过' }, { id: 'P', status: 'cancelled' },
  ] })
  const child = () => call('todo_get', { id: 'C', section: 'all' })
  const blocked = await child()
  assert.deepEqual(await call('todo_get', { ref: blocked.item.selfRef, section: 'all' }), blocked)
  const ref = (await call('todo_get', { id: 'P' })).item.selfRef
  await assert.rejects(call('todo_get', { ref }), /Unlinked ref/)
  assert.match(blocked.message, /Reopen cancelled parent P before handing off selfRef/)
  assert.doesNotMatch(blocked.message, /selfRef is for handoff/)
  await call('todo_status', { id: 'P', status: 'pending' })
  assert.deepEqual(await call('todo_get', { ref }), await call('todo_get', { id: 'P' }))
  const restored = await child()
  assert.doesNotMatch(restored.message ?? '', /Reopen cancelled parent|selfRef is for handoff|No linked sources/)
  assert.equal(restored.item.selfRef, blocked.item.selfRef)
  assert.equal(restored.item.status, 'completed')
  assert.deepEqual(restored.item.evidence, { text: '通过' })
})

test('状态单项和有序批次共享版本，失败回滚，覆盖结果需要当前版本', async () => {
  const call = createCaller()
  const { version } = await call('todo_create', { tasks: [
    { id: 'A', title: 'Publish' }, { id: 'B', title: 'Verify' },
  ] })
  const status = (input: object) => call('todo_status', input)
  const get = () => call('todo_get', { id: 'A', section: 'all' })
  await status({ id: 'A', status: 'blocked', reason: 'Offline' })
  assert.equal((await get()).item.blockReason, 'Offline')
  const start = { id: 'A', status: 'in_progress' }
  const complete = { id: 'A', status: 'completed', evidence: 'Passed' }
  const before = await call('todo_list', {})
  await assert.rejects(status({ ...start, version }), /Stale version/)
  await assert.rejects(status({ changes: [start, { id: 'missing', status: 'pending' }] }))
  assert.deepEqual(await call('todo_list', {}), before)
  const done = await status({ version: before.version, changes: [
    { id: 'A', status: 'pending' }, start, complete, { id: 'B', status: 'cancelled' },
  ] })
  assert.equal(done.version, before.version + 1)
  assert.ok(done.applied.every((row: any) => !('op' in row)))
  assert.deepEqual(done.applied.map((r: any) => [r.id, r.status]), [
    ['A', 'pending'], ['A', 'in_progress'], ['A', 'completed'], ['B', 'cancelled'],
  ])
  const replace = { ...complete, evidence: 'Retested' }
  await assert.rejects(status(replace), missingVersion)
  await assert.rejects(status({ ...replace, version: before.version }), staleVersion)
  await assert.rejects(status({ changes: [{ id: 'B', status: 'pending' }, replace] }), /Missing version/)
  await assert.rejects(status({ changes: [replace], version: before.version }), /Stale version/)
  assert.equal((await get()).item.evidence.text, 'Passed')
  assert.equal((await call('todo_get', { id: 'B' })).item.status, 'cancelled')
  await status({ ...replace, version: done.version })
  assert.equal((await get()).item.evidence.text, 'Retested')
  await status({ id: 'B', status: 'pending' })
  assert.equal((await call('todo_get', { id: 'B' })).item.status, 'pending')
})

test('状态批次按顺序校验前置，最多提交 100 项且失败时不留中间状态', async () => {
  const call = createCaller()
  await call('todo_create', { tasks: [
    { id: 'A', title: 'Build' },
    { id: 'B', title: 'Deploy', dependsOn: ['A'] },
  ] })
  const before = await call('todo_list', {})
  const begin = { id: 'A', status: 'in_progress' }
  const deploy = { id: 'B', status: 'in_progress' }
  await assert.rejects(call('todo_status', { changes: [begin, deploy] }), /Change 2 .*Incomplete dependencies.*\nNo changes saved. Complete the listed prerequisites first/)
  await assert.rejects(call('todo_status', { changes: [begin, { ...deploy, reason: 'wait' }] }),
    /Change 2: Only blocked accepts reason/)
  const changes = [
    ...Array.from({ length: 49 }, () => [begin, { id: 'A', status: 'pending' }]).flat(),
    { id: 'A', status: 'completed' }, deploy,
  ]
  await assert.rejects(call('todo_status', { changes: [...changes, { id: 'B', status: 'completed' }] }))
  assert.deepEqual(await call('todo_list', {}), before)
  const result = await call('todo_status', { changes })
  assert.equal(result.version, before.version + 1)
  assert.equal(result.applied.length, 100)
  const active = await call('todo_list', {})
  assert.deepEqual(active.items.map((t: any) => t.status), ['completed', 'in_progress'])
  await assert.rejects(call('todo_status', { id: 'A', status: 'pending' }), /dependents/)
  assert.deepEqual(await call('todo_list', {}), active)
  const completed = await call('todo_status', { id: 'B', status: 'completed' })
  await assert.rejects(call('todo_status', { id: 'A', status: 'pending' }), /dependents/)
  const closed = await call('todo_list', {})
  assert.equal(closed.version, completed.version)
  assert.deepEqual(closed.items.map((t: any) => t.status), ['completed', 'completed'])
  const reopened = await call('todo_status', { version: completed.version, changes: [
    { id: 'B', status: 'pending' }, { id: 'A', status: 'pending' },
  ] })
  assert.equal(reopened.version, completed.version + 1)
})

test('已知编号直接取版本后，无关修改不阻止写入，同一目标冲突返回最新内容', async () => {
  const call = createCaller()
  await call('todo_create', { tasks: [
    { id: 'A', title: 'Publish' },
    { id: 'B', title: 'Unrelated' },
  ] })
  const first = await call('todo_get', { id: 'A' })
  assert.equal(first.item.id, 'A')
  assert.match(first.item.selfRef, /^work:/)
  assert.equal(first.message, undefined)
  assert.equal(first.items, undefined)
  assert.equal(first.detailText, undefined)
  assert.doesNotMatch(JSON.stringify(first), /Unrelated/)
  assert.equal(first.write, undefined)
  assert.ok(JSON.stringify(first).length <= 300)
  const updated = await call('todo_edit', {
    version: first.version, changes: [{ op: 'patch', id: 'A', goal: 'Ship' }],
  })
  assert.equal(updated.applied[0].goal, 'Ship')
  assert.equal(updated.listId, undefined)
  const other = await call('todo_get', { id: 'B' })
  assert.equal(other.version, updated.version)
  await call('todo_edit', { version: other.version, changes: [{ op: 'patch', id: 'B', title: 'Other' }] })
  const saved = await call('todo_edit', {
    version: updated.version, changes: [{ op: 'patch', id: 'A', goal: 'Updated' }],
  })
  assert.equal(saved.version, updated.version + 2)
  await assert.rejects(call('todo_edit', {
    version: updated.version, changes: [{ op: 'patch', id: 'A', goal: 'Stale' }],
  }), (error: Error) => {
    assert.match(error.message, staleVersion)
    const data = JSON.parse(error.message.split('\n').at(-1)!)
    assert.equal(data.version, saved.version)
    assert.deepEqual(data.current, { id: 'A', title: 'Publish', status: 'pending', goal: 'Updated', selfRef: first.item.selfRef })
    return true
  })
  const latest = await call('todo_get', { id: 'A' })
  assert.equal(latest.item.goal, 'Updated')
  assert.equal(latest.version, (await call('todo_list', {})).version)
})

test('已知编号时用单项版本连续移动和删除详情，回执可定位条目并用于后续写入', async () => {
  const call = createCaller()
  const id = 'R4'
  await call('todo_create', { tasks: [{ id, title: '导出', detail: {
    constraints: ['保持列序'], suggestions: ['冻结表头', '保留前导零', '自动打开文件', '标注单位'],
  } }] })
  const read = () => call('todo_get', { id, section: 'all' })
  const before = await read()
  assert.match(before.detailText, /S2.*保留前导零[\s\S]*S3.*自动打开文件/)
  const changes = [
    { id, detail: { constraints: ['保持列序', '保留前导零'], suggestions: ['冻结表头', '标注单位'] } },
  ]
  const saved = await call('todo_edit', { version: before.version, changes })
  assert.deepEqual(saved.applied[0].replacedSections, ['constraints', 'suggestions'])
  const done = await call('todo_status', { version: saved.version, id, status: 'completed' })
  const after = await read()
  assert.equal(after.version, done.version)
  assert.equal(after.item.status, 'completed')
  assert.equal(after.item.evidence, undefined)
  assert.match(after.detailText, /C1.*保持列序[\s\S]*S2.*保留前导零[\s\S]*Suggestions[\s\S]*S1.*冻结表头[\s\S]*S4.*标注单位/)
  assert.doesNotMatch(after.detailText, /S3|自动打开文件/)
})

test('关闭顺序与重开提示直接指向下一步，无需额外查询', async () => {
  const call = createCaller()
  await call('todo_create', { tasks: [{ id: 'P', title: 'Parent' }, { id: 'C', title: 'Child', parentId: 'P' }] })
  const parent = { id: 'P', status: 'completed' }
  const child = { id: 'C', status: 'completed' }
  await assert.rejects(call('todo_status', parent), /Open subtasks for: P - C\nNo changes saved. Complete or cancel/)
  await call('todo_status', { changes: [child, parent] })
  const reopen = { id: 'C', status: 'pending' }
  await assert.rejects(call('todo_status', reopen), /Reopen parent first: P\nNo changes saved. Set .*pending with todo_status/)
  const saved = await call('todo_status', { changes: [{ id: 'P', status: 'pending' }, reopen] })
  assert.equal(saved.progress.completed, 0)
})

test('模型索引省略空字段、示例及内部元数据，保留目标、父任务和前置', async () => {
  const call = createCaller()
  await call('todo_create', { tasks: [
    { id: 'P', title: 'Release' },
    { id: 'A', title: 'Prepare' },
    { id: 'X', title: 'Publish', goal: 'Ship', parentId: 'P', dependsOn: ['A'] },
  ] })
  const index = await call('todo_list', {})
  assert.deepEqual(index.progress, { total: 3, completed: 0 })
  assert.deepEqual(index.items[0], { id: 'P', title: 'Release', status: 'pending' })
  assert.equal(index.write, undefined)
  assert.equal(index.items[2].goal, 'Ship')
  assert.equal(index.items[2].parentId, 'P')
  assert.deepEqual(index.items[2].dependsOn, ['A'])
  await assert.rejects(call('todo_create', { tasks: [
    { id: 'Y', title: 'Verify', detail: { goal: 'Invalid' } },
  ] }), /goal next to title/)
  await assert.rejects(call('todo_edit', { version: index.version, changes: [
    { op: 'patch', id: 'X', refs: ['A'] },
  ] }), /dependsOn/)
  assert.equal((await call('todo_list', {})).version, index.version)
  await call('todo_edit', { version: index.version, changes: [{ op: 'patch', id: 'X', goal: 'Publish offline' }] })
  const next = await call('todo_get', {id: 'X'})
  assert.equal(next.version, index.version + 1)
  assert.equal(next.item.goal, 'Publish offline')
  assert.equal(next.item.sources, undefined)
  assert.equal(next.item.detail, undefined)
})

test('跨多次无关编辑允许显式版本继续使用，整批任一目标有变化则全部拒绝', async () => {
  const call = createCaller()
  const { version } = await call('todo_create', { tasks: ['A', 'B', 'C'].map(id => ({ id, title: id })) })
  for (const title of ['First', 'Second'])
    await call('todo_edit', { version: (await call('todo_list', {})).version, changes: [{ op: 'patch', id: 'B', title }] })
  const batch = ['A', 'C'].map(id => ({ id, status: 'in_progress' }))
  const result = await call('todo_status', { version, changes: batch })
  assert.equal(result.version, version + 3)
  const before = await call('todo_list', {})
  await assert.rejects(call('todo_edit', { version: result.version - 1, changes: [
    { op: 'patch', id: 'B', title: 'Discard' }, { op: 'patch', id: 'A', title: 'Discard' },
  ] }), /Stale version/)
  assert.deepEqual(await call('todo_list', {}), before)
  assert.equal(before.items[1].title, 'Second')
  assert.deepEqual(before.items.map((t: any) => t.status), ['in_progress', 'pending', 'in_progress'])
})

test('删除和关系变更仍严格校验显式版本，祖先和前置变更也会阻止旧写入', async () => {
  const call = createCaller()
  const { version } = await call('todo_create', { tasks: [
    { id: 'D', title: '前置' },
    { id: 'P', title: '父项', dependsOn: ['D'] },
    { id: 'C', title: '子项', parentId: 'P' },
    { id: 'X', title: '独立项' },
  ] })
  const next = await call('todo_edit', { version, changes: [{ op: 'patch', id: 'D', goal: '已改要求' }] })
  const edit = (row: object) => call('todo_edit', { version, changes: [row] })
  const patch = { op: 'patch', id: 'X' }
  for (const row of [
    { op: 'remove', id: 'X' }, { ...patch, refs: [] },
    { ...patch, parentId: 'P' }, { ...patch, dependsOn: ['C'] },
    { op: 'patch', id: 'C', title: '不应修改' },
  ]) await assert.rejects(edit(row), /Stale version/)
  await call('todo_edit', { version: next.version, changes: [{ op: 'patch', id: 'P', title: '新父项' }] })
  await assert.rejects(call('todo_status', { version: next.version, id: 'C', status: 'blocked' }), /Stale version/)
  const latest = await call('todo_list', {})
  assert.equal(latest.version, next.version + 1)
  assert.equal(latest.items[2].title, '子项')
})

test('覆盖结果冲突只返回所涉任务的已提交内容，忽略回滚前的中间状态', async () => {
  const call = createCaller()
  const { version } = await call('todo_create', { tasks: [
    { id: 'A', title: '交付' }, { id: 'B', title: '另一个任务' },
  ] })
  const done = { id: 'A', status: 'completed', evidence: '已有结果' }
  const latest = await call('todo_status', done)
  for (const proposed of [undefined, version]) {
    await assert.rejects(call('todo_status', { version: proposed, changes: [
      { id: 'A', status: 'pending' }, { ...done, evidence: '覆盖' },
    ] }), (err: Error) => {
      assert.match(err.message, proposed === undefined ? missingVersion : staleVersion)
      assert.doesNotMatch(err.message, /另一个任务|覆盖/)
      const reply = JSON.parse(err.message.split('\n').at(-1)!)
      assert.equal(reply.current.id, 'A')
      assert.equal(reply.current.status, 'completed')
      assert.equal(reply.current.evidence, '已有结果')
      assert.equal(reply.version, latest.version)
      return true
    })
  }
  assert.equal((await call('todo_list', {})).version, latest.version)
})

test('写入回执与清单共享进度格式，仅重开并保留旧结果时提示版本', async () => {
  const call = createCaller()
  const created = await call('todo_create', { tasks: [{ id: 'A', title: 'Check' }] })
  const pending = { id: 'A', status: 'pending' }
  const finish = { id: 'A', status: 'completed', evidence: 'Private result' }
  const done = await call('todo_status', finish)
  for (const [receipt, completed] of [[created, 0], [done, 1]] as const) {
    assert.deepEqual(receipt.progress, { total: 1, completed })
    assert.equal(receipt.counts, undefined)
    assert.equal(receipt.total, undefined)
  }
  assert.deepEqual(done.progress, (await call('todo_list', {})).progress)
  assert.equal(done.applied[0].evidence, finish.evidence)
  const reopened = await call('todo_status', pending)
  assert.match(reopened.message, /complet/i)
  assert.match(reopened.message, /top-level version/i)
  assert.match(reopened.message, /omitting evidence clears/i)
  assert.doesNotMatch(reopened.message, /Private result/)
  assert.equal((await call('todo_status', pending)).message, undefined)
  const again = await call('todo_status', { ...finish, version: reopened.version })
  const clear = { id: 'A', status: 'completed' }
  const batch = await call('todo_status', { version: again.version, changes: [pending, finish] })
  assert.equal(batch.message, undefined)
  const cleared = await call('todo_status', { version: batch.version, changes: [pending, clear, pending] })
  assert.equal(cleared.message, undefined)
  await call('todo_status', clear)
  assert.equal((await call('todo_status', pending)).message, undefined)
})

test('混合批次仅提醒重开后仍保留旧结果的任务，不泄露旧正文', async () => {
  const call = createCaller()
  const ids = ['T1', 'T2', 'T3']
  await call('todo_create', { tasks: ids.map(id => ({ id, title: id })) })
  await call('todo_status', { changes: ids.map(id => ({ id, status: 'completed', evidence: '旧结果' })) })
  const saved = await call('todo_status', { changes: [
    ...ids.map(id => ({ id, status: 'pending' })),
    { id: 'T1', status: 'in_progress' }, { id: 'T2', status: 'cancelled' }, { id: 'T3', status: 'blocked' },
  ] })
  assert.match(saved.message, /T1.*T3.*top-level version/)
  assert.doesNotMatch(saved.message, /T2/)
  assert.doesNotMatch(JSON.stringify(saved), /旧结果/)
  assert.deepEqual(saved.progress, { total: 3, completed: 0 })
})

test('结果按需读取，完成可省略结果，替换已有结果需当前版本', async () => {
  const call = createCaller()
  const created = await call('todo_create', { tasks: [
    { id: 'A', title: 'Check' }, { id: 'B', title: 'Docs' },
  ] })
  const { version } = await call('todo_status', { version: created.version, changes: [
    { status: 'completed', id: 'A', evidence: 'First result' }, { status: 'completed', id: 'B' },
  ] })
  const all = () => call('todo_get', { id: 'A', section: 'all' })
  assert.doesNotMatch(JSON.stringify(await call('todo_get', { id: 'A' })), /First result|write|taskVersion/)
  assert.deepEqual((await all()).item.evidence, { text: 'First result' })
  const changes = [{ status: 'completed', id: 'A', evidence: 'New result' }]
  await assert.rejects(call('todo_status', { changes }), /Missing version/)
  await assert.rejects(call('todo_status', { changes, version: version - 1 }), /Stale version/)
  await call('todo_status', { changes, version })
  assert.deepEqual((await all()).item.evidence, { text: 'New result' })
  assert.equal((await call('todo_get', { id: 'B' })).item.status, 'completed')
  await call('todo_status', { changes: [{ status: 'pending', id: 'A' }] })
  const reopened = await all()
  assert.deepEqual(reopened.item.evidence, { text: 'New result', previous: true })
  const finish = { status: 'completed', id: 'A' }
  await assert.rejects(call('todo_status', { changes: [finish] }), missingVersion)
  await assert.rejects(call('todo_status', finish), missingVersion)
  await assert.rejects(call('todo_status', { ...finish, version }), staleVersion)
  assert.deepEqual(await all(), reopened)
  await call('todo_status', { version: reopened.version, ...finish })
  assert.equal((await all()).item.evidence, undefined)
})

test('冲突时无权读取目标也提示顶层版本，不泄露当前任务', async () => {
  const call = createCaller(false, { allowRecovery: false })
  const { version } = await call('todo_create', { tasks: [{ id: 'A', title: '保密标题' }] })
  const changes = [{ op: 'patch', id: 'A', goal: 'New' }]
  for (const [input, hint] of [[{ changes }, missingVersion], [{ changes, version: 0 }, staleVersion]] as const) {
    await assert.rejects(call('todo_edit', input), (err: Error) => {
      assert.match(err.message, hint)
      assert.doesNotMatch(err.message, /"current"|保密标题/)
      return true
    })
  }
  assert.equal((await call('todo_list', {})).version, version)
})

test('未知编号和缺少定位参数提示重新读清单及正确的详情调用', async () => {
  const call = createCaller()
  await call('todo_create', { tasks: [{ id: 'T', title: 'Task' }] })
  await assert.rejects(call('todo_get', { id: 'missing' }), /Unknown task: missing[\s\S]*todo_list\(\{\}\)/)
  await assert.rejects(call('todo_get', { section: 'constraints' }), /id|ref/)
  await assert.rejects(call('todo_edit', { changes: [{ op: 'patch', goal: 'New' }] }), /Missing task id.*todo_list/)
  await assert.rejects(call('todo_edit', { version: 1, changes: [{ op: 'patch', id: 'wrong', goal: 'New' }] }), /Unknown task: wrong[\s\S]*todo_list/)
  await assert.rejects(call('todo_edit', { changes: [{ op: 'patch', id: 'T', goal: 'New' }] }), missingVersion)
  assert.equal((await call('todo_list', {})).version, 1)
})

test('section snapshots preserve untouched items and duplicate identities, reject stale writes, and clear explicitly', async () => {
  const call = createCaller()
  const id = 'R'
  const before = await call('todo_create', { tasks: [{ id, title: 'check', detail: {
    constraints: ['one', 'two', 'one'], suggestions: ['keep'], acceptance: ['verify'],
  } }] })
  const read = () => call('todo_get', { id, section: 'all' })
  const edit = (version, detail) => call('todo_edit', { version, changes: [{ id, detail }] })
  const next = await edit(before.version, { constraints: ['one', 'one', 'two'], suggestions: [] })
  const view = await read()
  assert.match(view.detailText, /C1.*one[\s\S]*C3.*one[\s\S]*C2.*two[\s\S]*A1.*verify/)
  assert.doesNotMatch(view.detailText, /keep/)
  const same = await edit(next.version, { constraints: ['one', 'one', 'two'] })
  assert.equal(same.version, next.version)
  const other = await call('todo_create', { tasks: [{ title: 'unrelated' }] })
  await assert.rejects(edit(next.version, { constraints: [] }), /Stale version/)
  await assert.rejects(edit(other.version, { constraints: [''] }))
  assert.equal((await read()).detailText, view.detailText)
})
