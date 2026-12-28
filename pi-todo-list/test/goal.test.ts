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
    const args = validateToolArguments(tool, { type: 'toolCall', id: 'call', name, arguments: tool.prepareArguments(raw) })
    const result = await tool.execute('call', args, undefined, undefined, ctx)
    return JSON.parse(result.content[0].text)
  }
  return {
    apply: (input: Parameters<typeof applyChanges>[2]) => applyChanges(pi, ctx, input),
    read: (id?: string) => invoke('todo_read', id ? { id } : {}),
    submit: (changes: unknown[], version?: number) => invoke('todo_update', { changes, ...(version === undefined ? {} : { version }) }),
  }
}

test('同名子项不自动继承，显式共享的相同目标可以并存', async () => {
  const { submit, read } = session()
  const goal = 'Check  PDF'
  await submit([
    { op: 'add', id: 'P', title: 'Review', goal },
    { op: 'add', id: 'A', parentId: 'P', title: 'Compare' },
    { op: 'add', id: 'B', parentId: 'P', title: 'Compare', goal },
    { op: 'add', id: 'C', parentId: 'P', title: 'Compare', goal },
  ])
  const result = await read()
  assert.deepEqual(result.items.map((x: any) => [x.id, x.goal]), [['P', goal], ['A', undefined], ['B', goal], ['C', goal]])
  assert.equal(result.write, undefined)
})

test('更新可分别保留目标与清空目标，失败时两者均回滚', async () => {
  const { submit, read } = session()
  const { version } = await submit(['A','B'].map(id => ({ op: 'add', id, title: 'Check', goal: 'Keep ' + id })))
  const changes = [{ op: 'update', id: 'A', title: 'Check  A' }, { op: 'update', id: 'B', title: 'Check  B', goal: '' }]
  const before = await read()
  await assert.rejects(submit([...changes, { op: 'update', id: 'B', status: 'blocked' }], version), /Status mismatch/)
  assert.deepEqual(await read(), before)
  await submit(changes, version)
  assert.equal((await read('A')).item.goal, 'Keep A')
  assert.equal((await read('B')).item.goal, undefined)
})

test('新增和更新拒绝纯空白目标，整批保留原目标、版本和任务列表', async () => {
  const { submit, read, apply } = session()
  const { version } = await submit([{ op: 'add', id: 'A', title: 'Check', goal: 'Keep  A' }])
  const before = await read()
  const first = { op: 'add', id: 'B', title: 'Review' } as const
  for (const goal of [' ', '\t', '\r\n', '\u00a0\u2003\u2028\u3000', '\u0085']) {
    for (const change of [{ op: 'update', id: 'A', goal }, { ...first, id: 'C', goal }]) {
      await assert.rejects(submit([first, change], version), /Change 2 .*Invalid goal/)
      assert.deepEqual(await read(), before)
    }
  }
  const invalid = { op: 'update', id: 'A', goal: null } as const
  await assert.rejects(submit([first, invalid], version), /goal/)
  assert.throws(() => apply({ version, changes: [first, invalid as any] }), /Invalid goal/)
  assert.deepEqual(await read(), before)
})

test('新增允许空串，显式清空只作用于指定任务', async () => {
  const { submit, read } = session()
  const { version } = await submit([
    { op: 'add', id: 'P', title: 'Review', goal: 'Shared' },
    { op: 'add', id: 'A', parentId: 'P', title: 'Compare', goal: 'Shared' },
    { op: 'add', id: 'B', parentId: 'P', title: 'Check', goal: '' },
  ])
  assert.equal((await read('B')).item.goal, undefined)
  await submit([{ op: 'update', id: 'A', goal: '' }], version)
  const next = await read()
  assert.equal(next.version, version + 1)
  assert.deepEqual(next.items.map((x: any) => [x.id, x.goal]), [['P', 'Shared'], ['A', undefined], ['B', undefined]])
})

test('标题、目标、阻塞原因保留内部空格，换行和制表符转换为单行', async () => {
  const { submit, read } = session()
  await submit([
    { op: 'add', id: 'A', title: ' A  B\r\nC ', goal: 'D   E\tF' },
    { op: 'block', id: 'A', reason: 'G  H\u2028I' },
  ])
  const { item } = await read('A')
  assert.deepEqual([item.title, item.goal, item.blockReason], ['A  B C', 'D   E F', 'G  H I'])
})

test('进行中任务仅调整目标内部空格会更新版本，不强制复验', async () => {
  const { submit, read } = session()
  const { version } = await submit([
    { op: 'add', id: 'A', title: 'Export', goal: 'A B' },
    { op: 'start', id: 'A' },
  ])
  await submit([{ op: 'update', id: 'A', goal: 'A  B' }], version)
  const next = await read('A')
  assert.equal(next.version, version + 1)
  assert.equal(next.item.goal, 'A  B')
  assert.equal(next.item.status, 'in_progress')
  assert.equal(next.item.reverify, undefined)
  await submit([{ op: 'complete', id: 'A' }])
  assert.equal((await read('A')).item.status, 'completed')
})
