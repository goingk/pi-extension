import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { detailPath, makeDetail, readDocument, restoreCopies, saveState, storeDir } from '../src/common/storage.ts'
import { applyChanges, ensureTodo, readTodo, STATE_KEY } from '../src/core.ts'
import { expandWork, workRef, resolveWork, publishGroup } from '../src/work-refs.ts'
import { errorZh, renderReadText, panelLines, renderUpdateText, safeText, treeLines } from '../src/render.ts'
import { Value } from 'typebox/value'
import { ReviewRequired } from '../src/reviews.ts'
import { todoCommand } from '../src/menu.ts'
import { registerTools } from '../src/tools.ts'
import type { TaskChange } from '../src/types.ts'
import todoExtension from '../src/index.ts'

const home = mkdtempSync(join(tmpdir(), 'pi-todo-test-'))
process.env.PI_CODING_AGENT_DIR = home
after(() => rmSync(home, { force: true, recursive: true }))

interface EmitRecord {
  channel: string
  data: any
}

function makeEvents() {
  const listeners = new Map<string, Set<(data: any) => void>>()
  const emitted: EmitRecord[] = []
  const events = {
    emit(channel: string, data: any) {
      emitted.push({ channel, data })
      for (const handler of [...(listeners.get(channel) ?? [])]) handler(data)
    },
    on(channel: string, handler: (data: any) => void) {
      const set = listeners.get(channel) ?? new Set()
      set.add(handler)
      listeners.set(channel, set)
      return () => set.delete(handler)
    },
  }
  return { events, emitted, listeners }
}

function makeHost() {
  const sm = SessionManager.create(home, home)
  sm.appendMessage({ role: 'user', content: '待办测试开始', timestamp: Date.now() })
  const bus = makeEvents()
  const pi: any = {
    appendEntry: (key: string, data: any) => sm.appendCustomEntry(key, data),
    events: bus.events,
  }
  const ctx: any = { sessionManager: sm, hasUI: false, mode: 'print' }
  return { sm, pi, ctx, ...bus }
}
function linkedPair() {
  const host = makeHost()
  const { pi, ctx } = host
  const group = 'fixture:batch'
  const a = workRef(group, 'A')
  const b = workRef(group, 'B')
  const publish = (revision: number, nested = false) => publishGroup(pi, ctx, group, [
    { id: 'A', title: '甲' + revision, revision, refs: nested ? [b] : [] },
    { id: 'B', title: '乙' + revision, revision },
  ])
  publish(1)
  const review = (ref: string) => ({ ref, version: resolveWork(ctx, ref).version, evidence: '已验证' })
  return { ...host, a, b, publish, review }
}

test('同批解除再关联保留旧基线，提升为直接来源的新间接引用也要复核', () => {
  for (const nested of [false, true]) {
    const { pi, ctx, a, b, publish, review } = linkedPair()
    const { version, listId } = applyChanges(pi, ctx, { changes: [
      { op: 'add', id: 'W', title: '联调', refs: nested ? [a] : [a, b] },
    ] })
    publish(2, nested)
    const before = ensureTodo(pi, ctx)
    const retry = (reviews: ReturnType<typeof review>[], detach: boolean) =>
      applyChanges(pi, ctx, { version, changes: [
        ...(detach ? [
          { op: 'update', id: 'W', refs: [] }, { op: 'archive' }, { op: 'restore', listId },
        ] : []),
        { op: 'update', id: 'W', refs: [a, b] },
        { op: 'complete', id: 'W', evidence: '结果', reviews },
      ] })
    for (const detach of [false, true]) {
      assert.throws(() => retry([review(a)], detach), (err) => {
        assert.ok(err instanceof ReviewRequired)
        assert.deepEqual(err.changes.map((item) => item.ref), [a, b])
        return true
      })
      assert.deepEqual(ensureTodo(pi, ctx), before)
    }
    assert.equal(retry([review(a), review(b)], true).counts.completed, 1)
  }
})

test('跨批解除和恢复关联保留已见基线及未复核的传递来源，删除后同名任务独立', () => {
  for (const nested of [false, true]) {
    const { pi, ctx, a, b, publish, review } = linkedPair()
    const run = (...changes: TaskChange[]) =>
      applyChanges(pi, ctx, { version: ensureTodo(pi, ctx).version, changes })
    const { listId } = run({ op: 'add', id: 'W', title: '联调', refs: nested ? [a] : [a, b] })
    publish(2, nested)
    run({ op: 'update', id: 'W', refs: [] })
    const detached = readTodo(pi, ctx, { id: 'W', detail: true })
    assert.equal(detached.item!.refs, undefined)
    assert.equal(detached.item!.warnings, undefined)
    assert.doesNotMatch(JSON.stringify(detached), /sourceHistory|fixture:batch/)
    assert.throws(() => readTodo(pi, ctx, { id: 'W', ref: b }), /Unlinked ref/)
    run({ op: 'archive' })
    run({ op: 'restore', listId })
    publish(3, nested)
    run({ op: 'update', id: 'W', refs: [a, b] })
    const complete = { op: 'complete', id: 'W', evidence: '联调通过' }
    const before = ensureTodo(pi, ctx)
    for (const fields of [{}, { reviews: [review(a)] }]) {
      assert.throws(() => run({ ...complete, ...fields }), (err) => {
        assert.ok(err instanceof ReviewRequired)
        assert.deepEqual(err.changes.map((row) => [row.ref, row.version]), [
          [a, review(a).version], [b, review(b).version],
        ])
        return true
      })
      assert.deepEqual(ensureTodo(pi, ctx), before)
    }
    run({ ...complete, reviews: [review(a), review(b)] })
    run({ op: 'reopen', id: 'W' }, { op: 'update', id: 'W', refs: [] })
    run({ op: 'update', id: 'W', refs: [a, b] })
    run({ ...complete, evidence: '无变化再次验证' })
    publish(4, nested)
    run({ op: 'remove', id: 'W' }, { op: 'add', id: 'W', title: '新任务', refs: [a, b] }, complete)
    assert.equal(readTodo(pi, ctx, { id: 'W' }).item!.evidence!.versions![b], review(b).version)
  }
})

test('不适用结论在跨批解除关联和修改范围后不能恢复', () => {
  const { pi, ctx, a, review } = linkedPair()
  const reason = { ref: a, version: review(a).version, reason: '仅适用于移动端' }
  const first = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'T', title: '桌面端', refs: [a] },
    { op: 'complete', id: 'T', evidence: '桌面端通过', reviews: [reason] },
  ] })
  const detached = applyChanges(pi, ctx, { version: first.version, changes: [
    { op: 'reopen', id: 'T' }, { op: 'update', id: 'T', refs: [] },
  ] })
  const { version } = applyChanges(pi, ctx, { version: detached.version, changes: [
    { op: 'update', id: 'T', refs: [a], goal: '包括移动端' },
  ] })
  const complete = { op: 'complete', id: 'T', evidence: '移动端通过' }
  assert.throws(() => applyChanges(pi, ctx, { version, changes: [complete] }), ReviewRequired)
  applyChanges(pi, ctx, { version, changes: [{ ...complete, reviews: [review(a)] }] })
  const evidence = readTodo(pi, ctx, { id: 'T', detail: true }).item!.evidence!
  assert.deepEqual(evidence.reviews, [reason])
  assert.deepEqual(evidence.supplements![0].versions, { [a]: review(a).version })
})

test('归档后新增同名任务，完成回执只提示原清单的来源', () => {
  const { pi, ctx, a, b, publish } = linkedPair()
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'T', title: '旧任务', refs: [a] },
    { op: 'complete', id: 'T', evidence: '旧任务初验' },
  ] })
  publish(2)
  const result = applyChanges(pi, ctx, { version, changes: [
    { op: 'complete', id: 'T', evidence: '补充原测试' },
    { op: 'archive' },
    { op: 'add', id: 'T', title: '新任务', refs: [b] },
  ] })
  assert.ok(result.applied[0].warning?.includes('Changed ' + a))
  assert.ok(result.warnings?.some((w) => w.startsWith('Changed ' + a)))
  assert.ok(!JSON.stringify(result).includes(b))
  assert.doesNotMatch(JSON.stringify(result), /completion|旧任务|补充原测试/)
  assert.equal(readTodo(pi, ctx, { id: 'T' }).item!.refs![0].ref, b)
})

