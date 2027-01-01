import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { registerTools } from '../src/tools.ts'
import { applyChanges } from '../src/core.ts'

function session() {
  const sm = SessionManager.inMemory(process.cwd())
  const ctx = { sessionManager: sm, hasUI: false }
  const tools: any[] = []
  const pi = {
    on() {}, events: { emit() {} }, registerTool(tool: any) { tools.push(tool) },
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  } as any
  registerTools(pi)
  const invoke = async (name: string, raw: unknown) => {
    const tool = tools.find(t => t.name === name)
    const args = validateToolArguments(tool, { type: 'toolCall', id: 'call', name, arguments: tool.prepareArguments ? tool.prepareArguments(raw) : raw })
    const result = await tool.execute('call', args, undefined, undefined, ctx)
    return JSON.parse(result.content[0].text)
  }
  return {
    apply: (input: Parameters<typeof applyChanges>[2]) => applyChanges(pi, ctx, input),
    read: (id?: string) => invoke(id ? 'todo_get' : 'todo_list', id ? { id } : {}),
    status: (input: object) => invoke('todo_status', input),
    create: (tasks: object[]) => invoke('todo_create', { tasks }),
    submit: (changes: object[], version: number) => invoke('todo_edit', { changes, version }),
  }
}

test('同名子项不自动继承，显式共享的相同目标可以并存', async () => {
  const { create, read } = session()
  const goal = 'Check  PDF'
  await create([
    { id: 'P', title: 'Review', goal },
    { id: 'A', parentId: 'P', title: 'Compare' },
    { id: 'B', parentId: 'P', title: 'Compare', goal },
    { id: 'C', parentId: 'P', title: 'Compare', goal },
  ])
  const result = await read()
  assert.deepEqual(result.items.map((x: any) => [x.id, x.goal]), [['P', goal], ['A', undefined], ['B', goal], ['C', goal]])
  assert.equal(result.write, undefined)
})

test('更新可分别保留目标与清空目标，失败时两者均回滚', async () => {
  const { create, submit, read } = session()
  const { version } = await create(['A','B'].map(id => ({ id, title: 'Check', goal: 'Keep ' + id })))
  const changes = [{ op: 'patch', id: 'A', title: 'Check  A' }, { op: 'patch', id: 'B', title: 'Check  B', goal: '' }]
  const before = await read()
  await assert.rejects(submit([...changes, { op: 'patch', id: 'B', status: 'blocked' }], version), /todo_status/)
  assert.deepEqual(await read(), before)
  await submit(changes, version)
  assert.equal((await read('A')).item.goal, 'Keep A')
  assert.equal((await read('B')).item.goal, undefined)
})

test('新增和更新拒绝纯空白目标，整批保留原目标、版本和任务列表', async () => {
  const { create, submit, read, apply } = session()
  const { version } = await create([{ id: 'A', title: 'Check', goal: 'Keep  A' }])
  const before = await read()
  const rename = { op: 'patch', id: 'A', title: 'Renamed' }
  const first = { id: 'B', title: 'Review' } as const
  for (const goal of [' ', '\t', '\r\n', '\u00a0\u2003\u2028\u3000', '\u0085']) {
    await assert.rejects(create([first, { ...first, id: 'C', goal }]), /Change 2 .*Invalid goal/)
    await assert.rejects(submit([rename, { op: 'patch', id: 'A', goal }], version), /Change 2 .*Invalid goal/)
    assert.deepEqual(await read(), before)
  }
  const invalid = { op: 'patch', id: 'A', goal: null } as const
  await assert.rejects(submit([rename, invalid], version), /goal/)
  assert.throws(() => apply({ version, changes: [{ ...first, op: 'add' }, { ...invalid, op: 'update' } as any] }), /Invalid goal/)
  assert.deepEqual(await read(), before)
})

test('新增允许空串，显式清空只作用于指定任务', async () => {
  const { create, submit, read } = session()
  const { version } = await create([
    { id: 'P', title: 'Review', goal: 'Shared' },
    { id: 'A', parentId: 'P', title: 'Compare', goal: 'Shared' },
    { id: 'B', parentId: 'P', title: 'Check', goal: '' },
  ])
  assert.equal((await read('B')).item.goal, undefined)
  await submit([{ op: 'patch', id: 'A', goal: '' }], version)
  const next = await read()
  assert.equal(next.version, version + 1)
  assert.deepEqual(next.items.map((x: any) => [x.id, x.goal]), [['P', 'Shared'], ['A', undefined], ['B', undefined]])
})

test('标题、目标、阻塞原因保留内部空格，换行和制表符转换为单行', async () => {
  const { create, read, status } = session()
  const { version } = await create([
    { id: 'A', title: ' A  B\r\nC ', goal: 'D   E\tF' },
  ])
  await status({ id: 'A', status: 'blocked', reason: 'G  H\u2028I', version })
  const { item } = await read('A')
  assert.deepEqual([item.title, item.goal, item.blockReason], ['A  B C', 'D   E F', 'G  H I'])
})

test('进行中任务仅调整目标内部空格会更新版本，不强制复验', async () => {
  const { create, submit, read, status } = session()
  const created = await create([
    { id: 'A', title: 'Export', goal: 'A B' },
  ])
  const { version } = await status({ id: 'A', status: 'in_progress', version: created.version })
  await submit([{ op: 'patch', id: 'A', goal: 'A  B' }], version)
  const next = await read('A')
  assert.equal(next.version, version + 1)
  assert.equal(next.item.goal, 'A  B')
  assert.equal(next.item.status, 'in_progress')
  assert.equal(next.item.reverify, undefined)
  await status({ id: 'A', status: 'completed' })
  assert.equal((await read('A')).item.status, 'completed')
})
