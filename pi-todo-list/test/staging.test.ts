import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import {
  detailPath, digest, makeDetail, patchDetail, readDetail, readDocument, readModelDetail, restoreCopies, withoutSnapshotNotice,
} from '../src/common/storage.ts'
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

test('新旧只读提示、无提示英文和中文详情均可读取，无变化时保留文件指纹', () => {
  const { ctx } = host()
  const index = makeDetail(ctx, { constraints: ['Keep fields.'] })
  const file = readFileSync(detailPath(ctx, index), 'utf8')
  assert.match(file, /^# Task details\n<!-- Read-only todo snapshot\. Use todo_get for the current version and todo_edit for edits\./)
  assert.doesNotMatch(file, /todo_read|todo_update/)
  const body = readModelDetail(ctx, index)
  const legacy = '<!-- Read-only todo snapshot. Use todo_read for the current version and todo_update for edits. Move items with move_detail to preserve their IDs. -->'
  const marked = body.replace('# Task details\n', '# Task details\n' + legacy + '\n')
  const chinese = readDetail(ctx, index)
  const same = [{ op: 'replace', section: 'constraints', id: 'C1', text: 'Keep fields.' }] as const
  for (const raw of [file, marked, marked.replace('todo_read', 'todo_get'), body, chinese]) {
    const item = { ...index, hash: digest(raw) }
    if (item.hash !== index.hash) writeFileSync(detailPath(ctx, item), raw)
    assert.equal(withoutSnapshotNotice(raw), raw === chinese ? chinese : body)
    assert.equal(withoutSnapshotNotice('User text\n' + raw), 'User text\n' + raw)
    assert.deepEqual(readDocument(ctx, item), readDocument(ctx, index))
    assert.equal(readModelDetail(ctx, item), body)
    assert.equal(patchDetail(ctx, item, [...same]), item)
  }
  const custom = marked.replace('Use todo_read', 'Use my tool')
  assert.equal(withoutSnapshotNotice(custom), custom)
  const invalid = { ...index, hash: digest(custom) }
  writeFileSync(detailPath(ctx, invalid), custom)
  assert.throws(() => readDocument(ctx, invalid), /Invalid detail format/)
  writeFileSync(detailPath(ctx, invalid), marked)
  assert.throws(() => readDocument(ctx, invalid), /checksum mismatch/)
})

test('无变化时保留旧索引，修改后按哈希恢复新旧详情副本', () => {
  const { ctx } = host()
  const first = makeDetail(ctx, { constraints: [{ id: 'fixed', ref: 'R1' }] }, { R1: 'original' })
  assert.equal(Object.hasOwn(first, 'revision'), false)
  const legacy = { ...first, revision: 4 }
  assert.equal(patchDetail(ctx, legacy, []), legacy)
  const next = patchDetail(ctx, legacy, [{ op: 'add', section: 'acceptance', text: 'verify' }])
  assert.deepEqual(next, {
    hash: digest(readFileSync(detailPath(ctx, next), 'utf8')),
    counts: { constraints: 1, suggestions: 0, acceptance: 1 },
    refs: ['R1'],
  })
  assert.notEqual(next.hash, legacy.hash)
  const child = host().ctx
  child.sessionManager.appendCustomEntry('test:details', {
    pw: 1, owner: ctx.sessionManager.getSessionId(), value: { tasks: [{ detail: legacy }, { detail: next }] },
  })
  restoreCopies(child)
  for (const index of [legacy, next]) {
    assert.notEqual(detailPath(child, index), detailPath(ctx, index))
    assert.deepEqual(readDocument(child, index).constraints, [{ id: 'fixed', ref: 'R1', text: 'original' }])
  }
  assert.equal(readDocument(child, legacy).acceptance.length, 0)
  assert.equal(readDocument(child, next).acceptance[0].text, 'verify')
})

test('只读说明不占用正文原有的 256 KiB 容量', () => {
  const { ctx } = host()
  const first = Array(8).fill('x'.repeat(32000))
  const probe = makeDetail(ctx, { constraints: [...first, 'x'] })
  const needed = 256 * 1024 - Buffer.byteLength(readModelDetail(ctx, probe)) + 1
  assert(needed > 1 && needed <= 32000)
  const noticeBytes = readFileSync(detailPath(ctx, probe)).length - Buffer.byteLength(readModelDetail(ctx, probe))
  const edge = makeDetail(ctx, { constraints: [...first, 'x'.repeat(needed - noticeBytes)] })
  const marked = readFileSync(detailPath(ctx, edge), 'utf8')
  assert.equal(Buffer.byteLength(marked), 256 * 1024)
  assert.match(marked, /todo_edit/)
  // Older notices exceeded the limit here, so the same content was stored unmarked.
  const body = readModelDetail(ctx, edge)
  const old = { ...edge, hash: digest(body) }
  writeFileSync(detailPath(ctx, old), body)
  assert.equal(patchDetail(ctx, old, []), old)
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