test('验收及补证原样保留内部空格、缩进与换行，过滤控制字符', () => {
  const { pi, ctx } = makeHost()
  const first = '结果  通过\r\n  缩进\t字段\u0000\u001b\u007f'
  const second = '补充  输出\n\n    第三行'
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'T', title: '校验' },
    { op: 'complete', id: 'T', evidence: first },
    { op: 'complete', id: 'T', evidence: second },
  ] })
  const evidence = readTodo(pi, ctx, { id: 'T', detail: true }).item!.evidence!
  assert.equal(evidence.text, '结果  通过\n  缩进\t字段')
  assert.equal(evidence.supplements![0].text, second)
  const edited = applyChanges(pi, ctx, { version, changes: [
    { op: 'reopen', id: 'T' }, { op: 'update', id: 'T', goal: '复验' },
  ] })
  assert.throws(() => applyChanges(pi, ctx, { version: edited.version, changes: [
    { op: 'complete', id: 'T', evidence: '补充 输出 第三行' },
  ] }), /fresh evidence/)
})

test('任务或上级范围变化使不适用理由失效，保留历史并要求按新范围复核', () => {
  for (const id of ['W', 'P']) {
    const { pi, ctx, a, b, review } = linkedPair()
    const excluded = { ref: a, version: review(a).version, reason: '仅移动端适用' }
    const done = applyChanges(pi, ctx, { changes: [
      { op: 'add', id: 'P', title: '平台' },
      { op: 'add', id: 'W', parentId: 'P', title: '桌面端', refs: [a, b] },
      { op: 'complete', id: 'W', evidence: '桌面端通过', reviews: [excluded] },
    ] })
    const edit = applyChanges(pi, ctx, { version: done.version, changes: [
      { op: 'reopen', id: 'W' }, { op: 'update', id, goal: '含移动端' },
    ] })
    const complete = { op: 'complete', id: 'W', evidence: '全平台通过' }
    assert.throws(() => applyChanges(pi, ctx, { version: edit.version, changes: [complete] }), (err) => {
      assert.ok(err instanceof ReviewRequired)
      assert.deepEqual(err.changes.map((r) => r.ref), [a])
      return true
    })
    applyChanges(pi, ctx, { version: edit.version, changes: [{ ...complete, reviews: [review(a)] }] })
    const evidence = readTodo(pi, ctx, { id: 'W', detail: true }).item!.evidence!
    assert.deepEqual(evidence.reviews, [excluded])
    assert.equal(evidence.versions![a], undefined)
    assert.equal(evidence.supplements![0].versions![a], excluded.version)
  }
})

test('归档或清空后不能直接或间接引用本批即将撤销的工作项', () => {
  const { pi, ctx } = makeHost()
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'T', title: '原任务' }] })
  const ref = readTodo(pi, ctx, { id: 'T' }).item!.ref!
  publishGroup(pi, ctx, 'fixture:bridge', [{ id: 'B', title: '外部', revision: 1, refs: [ref] }])
  const before = ensureTodo(pi, ctx)
  for (const op of ['archive', 'clear']) {
    for (const link of [ref, workRef('fixture:bridge', 'B')]) {
      assert.throws(() => applyChanges(pi, ctx, { version, changes: [
        { op }, { op: 'add', id: 'Y', title: '新任务', refs: [link] },
        { op: 'complete', id: 'Y', evidence: '无效' },
      ] }), /Use dependsOn/)
      assert.deepEqual(ensureTodo(pi, ctx), before)
      assert.equal(resolveWork(ctx, ref).title, '原任务')
    }
  }
})

test('执行中修订按稳定引用要求分批复验，归档恢复不能绕过，也不影响另一清单的同名任务', () => {
  const { pi, ctx } = makeHost()
  const { version, listId } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'X', title: '原任务' }, { op: 'start', id: 'X' },
  ] })
  const edit = { op: 'update', id: 'X', goal: '新范围' }
  const done = { op: 'complete', id: 'X', evidence: '已验证' }
  assert.throws(() => applyChanges(pi, ctx, { version, changes: [
    edit, { op: 'archive' }, { op: 'restore', listId }, done,
  ] }), /Reverify active edits separately/)
  assert.equal(readTodo(pi, ctx, { id: 'X' }).item!.goal, undefined)
  const other = applyChanges(pi, ctx, { version, changes: [
    edit, { op: 'archive' }, { op: 'add', id: 'X', title: '另一清单' }, done,
  ] })
  assert.equal(other.counts.completed, 1)
  const restored = applyChanges(pi, ctx, { version: other.version, changes: [{ op: 'restore', listId }] })
  assert.equal(readTodo(pi, ctx, { id: 'X' }).item!.reverify, true)
  applyChanges(pi, ctx, { version: restored.version, changes: [done] })
})

test('指定来源补证只记本次明确复核的来源，未复核的旧版本仍提示变化', () => {
  const { pi, ctx, a, b, review, publish } = linkedPair()
  const original = { [a]: review(a).version, [b]: review(b).version }
  applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'W', title: '联调', refs: [a, b] },
    { op: 'complete', id: 'W', evidence: '首次验证' },
  ] })
  publish(2)
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'W', evidence: '仅甲', reviews: [review(a)] }] })
  const item = readTodo(pi, ctx, { id: 'W', detail: true }).item!
  assert.deepEqual(item.evidence!.versions, original)
  assert.deepEqual(item.evidence!.supplements![0].versions, { [a]: review(a).version })
  assert.ok(item.warnings!.some((w) => w.startsWith('Changed ' + b)))
  assert.equal(ensureTodo(pi, ctx).active!.tasks[0].baseline![b].version, original[b])
})

test('空详情不创建索引或文件，非法分类和结构仍拒绝', () => {
  const { pi, ctx } = makeHost()
  const dir = storeDir(ctx.sessionManager.getSessionId())
  const files = () => existsSync(dir) ? readdirSync(dir) : []
  for (const detail of [null, [], false, { unknown: [] }, { constraints: '' }, { acceptance: [{}] }])
    assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'add', title: '无效', detail: detail as any }] }))
  assert.equal(ensureTodo(pi, ctx).version, 0)
  applyChanges(pi, ctx, { changes: [{}, { acceptance: [] }, {
    constraints: [], suggestions: [], acceptance: [],
  }].map((detail) => ({ op: 'add', title: '空详情', detail })) })
  assert.ok(readTodo(pi, ctx).items!.every((item) => !item.detail))
  assert.deepEqual(files(), [])
})

test('绕过工具参数校验也不能指定条目 ID、全量替换或混用字段', () => {
  const { pi, ctx } = makeHost()
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'custom', title: '任务' }] })
  const before = ensureTodo(pi, ctx)
  const attempt = (change: any) => applyChanges(pi, ctx, { version, changes: [change] })
  const update = { op: 'update', id: 'custom' }
  const add = { op: 'add', section: 'acceptance', text: '新增' }
  for (const entry of [{ text: 'x' }, { id: 'A1', text: 'x' }, { ref: 'D1' }])
    assert.throws(() => attempt({ op: 'add', title: '新', detail: { acceptance: [entry] } }), /strings only/)
  for (const extra of [{ id: 'A1' }, { id: '' }, { ref: 'D1' }, { to: 'constraints' }])
    assert.throws(() => attempt({ ...update, detailPatch: [{ ...add, ...extra }] }), /detailPatch.add/)
  for (const detail of [{}, { constraints: [] }, { acceptance: ['x'] }])
    assert.throws(() => attempt({ ...update, detail }), /Use detailPatch/)
  assert.throws(() => attempt({ ...update, detail: {}, detailPatch: [add] }), /Use detailPatch/)
  assert.throws(() => attempt({ op: 'add', title: '新', detailPatch: [add] }), /requires update/)
  assert.throws(() => attempt({ ...update, detailPatch: [] }), /non-empty/)
  assert.throws(() => attempt({ ...update, detailPatch: [
    { op: 'remove', section: 'constraints', id: 'C1' },
  ] }), /Item not found in this section/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
})

