import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { registerTools } from '../src/tools.ts'

function session() {
  const sm = SessionManager.inMemory(process.cwd())
  const ctx = { sessionManager: sm, hasUI: false }
  const tools: any[] = []
  registerTools({
    on() {}, events: { emit() {} }, registerTool(tool: any) { tools.push(tool) },
    appendEntry: (key: string, data: unknown) => sm.appendCustomEntry(key, data),
  } as any)
  const invoke = async (name: string, raw: unknown) => {
    const tool = tools.find(t => t.name === name)
    const args = validateToolArguments(tool, { type: 'toolCall', id: 'call', name, arguments: tool.prepareArguments(raw) })
    const result = await tool.execute('call', args, undefined, undefined, ctx)
    return JSON.parse(result.content[0].text)
  }
  return {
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
  assert.deepEqual(result.items.map((x: any) => [x.id, x.goal]), [['P', goal], ['A', ''], ['B', goal], ['C', goal]])
  assert.equal(result.write.example.version, result.version)
  assert.match(result.write.status, /pending/)
  assert.equal(result.write.detail, undefined)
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
  assert.equal((await read('B')).item.goal, '')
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

test('进行中任务仅调整目标内部空格也须更新版本并标为复验', async () => {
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
  assert.equal(next.item.reverify, true)
})
