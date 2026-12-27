import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { detailPath, digest, makeDetail, patchDetail, readDocument, readModelDetail } from '../src/common/storage.ts'
import { renderReadText } from '../src/render.ts'
import { applyChanges, ensureTodo, readTodo } from '../src/core.ts'

const home = mkdtempSync(join(tmpdir(), 'pi-todo-staging-'))
process.env.PI_CODING_AGENT_DIR = home
after(() => rmSync(home, { recursive: true, force: true }))

function host() {
  const sessionManager = SessionManager.create(home, home)
  sessionManager.appendMessage({ role: 'user', content: '详情验收', timestamp: Date.now() })
  const events: string[] = []
  const pi: any = {
    appendEntry: (key: string, data: unknown) => sessionManager.appendCustomEntry(key, data),
    events: { emit: (channel: string) => events.push(channel) },
  }
  return { pi, ctx: { sessionManager }, events }
}

const detail = { acceptance: ['相同内容'] }
for (const missing of ['T', 'P']) {
  for (const reopen of [false, true]) {
    test((reopen ? '重开后验收' : '首次验收') + '不能借用其他任务暂存的' +
      (missing === 'T' ? '本任务' : '祖先') + '详情', () => {
      const { pi, ctx, events } = host()
      const { version } = applyChanges(pi, ctx, { changes: [
        { op: 'add', id: 'P', title: '祖先', detail: missing === 'P' ? detail : undefined },
        { op: 'add', id: 'M', title: '父任务', parentId: 'P' },
        { op: 'add', id: 'T', title: '子任务', parentId: 'M', detail: missing === 'T' ? detail : undefined },
        ...(reopen ? [{ op: 'complete', id: 'T', evidence: '首次通过' }] : []),
      ] })
      const before = ensureTodo(pi, ctx)
      const file = detailPath(ctx, before.active!.tasks.find((task) => task.id === missing)!.detail!)
      rmSync(file)
      const count = events.length
      assert.throws(() => applyChanges(pi, ctx, { version, changes: [
        { op: 'add', id: 'X', title: '另一任务', detail },
        ...(reopen ? [{ op: 'reopen', id: 'T' }] : []),
        { op: 'complete', id: 'T', evidence: '本次验收' },
      ] }), { message: 'Change ' + (reopen ? 3 : 2) + ' (T): Invalid detail: ' + missing })
      assert.equal(existsSync(file), false)
      assert.deepEqual(ensureTodo(pi, ctx), before)
      assert.equal(events.length, count)
    })
  }
}

test('同批新增父子任务可读取各自的暂存详情并依次完成', () => {
  const { pi, ctx } = host()
  const result = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'P', title: '父任务', detail: { constraints: ['父任务约束'] } },
    { op: 'add', id: 'T', title: '子任务', parentId: 'P', detail },
    { op: 'complete', id: 'T' },
    { op: 'complete', id: 'P' },
  ] })
  assert.equal(result.counts.completed, 2)
  const [parent, child] = ensureTodo(pi, ctx).active!.tasks
  assert.equal(readDocument(ctx, parent.detail!).constraints[0].text, '父任务约束')
  assert.equal(readDocument(ctx, child.detail!).acceptance[0].text, '相同内容')
})

test('重开后可在同批修改详情并按新内容验收', () => {
  const { pi, ctx } = host()
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'T', title: '任务', detail },
    { op: 'complete', id: 'T', evidence: '首次通过' },
  ] })
  const result = applyChanges(pi, ctx, { version, changes: [
    { op: 'reopen', id: 'T' },
    { op: 'update', id: 'T', detailPatch: [{ op: 'add', section: 'acceptance', text: '新增条件' }] },
    { op: 'complete', id: 'T', evidence: '新增条件通过' },
  ] })
  assert.equal(result.counts.completed, 1)
  const task = ensureTodo(pi, ctx).active!.tasks[0]
  assert.equal(readDocument(ctx, task.detail!).acceptance[1].text, '新增条件')
})

test('新详情标明只读，旧英文详情继续可读，无变化时保留文件指纹', () => {
  const { ctx } = host()
  const index = makeDetail(ctx, { constraints: ['Keep fields.'] })
  const file = readFileSync(detailPath(ctx, index), 'utf8')
  assert.match(file, /^# Task details\n<!-- Read-only todo snapshot\./)
  const oldText = readModelDetail(ctx, index)
  assert.doesNotMatch(oldText, /todo_update/)
  const old = { ...index, hash: digest(oldText) }
  writeFileSync(detailPath(ctx, old), oldText)
  assert.deepEqual(readDocument(ctx, old), readDocument(ctx, index))
  const same = [{ op: 'replace', section: 'constraints', id: 'C1', text: 'Keep fields.' }] as const
  for (const item of [old, index]) assert.equal(patchDetail(ctx, item, [...same]), item)
})

test('只读说明不占用正文原有的 256 KiB 容量', () => {
  const { ctx } = host()
  const first = Array(8).fill('x'.repeat(32000))
  const probe = makeDetail(ctx, { constraints: [...first, 'x'] })
  const needed = 256 * 1024 - Buffer.byteLength(readModelDetail(ctx, probe)) + 1
  assert(needed > 1 && needed <= 32000)
  const max = makeDetail(ctx, { constraints: [...first, 'x'.repeat(needed)] })
  assert.equal(readFileSync(detailPath(ctx, max)).length, 256 * 1024)
  assert.equal(readDocument(ctx, max).constraints.length, 9)
  assert.throws(() => makeDetail(ctx, { constraints: [...first, 'x'.repeat(needed + 1)] }), /256 KiB/)
})

test('通过任务自己的引用读全文时只隐藏自动生成的文件说明', () => {
  const { pi, ctx } = host()
  const own = 'Read-only todo snapshot. Keep this user text.'
  applyChanges(pi, ctx, { changes: [{
    op: 'add', id: 'X', title: '任务', detail: { suggestions: [own] },
  }] })
  const ref = readTodo(pi, ctx, { id: 'X' }).item!.ref
  assert(ref)
  const result = readTodo(pi, ctx, { id: 'X', ref })
  for (const text of [result.workText!, renderReadText(result)]) {
    assert(text.includes(own))
    assert.doesNotMatch(text, /<!-- Read-only todo snapshot|Use todo_read/)
  }
})