test('首次追加、移动、修改按当前分类保留 ID，同批清空后不复用已删除的 ID', () => {
  const { pi, ctx } = makeHost()
  const created = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'X', title: '任务' }, { op: 'add', id: 'Y', title: '独立编号' },
  ] })
  const add = { op: 'add', section: 'constraints', text: '新增' } as const
  const update = (detailPatch: TaskChange['detailPatch'], id = 'X') => ({ op: 'update', id, detailPatch })
  const { version } = applyChanges(pi, ctx, { version: created.version, changes: [
    update([add, { op: 'move', section: 'constraints', id: 'C1', to: 'acceptance' }]),
    update([{ op: 'replace', section: 'acceptance', id: 'C1', text: '已修改' }]),
  ] })
  const doc = (i: number) => readDocument(ctx, ensureTodo(pi, ctx).active!.tasks[i].detail!)
  assert.deepEqual(doc(0).acceptance, [{ id: 'C1', text: '已修改' }])
  assert.throws(() => applyChanges(pi, ctx, { version, changes: [
    update([{ op: 'remove', section: 'constraints', id: 'C1' }]),
  ] }), /Item not found in this section/)
  applyChanges(pi, ctx, { version, changes: [
    update([{ op: 'remove', section: 'acceptance', id: 'C1' }]),
    update([add, { op: 'remove', section: 'constraints', id: 'C2' }]),
    update([add], 'Y'),
    update([add]),
  ] })
  assert.deepEqual(doc(0).constraints, [{ id: 'C3', text: '新增' }])
  assert.deepEqual(doc(1).constraints, [{ id: 'C1', text: '新增' }])
})

test('相同内容的暂存文件不能掩盖已有详情丢失或损坏，整批回滚且不通知', () => {
  const { pi, ctx, emitted } = makeHost()
  const detail = { constraints: ['原始'] }
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'X', title: '任务', detail }] })
  const before = ensureTodo(pi, ctx)
  const file = detailPath(ctx, before.active!.tasks[0].detail!)
  const count = emitted.length
  const attempt = () => applyChanges(pi, ctx, { version, changes: [
    { op: 'add', title: '相同内容', detail },
    { op: 'update', id: 'X', detailPatch: [{ op: 'add', section: 'acceptance', text: '新增' }] },
  ] })
  rmSync(file)
  assert.throws(attempt, /Detail file missing/)
  assert.equal(existsSync(file), false)
  writeFileSync(file, '损坏')
  assert.throws(attempt, /Detail checksum mismatch/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
  assert.equal(emitted.length, count)
})

test('追加详情仍遵守 300 项和 256 KiB 上限', () => {
  const { pi, ctx } = makeHost()
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'X', title: '任务', detail: { constraints: Array(300).fill('x') } },
    { op: 'add', id: 'Y', title: '大文本' },
  ] })
  const before = ensureTodo(pi, ctx)
  for (const [id, text, count] of [['X', 'x', 1], ['Y', '界'.repeat(32000), 3]] as const)
    assert.throws(() => applyChanges(pi, ctx, { version, changes: [
      { op: 'update', id, detailPatch: Array(count).fill({ op: 'add', section: 'acceptance', text }) },
    ] }), /300 items or 256 KiB/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
})

test('整批校验失败不发布任何详情，成功时先发布文件再写入会话', () => {
  const { pi, ctx, a, review, publish } = linkedPair()
  const dir = storeDir(ctx.sessionManager.getSessionId())
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'W', title: '验收', refs: [a], detail: { constraints: ['原始详情'] } },
  ] })
  publish(2)
  const files = readdirSync(dir)
  const state = ensureTodo(pi, ctx)
  const edits: TaskChange[] = [
    { op: 'add', id: 'X', title: '新增', detail: { acceptance: ['新任务正文'] } },
    { op: 'update', id: 'W', detailPatch: [{ op: 'replace', section: 'constraints', id: 'C1', text: '新约束' }] },
    { op: 'update', id: 'W', detailPatch: [{ op: 'add', section: 'acceptance', text: '补充内容' }] },
  ]
  const save = pi.appendEntry
  let writes = 0
  pi.appendEntry = (key: string, value: any) => {
    if (key === STATE_KEY) {
      writes++
      for (const task of value.value.active.tasks)
        assert.ok(existsSync(detailPath(ctx, task.detail)))
    }
    return save(key, value)
  }
  const complete = { op: 'complete', id: 'W', evidence: '本次验证' }
  for (const [last, pattern] of [[{ op: 'start', id: 'missing' }, /Unknown task/], [complete, /Review required/]] as const) {
    assert.throws(() => applyChanges(pi, ctx, { version, changes: [...edits, last] }), pattern)
    assert.deepEqual(readdirSync(dir), files)
    assert.deepEqual(ensureTodo(pi, ctx), state)
    assert.equal(writes, 0)
  }
  applyChanges(pi, ctx, { version, changes: [...edits, { ...complete, reviews: [review(a)] }] })
  assert.equal(writes, 1)
  assert.match(readTodo(pi, ctx, { id: 'W', detail: true }).detailText!, /新约束[\s\S]*补充内容/)
})

test('详情文件发布冲突时不写入会话或发布工作引用', () => {
  const { pi, ctx, sm, emitted } = makeHost()
  const detail = { acceptance: ['仅测试目录中的冲突文件'] }
  const index = makeDetail(ctx, detail)
  writeFileSync(detailPath(ctx, index), '冲突内容')
  const leaf = sm.getLeafId()
  assert.throws(() => applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'X', title: '不能提交', detail },
  ] }), /Existing file differs/)
  assert.equal(sm.getLeafId(), leaf)
  assert.equal(ensureTodo(pi, ctx).active, undefined)
  assert.equal(emitted.some((e) => e.channel === 'work:changed'), false)
})

test('独立任务：批量增改、依赖完成、版本校验与按需读取详情', () => {
  const { pi, ctx } = makeHost()
  let r = applyChanges(pi, ctx, {
    changes: [
      {
        op: 'add',
        id: 'A',
        title: '准备环境',
        detail: { acceptance: ['绝密验收文本-ALPHA'], suggestions: ['绝密建议-BETA'] },
      },
      { op: 'add', id: 'B', title: '实现功能', dependsOn: ['A'] },
      { op: 'add', id: 'C', title: '独立收尾' },
    ],
  })
  assert.equal(r.version, 1)
  assert.deepEqual(
    r.applied.map((a) => a.id),
    ['A', 'B', 'C'],
  )
  const def = readTodo(pi, ctx)
  assert.equal(def.version, 1)
  assert.equal(def.counts?.pending, 3)
  const defJson = JSON.stringify(def)
  assert.equal(defJson.includes('绝密验收文本-ALPHA'), false)
  assert.equal(defJson.includes('绝密建议-BETA'), false)
  const aSummary = def.items?.find((x) => x.id === 'A')
  assert.equal(aSummary?.detail?.counts.acceptance, 1)
  assert.match(aSummary?.detail?.file ?? '', /[a-f0-9]{64}\.md$/)
  assert.equal(JSON.stringify(readTodo(pi, ctx, { id: 'A' })).includes('绝密验收文本-ALPHA'), false)
  const full = readTodo(pi, ctx, { id: 'A', detail: true })
  assert.match(full.detailText ?? '', /绝密验收文本-ALPHA/)
  assert.match(full.detailText ?? '', /绝密建议-BETA/)
  const onlySuggestion = readTodo(pi, ctx, { id: 'A', section: 'suggestions' })
  assert.match(onlySuggestion.detailText ?? '', /绝密建议-BETA/)
  assert.equal((onlySuggestion.detailText ?? '').includes('绝密验收文本-ALPHA'), false)

  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'B' }] }), /Incomplete dependencies/)
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'start', id: 'B' }] }), /Incomplete dependencies/)
  assert.throws(
    () => applyChanges(pi, ctx, { changes: [{ op: 'update', id: 'C', title: '改名' }] }),
    /Missing version/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: 99, changes: [{ op: 'update', id: 'C', title: '改名' }] }),
    /Stale version/,
  )
  // 批量原子性：任一项失败整批不保存
  assert.throws(
    () =>
      applyChanges(pi, ctx, {
        version: 1,
        changes: [
          { op: 'complete', id: 'B' },
          { op: 'complete', id: 'A' },
        ],
      }),
    /Incomplete dependencies/,
  )
  assert.equal(ensureTodo(pi, ctx).version, 1)
  assert.equal(readTodo(pi, ctx).counts?.completed, 0)

  r = applyChanges(pi, ctx, {
    version: 1,
    changes: [
      { op: 'complete', id: 'A' },
      { op: 'update', id: 'C', title: '独立收尾（改名）' },
      { op: 'start', id: 'B' },
    ],
  })
  assert.equal(r.version, 2)
  assert.equal(r.counts.completed, 1)
  assert.equal(r.counts.in_progress, 1)
  assert.equal(JSON.stringify(r).includes('绝密'), false)
  r = applyChanges(pi, ctx, { version: 2, changes: [{ op: 'block', id: 'B', reason: '等待外部依赖' }] })
  let b = ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'B')!
  assert.equal(b.status, 'blocked')
  assert.equal(b.blockReason, '等待外部依赖')
  applyChanges(pi, ctx, { changes: [{ op: 'unblock', id: 'B' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'B')!.status, 'pending')

  // 依赖环、父子层级与继承依赖校验
  let v = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, {
    version: v,
    changes: [
      { op: 'add', id: 'X', title: '父节点 X' },
      { op: 'add', id: 'Y', title: '节点 Y', dependsOn: ['X'] },
    ],
  })
  v = ensureTodo(pi, ctx).version
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'X', dependsOn: ['Y'] }] }),
    /cycle/,
  )
  assert.equal(ensureTodo(pi, ctx).version, v)
  applyChanges(pi, ctx, { version: v, changes: [{ op: 'add', id: 'CH', title: '子项', parentId: 'X' }] })
  v = ensureTodo(pi, ctx).version
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'CH', dependsOn: ['X'] }] }),
    /ancestor/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'X', dependsOn: ['CH'] }] }),
    /descendant/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'X', parentId: 'CH' }] }),
    /Parent cycle/,
  )
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'cancel', id: 'X' }] }), /subtasks/)
  // 子项完成后父任务仍需单独完成
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'CH' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'X')!.status, 'pending')
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'X' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'X')!.status, 'completed')
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'DEP', title: '依赖者', dependsOn: ['Y'] }] })
  v = ensureTodo(pi, ctx).version
  assert.throws(() => applyChanges(pi, ctx, { version: v, changes: [{ op: 'remove', id: 'X' }] }), /subtasks/)
  assert.throws(() => applyChanges(pi, ctx, { version: v, changes: [{ op: 'remove', id: 'Y' }] }), /Dependent tasks/)
})

test('复制分叉：解除执行者绑定并待接手，已完成保留证据与详情副本', () => {
  const { pi, ctx, sm } = makeHost()
  const { listId } = applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'F1', title: '先做', detail: { constraints: ['F1 详情正文'] } },
      { op: 'add', id: 'F2', title: '执行中', dependsOn: ['F1'] },
      { op: 'complete', id: 'F1', evidence: 'F1 已完成证据' },
      { op: 'start', id: 'F2' },
    ],
  })
  const forkSm = SessionManager.forkFrom(sm.getSessionFile(), home, home)
  assert.notEqual(forkSm.getSessionId(), sm.getSessionId())
  restoreCopies({ sessionManager: forkSm })
  const forkBus = makeEvents()
  const forkPi: any = {
    appendEntry: (key: string, data: any) => forkSm.appendCustomEntry(key, data),
    events: forkBus.events,
  }
  const forkCtx: any = { sessionManager: forkSm, hasUI: false, mode: 'print' }
  const st = ensureTodo(forkPi, forkCtx)
  assert.equal(st.ownerSessionId, forkSm.getSessionId())
  const t1 = st.active!.tasks.find((t) => t.id === 'F1')!
  const t2 = st.active!.tasks.find((t) => t.id === 'F2')!
  assert.equal(t1.status, 'completed')
  assert.equal(t1.agentId, undefined) // 完成时已解除绑定
  assert.equal(t1.evidence?.text, 'F1 已完成证据')
  assert.equal(t2.status, 'pending')
  assert.equal(t2.takeover, true)
  assert.equal(t2.agentId, undefined)
  const forkListId = st.active!.listId
  assert.notEqual(forkListId, listId)
  const inherited = workRef('todo:' + listId, 'F1', t1.workId)
  assert.throws(() => resolveWork(forkCtx, inherited))
  assert.equal(resolveWork(ctx, inherited).id, 'F1')
  assert.equal(resolveWork(forkCtx, workRef('todo:' + forkListId, 'F1', t1.workId)).id, 'F1')
  assert.equal(st.active!.sourceListId, listId)
  assert.match(readTodo(forkPi, forkCtx, { id: 'F1', detail: true }).detailText ?? '', /F1 详情正文/)
  const before = st.version
  assert.equal(ensureTodo(forkPi, forkCtx).version, before)
  assert.equal(ensureTodo(forkPi, forkCtx).active!.listId, forkListId)
})

test('插件装配：仅注册两个独立工具', async () => {
  const h = makeHost()
  const bus = makeEvents()
  const tools: any[] = []
  const commands: any[] = []
  const handlers = new Map<string, Function[]>()
  const pi: any = {
    appendEntry: (key: string, data: any) => h.sm.appendCustomEntry(key, data),
    events: bus.events,
    registerTool: (tool: any) => tools.push(tool),
    registerCommand: (name: string, opts: any) => commands.push({ name, ...opts }),
    on: (event: string, handler: Function) => {
      const arr = handlers.get(event) ?? []
      arr.push(handler)
      handlers.set(event, arr)
      return () => {}
    },
  }
  todoExtension(pi)
  assert.ok(tools.find((t) => t.name === 'todo_read'))
  assert.ok(tools.find((t) => t.name === 'todo_update'))
  const todoCommand = commands.find((c) => c.name === 'todo')
  assert.ok(todoCommand)
  const ctx: any = { sessionManager: h.sm, hasUI: false, mode: 'print' }
  assert.equal(tools.length, 2)
  for (const tool of tools) {
    assert.equal('promptGuidelines' in tool || 'promptSnippet' in tool, false)
    assert.doesNotMatch(JSON.stringify([tool.description, tool.parameters]), /[一-龥]/)
  }
  assert.equal(todoCommand.getArgumentCompletions('imp'), null)
  for (const start of handlers.get('session_start') ?? []) await start({}, ctx)
  await todoCommand.handler('add 命令独立写入', ctx)
  const read = await tools[0].execute('read', {}, undefined, undefined, ctx)
  assert.match(read.content[0].text, /命令独立写入/)
  const model = JSON.parse(read.content[0].text)
  assert.equal(model.title, undefined)
  assert.equal(model.goal, undefined)
  assert.match(renderReadText(read.details), /独立任务清单/)
  assert.equal(resolveWork(ctx, read.details.items[0].ref).globalGoal, 'Independent tasks')
  assert.equal(resolveWork(ctx, read.details.items[0].ref).offline, false)
})
test('中文 TUI 渲染：进度、层级、折叠与控制序列清理', () => {
  const { pi, ctx } = makeHost()
  applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'P', title: '父任务\x1b[31m危险\x07\u202e', detail: { acceptance: ['x'] } },
      { op: 'add', id: 'K1', title: '子任务一', parentId: 'P' },
      { op: 'add', id: 'K2', title: '子任务二', parentId: 'P' },
      { op: 'add', id: 'TA', title: '待接手任务' },
    ],
  })
  applyChanges(pi, ctx, {
    changes: [
      { op: 'complete', id: 'K1' },
      { op: 'complete', id: 'K2' },
      { op: 'complete', id: 'P' },
    ],
  })
  const st = ensureTodo(pi, ctx)
  const treeArr = treeLines(st.active!.tasks, { fold: false })
  const panelArr = panelLines(st)
  const tree = treeArr.join('\n')
  const panel = panelArr.join('\n')
  for (const line of [...treeArr, ...panelArr]) {
    assert.equal(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(line), false)
  }
  for (const text of [tree, panel]) assert.match(text, /完成|待接手|子任务/)
  assert.match(panel, /待办 v\d+/)
  assert.match(panel, /进度/)
  assert.match(tree, /已批准|待接手/)
  const folded = treeLines(st.active!.tasks, { fold: true }).join('\n')
  assert.match(folded, /已折叠 2 项子任务/)
  assert.equal(folded.includes('子任务一'), false)
  assert.equal(folded.includes('待接手任务'), true)
  assert.match(folded, /待接手/)
  assert.equal(safeText('a\x1b[2Jb\x07c\u202ed', 50).includes('\x1b'), false)
  // 更新回执不回显标题与详情文本
  const r = applyChanges(pi, ctx, {
    changes: [{ op: 'add', id: 'Z', title: '秘密标题', detail: { acceptance: ['秘密详情'] } }],
  })
  const updatedText = renderUpdateText(r)
  assert.equal(updatedText.includes('秘密详情'), false)
  assert.equal(updatedText.includes('秘密标题'), false)
})

test('已导入清单可恢复、独立编辑和复验，旧证据与历史来源保留', () => {
  const { pi, ctx } = makeHost()
  const { listId } = applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'T', title: '历史任务', detail: { constraints: ['保留'] } },
      { op: 'complete', id: 'T', evidence: '原结果' },
    ],
  })
  const old = ensureTodo(pi, ctx)
  Object.assign(old.active!, { source: 'plan', planId: 'old', approvalId: 'old-1' })
  old.active!.tasks[0].detail = makeDetail(ctx, { constraints: [{ ref: 'D1' }] }, { D1: '保留' })
  const original = { text: '原结果', version: 0, at: 123 }
  Object.assign(old.active!.tasks[0], { approved: true, origin: 'plan', evidence: original })
  old.imports['old-1'] = { planId: 'old', approvalId: 'old-1', revision: 1, listId: listId!, importedAt: 1 }
  saveState(pi, ctx, STATE_KEY, old)
  const archive = applyChanges(pi, ctx, { version: old.version, changes: [{ op: 'archive' }] })
  assert.throws(() => resolveWork(ctx, workRef('todo:' + listId, 'T', old.active!.tasks[0].workId)))
  const restored = applyChanges(pi, ctx, { version: archive.version, changes: [{ op: 'restore', listId }] })
  const edited = applyChanges(pi, ctx, {
    version: restored.version,
    changes: [
      { op: 'reopen', id: 'T' },
      {
        op: 'update',
        id: 'T',
        title: '新标题',
        goal: '独立目标',
        detailPatch: [{ op: 'add', section: 'acceptance', text: '新增验收' }],
      },
      { op: 'add', id: 'N', title: '新增顶层' },
    ],
  })
  const current = readTodo(pi, ctx, { id: 'T', detail: true })
  assert.equal(current.item?.title, '新标题')
  assert.match(current.detailText!, /保留/)
  assert.match(current.detailText!, /新增验收/)
  assert.equal(current.item?.reverify, true)
  const complete = { op: 'complete', id: 'T', evidence: '本次结果' }
  assert.throws(() => applyChanges(pi, ctx, { changes: [complete] }), /version/)
  assert.throws(
    () => applyChanges(pi, ctx, { version: edited.version, changes: [{ ...complete, evidence: '原结果' }] }),
    /fresh evidence/,
  )
  applyChanges(pi, ctx, { version: edited.version, changes: [complete] })
  const state = ensureTodo(pi, ctx)
  assert.deepEqual(state.imports, old.imports)
  const { supplements, ...first } = state.active!.tasks[0].evidence!
  assert.deepEqual(first, original)
  assert.equal(supplements?.[0].text, '本次结果')
})

test('多来源、分类读取、验收版本、活跃参与者及迟到报告均独立于状态', () => {
  const { pi, ctx, events } = makeHost()
  const group = 'external:x'
  const a = workRef(group, 'A'),
    b = workRef(group, 'B')
  const publish = (suggestion: string) =>
    publishGroup(pi, ctx, group, [
      {
        id: 'A',
        title: '搜索',
        revision: 1,
        constraints: ['全局限制'],
        detail: makeDetail(ctx, {
          constraints: ['搜索限制'],
          suggestions: [suggestion],
          acceptance: ['搜索验收'],
        }),
      },
      {
        id: 'B',
        title: '排序',
        revision: 1,
        refs: [a],
        detail: makeDetail(ctx, { acceptance: ['排序验收'] }),
      },
    ])
  publish('建议一')
  const { listId } = applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'W', title: '联调', refs: [a, b, a], detail: { acceptance: ['自写验收'] } },
      { op: 'add', id: 'D', title: '依赖', dependsOn: ['W'] },
    ],
  })
  const own = workRef('todo:' + listId, 'W', ensureTodo(pi, ctx).active!.tasks[0].workId)
  const summary = readTodo(pi, ctx)
  assert.equal(summary.items![0].ref, own)
  assert.deepEqual(resolveWork(ctx, own).refs, [a, b])
  assert.deepEqual(
    summary.items![0].refs!.map((r) => r.ref),
    [a, b],
  )
  assert.doesNotMatch(JSON.stringify(summary), /自写验收|搜索验收|全局限制|建议一/)
  assert.match(renderReadText(summary), /搜索/)
  assert.match(renderReadText(summary), new RegExp(own))
  const part = readTodo(pi, ctx, { id: 'W', ref: a, section: 'constraints' })
  assert.match(part.workText!, /全局限制[\s\S]*搜索限制/)
  assert.doesNotMatch(renderReadText(part), /建议一|搜索验收|自写验收/)
  assert.match(readTodo(pi, ctx, { id: 'W', section: 'acceptance' }).detailText!, /自写验收/)
  assert.throws(() => readTodo(pi, ctx, { id: 'D', ref: b }), /Unlinked ref/)
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'W' }] }), /evidence/)
  let state = 'running'
  events.on('work:participants', ({ ref, reply }) => {
    if (ref !== own && ref !== a) return
    reply(
      ['x', 'y'].map((id) => ({
        id,
        role: 'worker',
        state,
        run: 1,
        versions: { [a]: before },
        result: state === 'done' ? '迟到' : undefined,
      })),
    )
  })
  const before = resolveWork(ctx, a).version
  const done = applyChanges(pi, ctx, {
    changes: [
      { op: 'complete', id: 'W', evidence: '联调通过' },
      { op: 'complete', id: 'D' },
    ],
  })
  assert.match(renderUpdateText(done), /仍活跃.*x.*y/)
  state = 'done'
  publish('建议二')
  const latest = readTodo(pi, ctx, { id: 'W', detail: true })
  assert.equal(latest.version, done.version)
  assert.equal(latest.item!.participants!.length, 2)
  const defaultRead = readTodo(pi, ctx)
  assert.deepEqual(defaultRead.items![0].participants![0], {
    id: 'x',
    run: 1,
    role: 'worker',
    state: 'done',
    versions: { [a]: before },
  })
  for (const result of [latest, defaultRead, readTodo(pi, ctx, { id: 'W' })]) {
    assert.doesNotMatch(JSON.stringify(result), /迟到/)
    assert.doesNotMatch(renderReadText(result), /迟到/)
    assert.match(renderReadText(result), new RegExp(before))
  }
  assert.equal(latest.item!.status, 'completed')
  assert.equal(readTodo(pi, ctx, { id: 'D' }).item!.status, 'completed')
  assert.deepEqual(latest.item!.refs![0].changedSections, ['suggestions'])
  assert.match(renderReadText(latest), /版本变化.*实现建议/)
  assert.equal(latest.item!.evidence!.versions![a], before)
  applyChanges(pi, ctx, {
    changes: [
      {
        op: 'complete',
        id: 'W',
        evidence: '复查通过',
        verifiedVersions: { [a]: resolveWork(ctx, a).version },
      },
    ],
  })
  const after = readTodo(pi, ctx, { id: 'W', detail: true }).item!
  assert.equal(after.evidence!.text, '联调通过')
  assert.equal(after.evidence!.versions![a], before)
  assert.equal(after.evidence!.supplements![0].versions![a], resolveWork(ctx, a).version)
  publishGroup(pi, ctx, group, [])
  assert.match(renderReadText(readTodo(pi, ctx)), /不可用/)
  assert.equal(readTodo(pi, ctx, { id: 'W' }).item!.status, 'completed')
})

test('读取 v3 后来源升至 v4，原清单版本提交和补证均不能隐式确认 v4', () => {
  const { pi, ctx } = makeHost()
  const group = 'fixture:versions'
  const ref = workRef(group, 'T2')
  const other = workRef(group, 'T3')
  const publish = (revision: number) =>
    publishGroup(pi, ctx, group, [
      { id: 'T2', title: '搜索 ' + revision, revision },
      { id: 'T3', title: '排序 ' + revision, revision },
    ])
  publish(3)
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'W1', title: '联调', refs: [ref, other] }] })
  const read = () => readTodo(pi, ctx, { id: 'W1', detail: true })
  const original = read()
  const v3 = original.item!.refs![0].version!
  const old = structuredClone(ensureTodo(pi, ctx).active!.tasks[0].baseline)
  publish(4)
  const v4 = resolveWork(ctx, ref).version
  assert.notEqual(v3, v4)
  const complete = (evidence: string, verifiedVersions?: Record<string, string>, version = read().version) =>
    applyChanges(pi, ctx, { version, changes: [{ op: 'complete', id: 'W1', evidence, verifiedVersions }] })
  for (const invalid of [
    { [ref]: 'fake' },
    { [ref]: resolveWork(ctx, other).version },
    { bad: v4 },
    { [ref]: 3 },
    {},
    [],
    null,
    { [ref]: v4, bad: v4 },
  ]) {
    assert.throws(() => complete('无效', invalid as any), /verifiedVersions/)
    assert.equal(read().version, original.version)
  }
  assert.throws(() => complete('', { [ref]: v3 }), /evidence/)
  assert.throws(() => complete('按旧版本验证', undefined, original.version), /Review required/)
  assert.throws(() => complete('只验证一项', { [ref]: v4 }), /Review required/)
  assert.deepEqual(ensureTodo(pi, ctx).active!.tasks[0].baseline, old)
  publish(3)
  complete('按旧版本验证')
  publish(4)
  assert.equal(read().item!.evidence!.versions![ref], v3)
  assert.equal(read().item!.status, 'completed')
  complete('补充原测试')
  complete('明确提交旧版本', { [ref]: v3 })
  assert.deepEqual(ensureTodo(pi, ctx).active!.tasks[0].baseline, old)
  assert.deepEqual(
    read().item!.evidence!.supplements!.map((e) => e.versions![ref]),
    [v3, v3],
  )
  assert.match(renderReadText(read()), /版本变化/)
  complete('复验搜索', { [ref]: v4 })
  const result = read()
  assert.deepEqual(result.item!.evidence!.supplements!.at(-1)!.versions, { [ref]: v4 })
  assert.equal(result.item!.evidence!.versions![ref], v3)
  assert.ok(!result.warnings?.some((w) => w.startsWith('Changed ' + ref + ' ')))
  assert.ok(result.warnings?.some((w) => w.startsWith('Changed ' + other + ' ')))
})

test('基线和最新版本之间的历史指纹仅可用于对应来源，不清除新版本提示', () => {
  const { pi, ctx } = makeHost()
  const group = 'fixture:history'
  const ref = workRef(group, 'T')
  const publish = (revision: number) =>
    publishGroup(pi, ctx, group, [{ id: 'T', revision, title: '版本' + revision }])
  publish(2)
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'W', title: '测试', refs: [ref] }] })
  publish(3)
  const v3 = resolveWork(ctx, ref).version
  publish(4)
  const historical = { op: 'status', id: 'W', status: 'completed', evidence: '第三版', verifiedVersions: { [ref]: v3 } }
  assert.throws(() => applyChanges(pi, ctx, { version, changes: [historical] }), /Review required/)
  const done = applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'W', evidence: '第四版',
    verifiedVersions: { [ref]: resolveWork(ctx, ref).version } }] })
  publish(5)
  const result = applyChanges(pi, ctx, {
    version: done.version,
    changes: [
      { op: 'status', id: 'W', status: 'completed', evidence: '第三版', verifiedVersions: { [ref]: v3 } },
    ],
  })
  assert.equal(readTodo(pi, ctx, { id: 'W', detail: true }).item!.evidence!.supplements![0].versions![ref], v3)
  assert.match(renderUpdateText(result), /版本变化/)
})

test('引用更新和校验按批提交，清除引用不改写自有详情', () => {
  const { pi, ctx } = makeHost()
  const ref = workRef('external:y', 'K')
  publishGroup(pi, ctx, 'external:y', [{ id: 'K', title: '来源', revision: 1 }])
  const { version } = applyChanges(pi, ctx, {
    changes: [{ op: 'add', id: 'W', title: '自有', detail: { constraints: ['自有内容'] } }],
  })
  const update = (refs: string[], v = version) =>
    applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'W', refs }] })
  for (const invalid of [[ref, 'bad'], [''], [1], ref, null]) assert.throws(() => update(invalid as any))
  assert.equal(readTodo(pi, ctx).version, version)
  const r = update([ref])
  assert.equal(readTodo(pi, ctx).items![0].refs![0].ref, ref)
  update([], r.version)
  assert.match(readTodo(pi, ctx, { id: 'W', detail: true }).detailText!, /自有内容/)
  assert.throws(() => readTodo(pi, ctx, { id: 'W', ref }))
})

test('批量更新后按新范围验收，发布移除项且不重复发布状态变化', () => {
  const { pi, ctx, emitted } = makeHost()
  const changes = () => emitted.filter((e) => e.channel === 'work:changed')
  const added = applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'P', title: '父任务' },
      { op: 'add', id: 'C', title: '子任务', parentId: 'P' },
    ],
  })
  assert.equal(changes().length, 1)
  const childRef = readTodo(pi, ctx, { id: 'C' }).item!.ref!
  const done = applyChanges(pi, ctx, {
    version: added.version,
    changes: [
      { op: 'update', id: 'C', goal: '新目标' },
      { op: 'complete', id: 'C', evidence: '已验证' },
    ],
  })
  assert.equal(readTodo(pi, ctx, { id: 'C' }).item!.status, 'completed')
  assert.equal(
    readTodo(pi, ctx, { id: 'C' }).item!.evidence!.taskVersion,
    resolveWork(ctx, childRef).revision,
  )
  assert.equal(changes().length, 2)
  const revised = applyChanges(pi, ctx, {
    version: done.version,
    changes: [{ op: 'update', id: 'P', goal: '更改范围' }],
  })
  assert.equal(readTodo(pi, ctx, { id: 'C' }).item!.reverify, true)
  const started = applyChanges(pi, ctx, { version: revised.version, changes: [{ op: 'start', id: 'C' }] })
  assert.equal(changes().length, 3)
  applyChanges(pi, ctx, {
    version: started.version,
    changes: [
      { op: 'cancel', id: 'C' },
      { op: 'remove', id: 'C' },
    ],
  })
  assert.throws(() => resolveWork(ctx, childRef))
  assert.equal(changes().length, 4)
})

test('委派子任务时继承上级工作索引，隔离兄弟任务和详情正文', () => {
  const { pi, ctx } = makeHost()
  const source = workRef('fixture:input', 'A')
  publishGroup(pi, ctx, 'fixture:input', [{ id: 'A', title: '全局来源', revision: 1 }])
  applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'P', title: '父任务', refs: [source], detail: { constraints: ['上级细则'] } },
      { op: 'add', id: 'C', title: '子任务', parentId: 'P' },
      { op: 'add', id: 'B', title: '兄弟任务', parentId: 'P' },
    ],
  })
  const child = readTodo(pi, ctx, { id: 'C' }).item!
  const handoff = expandWork(ctx, [child.ref!])
  assert.deepEqual(
    handoff.map((t) => t.id),
    ['C', 'P', 'A'],
  )
  assert.equal(handoff[1].detail?.counts.constraints, 1)
  assert.doesNotMatch(JSON.stringify(handoff), /兄弟任务|上级细则/)
})

test('来源已移除时拒绝新增或补充证据，保留既有状态和验收记录', () => {
  const { pi, ctx } = makeHost()
  const group = 'external:removed'
  const ref = workRef(group, 'T2')
  publishGroup(pi, ctx, group, [{ id: 'T2', title: '来源', revision: 1 }])
  const original = resolveWork(ctx, ref).version
  applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'W1', title: '未验收', refs: [ref] },
      { op: 'add', id: 'W2', title: '已验收', refs: [ref] },
      { op: 'complete', id: 'W2', evidence: '有效验收' },
    ],
  })
  publishGroup(pi, ctx, group, [])
  const before = ensureTodo(pi, ctx)
  for (const id of ['W1', 'W2']) {
    for (const verifiedVersions of [undefined, { [ref]: original }]) {
      assert.throws(
        () =>
          applyChanges(pi, ctx, {
            changes: [{ op: 'complete', id, evidence: '失效后提交', verifiedVersions }],
          }),
        /removed or outside this branch/,
      )
    }
  }
  assert.deepEqual(ensureTodo(pi, ctx), before)
})

test('多项变化整批拒绝，只返回分类索引，完整重提后区分不适用和已验证', () => {
  const { pi, ctx } = makeHost()
  const group = 'external:reviews'
  const [a, b, c] = ['A', 'B', 'C'].map((key) => workRef(group, key))
  const publish = (revision: number) => publishGroup(pi, ctx, group, [
    { id: 'A', title: '来源甲', revision, refs: [b], constraints: ['全局' + revision] },
    { id: 'B', title: '来源乙', revision, detail: makeDetail(ctx, { acceptance: ['验收正文' + revision] }) },
    { id: 'C', title: '不变', revision: 1 },
  ])
  publish(1)
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'X', title: '本地', detail: { acceptance: ['原文'] } },
    { op: 'add', id: 'Y', title: '联调', refs: [a, c] },
    { op: 'add', id: 'Z', title: '另一项', refs: [b] },
  ] })
  const before = ensureTodo(pi, ctx)
  const batch = (reviews?: any[]) => applyChanges(pi, ctx, { version, changes: [
    { op: 'update', id: 'X', detailPatch: [{ op: 'replace', section: 'acceptance', id: 'A1', text: '新正文' }] },
    { op: 'complete', id: 'X', evidence: '私有证据' },
    { op: 'complete', id: 'Y', evidence: '联调通过', reviews },
    { op: 'complete', id: 'Z', evidence: '已确认', verifiedVersions: reviews ? { [b]: resolveWork(ctx, b).version } : undefined },
  ] })
  publish(2)
  assert.throws(() => batch(), (e) => {
    assert.ok(e instanceof ReviewRequired)
    assert.deepEqual(e.changes.map(({ id, ref, sections }) => [id, ref, sections]), [
      ['Y', a, ['constraints']], ['Y', b, ['acceptance']], ['Z', b, ['acceptance']],
    ])
    assert.doesNotMatch(e.message, /[一-龥]|batch|listId/)
    return true
  })
  const rows = () => [
    { ref: a, version: resolveWork(ctx, a).version, evidence: '限制已验证' },
    { ref: b, version: resolveWork(ctx, b).version, reason: '仅适用于另一平台' },
  ]
  const stale = rows()
  for (const invalid of [[stale[0]], [stale[0], stale[0]], [{ ...stale[0], reason: '冲突' }], [{ ...stale[1], reason: ' ' }]])
    assert.throws(() => batch(invalid))
  publish(3)
  assert.throws(() => batch(stale), /Review required/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
  assert.match(readTodo(pi, ctx, { id: 'X', detail: true }).detailText!, /原文/)
  assert.equal(batch(rows()).counts.completed, 3)
  const read = () => readTodo(pi, ctx, { id: 'Y', detail: true }).item!
  assert.deepEqual(read().evidence!.reviews, rows())
  assert.deepEqual(read().evidence!.versions, { [a]: rows()[0].version, [c]: resolveWork(ctx, c).version })
  assert.doesNotMatch(JSON.stringify(readTodo(pi, ctx)), /仅适用于另一平台|限制已验证/)
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'Y', evidence: '补证' }] })
  assert.equal(read().evidence!.supplements![0].versions![b], undefined)
  publish(4)
  assert.equal(read().status, 'completed')
  const edited = applyChanges(pi, ctx, { version: ensureTodo(pi, ctx).version, changes: [
    { op: 'reopen', id: 'Y' }, { op: 'update', id: 'Y', goal: '修订目标' },
  ] })
  const redo = (reviews?: any[]) => applyChanges(pi, ctx, { version: edited.version,
    changes: [{ op: 'complete', id: 'Y', evidence: '本轮通过', reviews }] })
  assert.throws(() => redo(), /Review required/)
  assert.throws(() => redo(stale), /Review required/)
  redo(rows())
  assert.equal(read().evidence!.supplements!.at(-1)!.reviews![1].reason, '仅适用于另一平台')
})

test('菜单首次追加详情后可继续追加，留空取消不写入', async () => {
  const { pi, ctx } = makeHost()
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'X', title: '菜单测试' }] })
  const selections = ['菜单测试', '追加详情条目', '验收细节', '追加详情条目', '验收细节',
    '追加详情条目', '必须遵守', '返回', '返回']
  const inputs = ['  首项  ', '第二项', '   ']
  const notes: string[] = []
  ctx.hasUI = true
  ctx.ui = {
    select: async (_title: string, options: string[]) => {
      const choice = selections.shift()
      return choice && options.find((option) => option.includes(choice))
    },
    input: async () => inputs.shift(),
    notify: (message: string) => notes.push(message),
  }
  await todoCommand(pi, ctx, 'show')
  assert.deepEqual(selections, [])
  assert.deepEqual(inputs, [])
  assert.equal(notes.length, 2)
  for (const note of notes) assert.match(note, /^已更新待办/)
  const state = ensureTodo(pi, ctx)
  assert.equal(state.version, version + 2)
  const index = state.active!.tasks[0].detail!
  assert.equal(index.revision, 2)
  assert.deepEqual(readDocument(ctx, index), {
    constraints: [], suggestions: [],
    acceptance: [{ id: 'A1', text: '首项' }, { id: 'A2', text: '第二项' }],
  })
})

test('详情校验错误给出具体中文提示，不暴露工具专用字段', () => {
  const { pi, ctx } = makeHost()
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'X', title: '任务' }] })
  const create = { op: 'add', title: '新任务' }
  const update = { op: 'update', id: 'X' }
  const patch = (item: unknown) => ({ ...update, detailPatch: [item] })
  const add = { op: 'add', section: 'acceptance', text: '内容' }
  const cases: [unknown, RegExp][] = [
    [{ ...update, detail: {} }, /已有任务请增量编辑详情/],
    [{ ...create, detailPatch: [add] }, /仅更新已有任务/],
    [{ ...create, detail: null }, /按分类填写/],
    [{ ...create, detail: { other: [] } }, /详情分类无效/],
    [{ ...create, detail: { acceptance: [{ text: '内容' }] } }, /文本条目.*自动分配/],
    [{ ...update, detailPatch: [] }, /至少一项详情变更/],
    [patch({ op: 'other' }), /详情编辑操作无效/],
    [patch({ ...add, section: 'other' }), /详情分类无效/],
    [patch({ ...add, id: 'A1' }), /请勿填写条目编号.*自动分配/],
    [patch({ ...add, ref: 'D1' }), /追加条目.*分类和正文/],
    [patch({ ...add, text: 42 }), /正文必须是文本/],
    [patch({ op: 'replace', section: 'acceptance' }), /修改条目.*条目编号和新正文/],
    [patch({ op: 'remove', section: 'acceptance' }), /删除条目.*当前分类和条目编号/],
    [patch({ op: 'remove', section: 'acceptance', id: '' }), /条目编号无效/],
    [patch({ op: 'move', section: 'acceptance' }), /移动条目.*条目编号和目标分类/],
    [patch({ op: 'move', section: 'acceptance', id: 'A1', to: 'other' }), /目标详情分类无效/],
  ]
  for (const [change, expected] of cases) {
    assert.throws(() => applyChanges(pi, ctx, { version, changes: [change as TaskChange] }), (err) => {
      const message = errorZh(err)
      assert.match(message, expected)
      assert.doesNotMatch(message.replace(/^第 1 项变更（X），/, ''), /[a-z]/i)
      return true
    })
  }
})

test('菜单在录入证据期间来源再变，拒绝过期复核', async () => {
  const { pi, ctx } = makeHost()
  const group = 'external:menu'
  const ref = workRef(group, 'M')
  const publish = (revision: number) => publishGroup(pi, ctx, group, [{ id: 'M', title: '目标' + revision, revision }])
  publish(1)
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'W', title: '测试', refs: [ref] }] })
  publish(2)
  const notes: string[] = []
  ctx.hasUI = true
  ctx.ui = {
    select: async () => '不适用',
    input: async () => { publish(3); return '本平台无关' },
    notify: (s: string) => notes.push(s),
  }
  await todoCommand(pi, ctx, 'done W')
  assert.match(notes.join(' '), /整批未保存/)
  assert.equal(readTodo(pi, ctx).items![0].status, 'pending')
  await todoCommand(pi, ctx, 'done W')
  const first = ensureTodo(pi, ctx).active!.tasks[0].evidence!
  assert.equal(first.reviews![0].version, resolveWork(ctx, ref).version)
  assert.deepEqual(first.versions, {})
})

test('工具参数按操作校验，旧状态调用兼容，中文简介可卸载并避开同名工具', async () => {
  const { pi, ctx, events } = makeHost()
  const registered: any[] = []
  const hooks: Record<string, Function> = {}
  pi.on = (key: string, fn: Function) => { hooks[key] = fn }
  pi.registerTool = (tool: any) => registered.push(tool)
  registerTools(pi)
  const [read, write] = registered
  const check = (changes: any[]) => Value.Check(write.parameters, { changes })
  for (const change of [{ op: 'add', title: 'New' }, { op: 'update', id: 'X' }]) {
    assert.equal(check([{ ...change, detail: { acceptance: ['Test'] } }]), change.op === 'add')
    assert.equal(check([{ ...change, detail: { acceptance: [{ id: 'A2', text: 'Verify' }] } }]), false)
    const add = { op: 'add', section: 'acceptance', text: 'Verify' }
    assert.equal(check([{ ...change, detailPatch: [add] }]), false)
    assert.equal(check([{ ...change, detailPatch: [{ ...add, id: 'A2' }] }]), false)
    assert.equal(check([{ ...change, detail: { acceptance: [{ id: 'A2' }] } }]), false)
    assert.equal(check([{ ...change, detail: { unknown: [] } }]), false)
  }
  for (const row of [{ op: 'add' }, { op: 'restore' }, { op: 'update' }, { op: 'complete' },
    { op: 'start', id: 'X', evidence: 'x' }, { op: 'bogus', id: 'X' }]) assert.equal(check([row]), false)
  assert.equal(check([]), false)
  const rows = Array(100).fill({ op: 'add', title: '一' })
  assert.equal(check(rows), true)
  // The limit applies after consecutive detail edits have been grouped.
  await assert.rejects(write.execute('limit', { changes: [...rows, rows[0]] }, undefined, undefined, ctx), /Change limit/)
  assert.equal(check([{ op: 'add_detail', id: 'X', section: 'acceptance', text: 'Verify' }]), true)
  assert.equal(check([{ op: 'add_detail', id: 'X', section: 'acceptance', itemId: 'A1', text: 'Verify' }]), false)
  assert.equal(check([{ op: 'move_detail', id: 'X', section: 'acceptance', to: 'constraints' }]), false)
  const prepared = write.prepareArguments({ changes: [
    { op: 'add', id: 'X', title: '用户标题', detail: { constraints: ['原样'] } },
    { op: 'status', id: 'X', status: 'in_progress' }, { op: 'status', id: 'X', status: 'pending' },
  ] })
  assert.equal(check(prepared.changes), true)
  const result = await write.execute('w', prepared, undefined, undefined, ctx)
  assert.equal(result.details.counts.pending, 1)
  assert.doesNotMatch(result.content[0].text, /[一-龥]/)
  const output = await read.execute('r', { id: 'X', detail: true }, undefined, undefined, ctx)
  const all = read.prepareArguments({ id: 'X', detail: true })
  assert.deepEqual(all, { id: 'X', section: 'all' })
  assert.equal(Value.Check(read.parameters, all), true)
  assert.deepEqual((await read.execute('all', all, undefined, undefined, ctx)).content, output.content)
  const only = read.prepareArguments({ id: 'X', detail: true, section: 'acceptance' })
  assert.deepEqual(only, { id: 'X', section: 'acceptance' })
  assert.doesNotMatch((await read.execute('only', only, undefined, undefined, ctx)).content[0].text, /原样/)
  assert.deepEqual(read.prepareArguments({ detail: false }), {})
  await assert.rejects(read.execute('invalid', { section: 'all' }, undefined, undefined, ctx), /requires id/)
  assert.match(output.content[0].text, /用户标题/)
  assert.match(output.content[0].text, /原样/)
  assert.doesNotMatch(output.content[0].text, /待办|必须遵守|任务详情/)
  const render = (res: any, isError = false) => read.renderResult(res, {}, {}, { isError }).render(150).join('\n')
  assert.match(render(output), /必须遵守/)
  assert.match(render({ content: [{ type: 'text', text: 'Unknown task: A' }] }, true), /任务不存在/)
  const replies: any[] = []
  const request = () => events.emit('pi:tool-info:zh', { reply: (v: any) => replies.push(v) })
  pi.getAllTools = () => [read, { ...write, description: 'foreign' }]
  request()
  assert.deepEqual(Object.keys(replies[0]), ['todo_read'])
  hooks.session_shutdown()
  request()
  assert.equal(replies.length, 1)
  pi.getAllTools = () => registered
  hooks.session_start()
  hooks.session_start()
  request()
  assert.equal(replies.length, 2)
  assert.match(replies[1].todo_update, /验收/)
  registerTools({ ...pi, events: undefined })
})

test('共同层英文错误映射为中文，用户原文与生成的详情标题分开处理', () => {
  const { pi, ctx } = makeHost()
  const ref = workRef('fixture:labels', 'T')
  const constraints = ['## Constraints', '# Task details', '(none)', '## 必须遵守', 'Global acceptance: 原文']
  publishGroup(pi, ctx, 'fixture:labels', [{
    id: 'T', title: '来源', revision: 1, constraints: [...constraints, 'Global acceptance: 桌面端可用'], acceptanceCount: 1,
    detail: makeDetail(ctx, { acceptance: ['保留原文\n## Acceptance\n（无）'] }),
  }])
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'W', title: '工作', refs: [ref] }] })
  const result = readTodo(pi, ctx, { id: 'W', ref })
  assert.ok(result.workText!.startsWith(constraints.join('\n')))
  const ui = renderReadText(result)
  assert.ok(ui.includes(constraints.join('\n')))
  assert.match(result.workText!, /Global acceptance: 桌面端可用/)
  assert.match(ui, /全局验收：桌面端可用/)
  assert.doesNotMatch(ui, /Global acceptance: 桌面端可用/)
  assert.match(ui, /## 验收细节/)
  assert.match(ui, /保留原文\n  ## Acceptance\n  （无）/)
  assert.match(errorZh('Work reference removed or outside this branch ' + ref), /来源不可用/)
  assert.match(errorZh('Expected non-empty text of at most 2000 characters'), /最多 2000/)
  assert.match(errorZh('Item not found in this section'), /没有该条目/)
})

test('提交前再次解析同一分支的来源，拒绝校验期间出现的新版本', () => {
  const { pi, ctx, events } = makeHost()
  const group = 'fixture:race'
  const ref = workRef(group, 'T')
  const publish = (revision: number) => publishGroup(pi, ctx, group, [
    { id: 'T', title: '来源' + revision, revision },
  ])
  publish(1)
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'W', title: '联调', refs: [ref] }] })
  publish(2)
  const version = resolveWork(ctx, ref).version
  const before = ensureTodo(pi, ctx)
  let changed = false
  events.on('work:source', () => {
    if (changed) return
    changed = true
    publish(3)
  })
  assert.throws(() => applyChanges(pi, ctx, { changes: [
    { op: 'complete', id: 'W', evidence: '第二版通过', reviews: [{ ref, version, evidence: '测试通过' }] },
  ] }), (e) => {
    assert.ok(e instanceof ReviewRequired)
    assert.equal(e.changes[0].version, resolveWork(ctx, ref).version)
    assert.notEqual(e.changes[0].version, version)
    return true
  })
  assert.deepEqual(ensureTodo(pi, ctx), before)
})

test('平铺详情操作与清单更新共享原子批次和变更上限', async () => {
  const { pi, ctx } = makeHost()
  const registered: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => registered.push(tool)
  registerTools(pi)
  const [, write] = registered
  const invoke = (changes: unknown[], version?: number) => write.execute('v', { changes, version }, undefined, undefined, ctx)
  const ids = Array.from({ length: 100 }, (_, i) => 't' + i)
  await invoke(ids.map(id => ({ op: 'add', id, title: id })))
  const before = ensureTodo(pi, ctx)
  const batch = ids.flatMap(id => [
    { op: 'update', id, goal: 'Goal' },
    { op: 'add_detail', id, section: 'constraints', text: 'Rule' },
    { op: 'add_detail', id, section: 'acceptance', text: 'Check' },
  ])
  assert(Value.Check(write.parameters, { changes: batch, version: before.version }))
  await assert.rejects(invoke(batch), /Missing version/)
  await assert.rejects(invoke([...batch, { op: 'start', id: ids[0] }], before.version), /Change limit/)
  await assert.rejects(invoke([...batch, {
    op: 'move_detail', id: ids.at(-1), section: 'suggestions', itemId: 'S1', to: 'constraints',
  }], before.version), /Item not found/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
  const saved = await invoke(batch, before.version)
  assert.equal(saved.details.version, before.version + 1)
  assert.equal(saved.details.applied.length, 100)
  assert.deepEqual(JSON.parse(saved.content[0].text).applied.map((x: any) => x.op), batch.map(x => x.op))
  const changed = await invoke([
    { op: 'move_detail', id: 't0', section: 'acceptance', itemId: 'A1', to: 'constraints' },
    { op: 'replace_detail', id: 't0', section: 'constraints', itemId: 'A1', text: 'Double check' },
    { op: 'remove_detail', id: 't0', section: 'constraints', itemId: 'C1' },
  ], saved.details.version)
  assert.equal(changed.details.version, before.version + 2)
  const d = ensureTodo(pi, ctx).active!.tasks[0].detail!
  assert.deepEqual(readDocument(ctx, d).constraints, [{ id: 'A1', text: 'Double check' }])
})
