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
  return { ...host, a, b, publish }
}

test('持久化只写一次清单版本，父项改名不更新子项和依赖方', () => {
  const { pi, ctx, sm } = makeHost()
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'P', title: '发布', detail: { constraints: ['离线'] } },
    { op: 'add', id: 'C', title: '文档', parentId: 'P' },
    { op: 'add', id: 'D', title: '部署', dependsOn: ['P'] },
    { op: 'complete', id: 'C', evidence: '已检查' },
  ] })
  const stored = () => (sm.getBranch().at(-1) as any).data.value
  const before = structuredClone(stored())
  const edit = { op: 'update', id: 'P', title: '发布桌面端' }
  const saved = applyChanges(pi, ctx, { version, changes: [edit] })
  assert.equal(saved.version, version + 1)
  assert.deepEqual(stored().active.tasks.slice(1), before.active.tasks.slice(1))
  assert.deepEqual(Object.keys(stored().active.tasks[1].evidence).sort(), ['at', 'text'])
  assert.deepEqual(Object.keys(stored().active.tasks[0].detail).sort(), ['counts', 'hash', 'refs'])
  assert.doesNotMatch(JSON.stringify(stored()), /"(revision|scopeRevision|imports|plans|approved|origin)":/)
  assert.equal(JSON.stringify(stored()).match(/"version":/g)?.length, 1)
  const leaf = sm.getLeafId()
  const noop = applyChanges(pi, ctx, { version: saved.version, changes: [edit] })
  assert.equal(noop.version, saved.version)
  assert.equal(sm.getLeafId(), leaf)
})

test('旧版本不能穿过同编号重建、改后改回、切换清单或有歧义的分支', async () => {
  const { pi, ctx, sm } = makeHost()
  const tools: any[] = []
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const edit = tools.find(t => t.name === 'todo_edit')
  const run = (...changes: TaskChange[]) => applyChanges(pi, ctx, { version: ensureTodo(pi, ctx).version, changes })
  const reject = async (version: number) => {
    const before = ensureTodo(pi, ctx)
    const input = { version, changes: [{ op: 'patch', id: 'T', title: '过期操作' }] }
    await assert.rejects(edit.execute('stale', input, undefined, undefined, ctx), /Stale version/)
    assert.deepEqual(ensureTodo(pi, ctx), before)
  }
  const task = { op: 'add', id: 'T', title: '发布' }
  const original = run(task, { op: 'add', id: 'B', title: '文档' })
  const replacement = run({ op: 'remove', id: 'T' }, task)
  await reject(original.version)
  run({ op: 'update', id: 'T', title: '修改' })
  const reverted = run({ op: 'update', id: 'T', title: task.title })
  await reject(replacement.version)
  run({ op: 'archive' }, task)
  await reject(reverted.version)
  run({ op: 'restore', listId: original.listId })
  await reject(reverted.version)
  const branch = sm.getLeafId()!
  const other = run({ op: 'remove', id: 'T' }, task)
  sm.branch(branch)
  const here = run({ op: 'update', id: 'B', goal: '仅本分支' })
  assert.equal(other.version, here.version)
  run({ op: 'update', id: 'B', goal: '下一次修改' })
  await reject(other.version)
})

test('新增关联保留已有来源的变化提示，解绑再关联按新基线开始', () => {
  for (const split of [true, false]) {
    const { pi, ctx, a, b, publish } = linkedPair()
    const run = (...changes: TaskChange[]) => applyChanges(pi, ctx, { version: readTodo(pi, ctx).version, changes })
    const read = () => readTodo(pi, ctx, { id: 'W' }).item!
    run({ op: 'add', id: 'W', title: '联调', refs: [a] })
    publish(2, true)
    assert.deepEqual(read().refs!.map(row => row.ref), [a, b])
    run({ op: 'update', id: 'W', refs: [a, b] })
    assert.equal(read().refs![0].changed, true)
    const detach = { op: 'update', id: 'W', refs: [] }
    const attach = { op: 'update', id: 'W', refs: [a] }
    if (split) {
      run(detach)
      assert.deepEqual(ensureTodo(pi, ctx).active!.tasks[0].baseline, {})
      assert.doesNotMatch(JSON.stringify(ensureTodo(pi, ctx)), /sourceHistory/)
      run(attach)
    } else run(detach, attach)
    assert.equal(read().refs!.some(row => row.changed), false)
    publish(3)
    const done = run({ op: 'complete', id: 'W' })
    assert.equal(done.counts.completed, 1)
    assert.ok(done.warnings?.includes('Detached ' + b))
    assert.equal(read().evidence, undefined)
  }
})

test('批量完成共享来源的任务时只回显一次相同提示，界面保留每项提示', async () => {
  const { pi, ctx, a, publish } = linkedPair()
  const tools: any[] = []
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const ids = ['X', 'Y']
  applyChanges(pi, ctx, { changes: ids.map(id => ({ op: 'add', id, title: id, refs: [a] })) })
  publish(2)
  const changes = ids.map(id => ({ id, status: 'completed' }))
  const output = await tools.find(t => t.name === 'todo_status').execute('batch', { changes }, undefined, undefined, ctx)
  const receipt = JSON.parse(output.content[0].text)
  assert.equal(receipt.warnings.filter((w: string) => w === 'Changed ' + a).length, 1)
  assert.ok(output.details.applied.every((r: any) => r.warning.includes('Changed ' + a)))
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
  assert.ok(result.warnings?.includes('Changed ' + a))
  assert.ok(!JSON.stringify(result.applied[0]).includes(b))
  assert.deepEqual(result.applied.map(row => row.title), ['旧任务', undefined, '新任务'])
  assert.doesNotMatch(JSON.stringify(result), /completion|补充原测试/)
  assert.equal(readTodo(pi, ctx, { id: 'T' }).item!.refs![0].ref, b)
})

test('更新结果保留排版并过滤控制字符，覆盖已有结果需要当前版本', () => {
  const { pi, ctx } = makeHost()
  const first = '结果  通过\r\n  缩进\t字段\u0000\u001b\u007f'
  const second = '补充  输出\n\n    第三行'
  const { version } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'T', title: '校验' },
    { op: 'complete', id: 'T', evidence: first },
  ] })
  const read = () => readTodo(pi, ctx, { id: 'T', detail: true }).item!.evidence
  assert.equal(read()?.text, '结果  通过\n  缩进\t字段')
  const replace = { op: 'complete', id: 'T', evidence: second }
  assert.throws(() => applyChanges(pi, ctx, { changes: [replace] }), /Missing version/)
  assert.throws(() => applyChanges(pi, ctx, { version: version - 1, changes: [replace] }), /Stale version/)
  const updated = applyChanges(pi, ctx, { version, changes: [replace] })
  assert.equal(read()?.text, second)
  assert.equal(read()?.supplements, undefined)
  assert.deepEqual(Object.keys(read()!).sort(), ['at', 'text'])
  const unchanged = applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'T' }] })
  assert.equal(unchanged.version, updated.version)
  assert.equal(read()?.text, second)
  const reopen = { op: 'reopen', id: 'T' }
  const clear = { op: 'complete', id: 'T' }
  for (const change of [replace, clear]) {
    assert.throws(() => applyChanges(pi, ctx, { changes: [reopen, change] }), /Missing version/)
    assert.equal(readTodo(pi, ctx, { id: 'T' }).item!.status, 'completed')
    assert.equal(read()?.text, second)
  }
  applyChanges(pi, ctx, { version: updated.version, changes: [reopen, replace] })
  assert.equal(read()?.text, second)
  const opened = applyChanges(pi, ctx, { changes: [reopen] })
  for (const change of [replace, clear]) {
    assert.throws(() => applyChanges(pi, ctx, { changes: [change] }), /Missing version/)
    assert.throws(() => applyChanges(pi, ctx, { version: opened.version - 1, changes: [change] }), /Stale version/)
    assert.equal(read()?.text, second)
  }
  const detail = renderReadText(readTodo(pi, ctx, { id: 'T', detail: true }))
  assert.match(detail, /上次结果/)
  assert.doesNotMatch(detail, /完成结果/)
  assert.match(treeLines(ensureTodo(pi, ctx).active!.tasks).join(' '), /上次结果/)
  applyChanges(pi, ctx, { version: opened.version, changes: [clear] })
  assert.equal(read(), undefined)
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

test('执行中可同批修订并完成，归档恢复不影响另一清单的同名任务', () => {
  const { pi, ctx } = makeHost()
  const { version, listId } = applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'X', title: '原任务' }, { op: 'start', id: 'X' },
  ] })
  const edit = { op: 'update', id: 'X', goal: '新范围' }
  const done = { op: 'complete', id: 'X' }
  const other = applyChanges(pi, ctx, { version, changes: [
    edit, { op: 'archive' }, { op: 'add', id: 'X', title: '另一清单' }, done,
  ] })
  assert.equal(other.counts.completed, 1)
  const restored = applyChanges(pi, ctx, { version: other.version, changes: [{ op: 'restore', listId }] })
  assert.equal(readTodo(pi, ctx, { id: 'X' }).item!.status, 'in_progress')
  applyChanges(pi, ctx, { version: restored.version, changes: [{ ...edit, goal: '调整目标' }, done] })
  assert.equal(readTodo(pi, ctx, { id: 'X' }).item!.status, 'completed')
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
  for (const detail of [{}, { constraints: null }, { acceptance: [1] }])
    assert.throws(() => attempt({ ...update, detail }), /detail|array|strings/)
  assert.throws(() => attempt({ ...update, detail: {}, detailPatch: [add] }), /detail|array|strings/)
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
  const { pi, ctx, a, publish } = linkedPair()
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
  for (const [last, pattern] of [[{ op: 'start', id: 'missing' }, /Unknown task/], [{ op: 'add', title: '错误', refs: ['missing'] }, /ref/i]] as const) {
    assert.throws(() => applyChanges(pi, ctx, { version, changes: [...edits, last] }), pattern)
    assert.deepEqual(readdirSync(dir), files)
    assert.deepEqual(ensureTodo(pi, ctx), state)
    assert.equal(writes, 0)
  }
  applyChanges(pi, ctx, { version, changes: [...edits, complete] })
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

test('插件装配：仅注册五个独立工具', async () => {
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
  assert.deepEqual(tools.map(t => t.name).sort(), ['todo_create', 'todo_edit', 'todo_get', 'todo_list', 'todo_status'])
  const todoCommand = commands.find((c) => c.name === 'todo')
  assert.ok(todoCommand)
  const ctx: any = { sessionManager: h.sm, hasUI: false, mode: 'print' }
  for (const tool of tools) {
    assert.equal('promptGuidelines' in tool || 'promptSnippet' in tool, false)
    assert.doesNotMatch(JSON.stringify([tool.description, tool.parameters]), /[一-龥]/)
    assert.equal(Value.Check(tool.parameters, {}), tool.name === 'todo_list')
  }
  assert.equal(todoCommand.getArgumentCompletions('imp'), null)
  for (const start of handlers.get('session_start') ?? []) await start({}, ctx)
  await todoCommand.handler('add 命令独立写入', ctx)
  const read = await tools.find(t => t.name === 'todo_list').execute('read', {}, undefined, undefined, ctx)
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

test('已导入清单可恢复，旧复核及补证可读取，新结果替换旧记录', async () => {
  const { pi, ctx } = makeHost()
  const { listId } = applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'T', title: '历史任务', detail: { constraints: ['保留'] } },
      { op: 'complete', id: 'T', evidence: '原结果' },
    ],
  })
  const old = ensureTodo(pi, ctx)
  Object.assign(old.active!, { version: 17, source: 'plan', planId: 'old', planRevision: 5, approvalId: 'old-1' })
  old.active!.tasks[0].detail = makeDetail(ctx, { constraints: [{ ref: 'D1' }] }, { D1: '保留' })
  const original = {
    text: '原结果', version: 0, at: 123, taskVersion: 2, versions: { old: 'v1' },
    reviews: [{ ref: 'old', version: 'v1', reason: '不适用' }],
    supplements: [{ text: '旧补证', version: 1, at: 234,
      reviews: [{ ref: 'another', version: 'v2', evidence: '旧验证' }] }],
  }
  const report = { agentId: 'legacy', ok: false, summary: '旧报告', at: 234 }
  Object.assign(old.active!.tasks[0], {
    approved: true, origin: 'plan', planId: 'old', planRevision: 5, approvalId: 'old-1',
    revision: 5, scopeRevision: 2, reverify: true, sourceHistory: { gone: { version: 'v1' } },
    evidence: original, report,
  })
  const record = { planId: 'old', approvalId: 'old-1', revision: 1, listId: listId!, importedAt: 1 }
  saveState(pi, ctx, STATE_KEY, { ...old, imports: { 'old-1': record }, plans: { old: record } })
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
  assert.deepEqual(current.item?.evidence, {
    text: '原结果', at: 123,
    reviews: [{ ref: 'old', reason: '不适用' }],
    supplements: [{ text: '旧补证', reviews: [{ ref: 'another', evidence: '旧验证' }] }],
  })
  const saved = (ctx.sessionManager.getBranch().at(-1) as any).data.value
  assert.equal(saved.active!.source, 'plan')
  assert.doesNotMatch(JSON.stringify(saved), /"(imports|plans|approvalId|planRevision|scopeRevision|revision|taskVersion|versions|reverify|sourceHistory)":/)
  assert.equal(JSON.stringify(saved).match(/"version":/g)?.length, 1)
  assert.match(renderReadText(current), /旧补证/)
  const registered: any[] = []
  registerTools({ ...pi, registerTool: (tool: any) => registered.push(tool) })
  const reader = registered.find(t => t.name === 'todo_get')
  const modelItem = async (section?: string) => {
    const response = await reader.execute('r', { id: 'T', section }, undefined, undefined, ctx)
    return JSON.parse(response.content[0].text).item
  }
  for (const section of [undefined, 'constraints']) {
    const item = await modelItem(section)
    assert.equal(item.report, undefined)
    assert.equal(item.evidence, undefined)
  }
  const item = await modelItem('all')
  assert.deepEqual(item.report, { ok: false, summary: '旧报告' })
  assert.deepEqual(item.evidence, {
    text: '原结果', previous: true,
    reviews: [{ ref: 'old', reason: '不适用' }],
    supplements: [{ text: '旧补证', reviews: [{ ref: 'another', evidence: '旧验证' }] }],
  })
  applyChanges(pi, ctx, { version: edited.version, changes: [{ op: 'complete', id: 'T', evidence: '本次结果' }] })
  const state = ensureTodo(pi, ctx)
  assert.equal('imports' in state, false)
  assert.equal(state.active!.tasks[0].evidence!.text, '本次结果')
  assert.equal(state.active!.tasks[0].evidence!.supplements, undefined)
})

test('多来源、分类读取、活跃参与者及迟到报告均独立于状态', () => {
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
  })
  for (const result of [latest, defaultRead, readTodo(pi, ctx, { id: 'W' })]) {
    assert.doesNotMatch(JSON.stringify(result), /迟到/)
    assert.doesNotMatch(renderReadText(result), /迟到/)
    assert.doesNotMatch(renderReadText(result), new RegExp(before))
  }
  assert.equal(latest.item!.status, 'completed')
  assert.equal(readTodo(pi, ctx, { id: 'D' }).item!.status, 'completed')
  assert.equal(latest.item!.refs![0].changed, true)
  assert.match(renderReadText(latest), /来源内容已变化/)
  assert.equal(latest.item!.evidence!.versions, undefined)
  applyChanges(pi, ctx, { version: latest.version, changes: [{ op: 'complete', id: 'W', evidence: '复查通过' }] })
  const after = readTodo(pi, ctx, { id: 'W', detail: true }).item!
  assert.equal(after.evidence!.text, '复查通过')
  assert.equal(after.refs![0].changed, true)
  publishGroup(pi, ctx, group, [])
  assert.match(renderReadText(readTodo(pi, ctx)), /不可用/)
  assert.equal(readTodo(pi, ctx, { id: 'W' }).item!.status, 'completed')
})

test('目标、建议和全局约束同时变化只提示一次，不阻止完成或改变已完成状态', () => {
  const { pi, ctx } = makeHost()
  const ref = workRef('external:summary', 'A')
  const publish = (revision: number) => publishGroup(pi, ctx, 'external:summary', [{
    id: 'A', title: '搜索', goal: '目标' + revision, constraints: ['限制' + revision], revision,
    detail: makeDetail(ctx, { suggestions: ['建议正文' + revision] }),
  }])
  publish(1)
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'W', title: '联调', refs: [ref] }] })
  publish(2)
  const done = applyChanges(pi, ctx, { version, changes: [
    { op: 'update', id: 'W', title: '新标题' }, { op: 'complete', id: 'W' },
  ] })
  assert.deepEqual(done.warnings?.filter(w => w.startsWith('Changed ')), ['Changed ' + ref])
  assert.doesNotMatch(JSON.stringify(done), /建议正文/)
  publish(3)
  const task = readTodo(pi, ctx, { id: 'W' }).item!
  assert.equal(task.refs![0].changed, true)
  assert.equal(task.status, 'completed')
  assert.equal(task.title, '新标题')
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
  assert.equal(resolveWork(ctx, childRef).goal, '新目标')
  assert.equal(Object.hasOwn(ensureTodo(pi, ctx).active!.tasks[1].evidence!, 'taskVersion'), false)
  assert.equal(changes().length, 2)
  const revised = applyChanges(pi, ctx, {
    version: done.version,
    changes: [{ op: 'update', id: 'P', title: '修订父任务', goal: '更改范围' }],
  })
  const child = readTodo(pi, ctx, { id: 'C', detail: true }).item!
  assert.equal(child.status, 'completed')
  assert.equal(child.evidence?.text, '已验证')
  const started = applyChanges(pi, ctx, { version: revised.version, changes: [
    { op: 'reopen', id: 'C' }, { op: 'start', id: 'C' },
  ] })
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

test('丢失或损坏的来源在绑定时拒绝整批，已有引用读取和完成时明确警告', () => {
  for (const damaged of [true, false]) {
    const { pi, ctx } = makeHost()
    const group = 'external:invalid'
    const ref = workRef(group, 'A')
    const detail = makeDetail(ctx, { acceptance: ['验收正文'] })
    publishGroup(pi, ctx, group, [{ id: 'A', title: '来源', revision: 1, detail }])
    const { version } = applyChanges(pi, ctx, { changes: [
      { op: 'add', id: 'W', title: '原任务', refs: [ref] },
    ] })
    if (damaged) writeFileSync(detailPath(ctx, detail!), 'corrupt')
    else publishGroup(pi, ctx, group, [])
    const before = ensureTodo(pi, ctx)
    assert.throws(() => applyChanges(pi, ctx, { version, changes: [
      { op: 'update', id: 'W', title: '不会保留' }, { op: 'add', id: 'X', title: '新任务', refs: [ref] },
    ] }), /verification failed|removed|unavailable/i)
    assert.deepEqual(ensureTodo(pi, ctx), before)
    assert.match(renderReadText(readTodo(pi, ctx)), /不可用/)
    const done = applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'W' }] })
    assert.equal(done.counts.completed, 1)
    assert.ok(done.warnings?.includes('Unavailable ' + ref))
  }
})

test('用户菜单仍能归档、清空及恢复历史清单，取消确认不修改状态', async () => {
  const { pi, ctx } = makeHost()
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'T', title: '保留的任务' }] })
  const active = ensureTodo(pi, ctx).active!
  let confirmed = false
  ctx.hasUI = true
  ctx.ui = {
    confirm: async () => confirmed,
    select: async (_title: string, options: string[]) => options[0],
    notify() {},
  }
  for (const op of ['archive', 'clear']) {
    const before = ensureTodo(pi, ctx)
    confirmed = false
    await todoCommand(pi, ctx, op)
    assert.deepEqual(ensureTodo(pi, ctx), before)
    confirmed = true
    await todoCommand(pi, ctx, op)
    const archived = ensureTodo(pi, ctx)
    assert.equal(archived.active, undefined)
    assert.equal(archived.history[0].archiveReason, op)
    confirmed = false
    await todoCommand(pi, ctx, 'history')
    assert.deepEqual(ensureTodo(pi, ctx), archived)
    confirmed = true
    await todoCommand(pi, ctx, 'history')
    const restored = ensureTodo(pi, ctx)
    assert.equal(restored.active!.listId, active.listId)
    assert.deepEqual(restored.active!.tasks, active.tasks)
    assert.equal(restored.history.length, 0)
  }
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
  assert.equal('revision' in index, false)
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
    [{ ...update, detail: {} }, /按分类填写/],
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

test('菜单直接完成关联任务并提示变化，无需填写结果或逐项复核', async () => {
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
    select: async () => assert.fail('无需逐项复核'),
    input: async () => assert.fail('无需填写结果'),
    notify: (s: string) => notes.push(s),
  }
  await todoCommand(pi, ctx, 'done W')
  assert.match(notes.join(' '), /来源内容已变化/)
  const version = readTodo(pi, ctx).version
  await todoCommand(pi, ctx, 'done W')
  assert.equal(readTodo(pi, ctx).version, version)
  assert.doesNotMatch(notes.join(' '), /无需填写结果|待办操作失败/)
  assert.equal(readTodo(pi, ctx).items![0].status, 'completed')
  assert.equal(ensureTodo(pi, ctx).active!.tasks[0].evidence, undefined)
  applyChanges(pi, ctx, { version, changes: [
    { op: 'complete', id: 'W', evidence: '旧结果' }, { op: 'reopen', id: 'W' },
  ] })
  await todoCommand(pi, ctx, 'done W')
  const task = ensureTodo(pi, ctx).active!.tasks[0]
  assert.equal(task.status, 'completed')
  assert.equal(task.evidence, undefined)
})

test('工具参数按操作校验，旧状态调用拒绝，中文简介可卸载并避开同名工具', async () => {
  const { pi, ctx, events } = makeHost()
  const registered: any[] = []
  const hooks: Record<string, Function> = {}
  pi.on = (key: string, fn: Function) => { hooks[key] = fn }
  pi.registerTool = (tool: any) => registered.push(tool)
  registerTools(pi)
  const read = registered.find(t => t.name === 'todo_get')
  const write = registered.find(t => t.name === 'todo_edit')
  const create = registered.find(t => t.name === 'todo_create')
  const check = (changes: any[]) => Value.Check(write.parameters, { version: 0, changes })
  const checkCreate = (tasks: any[]) => Value.Check(create.parameters, { tasks })
  for (const validate of [checkCreate, check]) {
    const change = validate === checkCreate ? { title: 'New' } : { op: 'patch', id: 'X' }
    assert.equal(validate([{ ...change, detail: { acceptance: ['Test'] } }]), true)
    assert.equal(validate([{ ...change, detail: { acceptance: [{ id: 'A2', text: 'Verify' }] } }]), false)
    const add = { op: 'add', section: 'acceptance', text: 'Verify' }
    assert.equal(validate([{ ...change, detailPatch: [add] }]), false)
    assert.equal(validate([{ ...change, detailPatch: [{ ...add, id: 'A2' }] }]), false)
    assert.equal(validate([{ ...change, detail: { acceptance: [{ id: 'A2' }] } }]), false)
    assert.equal(validate([{ ...change, detail: { unknown: [] } }]), false)
  }
  for (const row of [{ op: 'add' }, { op: 'restore' }, { op: 'patch' }, { op: 'complete' },
    { op: 'start', id: 'X', evidence: 'x' }, { op: 'bogus', id: 'X' }]) assert.equal(check([row]), false)
  assert.equal(check([]), false)
  const rows = Array(100).fill({ op: 'patch', id: 'X', title: '一' })
  assert.equal(check(rows), true)
  await assert.rejects(write.execute('limit', { version: 0, changes: [...rows, rows[0]] }, undefined, undefined, ctx), /Change limit/)
  assert.equal(check([{ op: 'add_detail', id: 'X', section: 'acceptance', text: 'Verify' }]), false)
  assert.equal(check([{ op: 'add_detail', id: 'X', section: 'acceptance', itemId: 'A1', text: 'Verify' }]), false)
  assert.equal(check([{ op: 'move_detail', id: 'X', section: 'acceptance', to: 'constraints' }]), false)
  const prepared = create.prepareArguments({ tasks: [
    { id: 'X', title: '用户标题', detail: { constraints: ['原样'] } },
  ] })
  assert.equal(checkCreate(prepared.tasks), true)
  const result = await create.execute('w', prepared, undefined, undefined, ctx)
  assert.equal(result.details.counts.pending, 1)
  assert.match(result.content[0].text, /用户标题/)
  const output = await read.execute('r', { id: 'X', detail: true }, undefined, undefined, ctx)
  const all = read.prepareArguments({ id: 'X', detail: true })
  assert.deepEqual(all, { id: 'X', section: 'all' })
  assert.equal(Value.Check(read.parameters, all), true)
  assert.deepEqual((await read.execute('all', all, undefined, undefined, ctx)).content, output.content)
  const only = read.prepareArguments({ id: 'X', detail: true, section: 'acceptance' })
  assert.deepEqual(only, { id: 'X', section: 'acceptance' })
  assert.doesNotMatch((await read.execute('only', only, undefined, undefined, ctx)).content[0].text, /原样/)
  assert.deepEqual(read.prepareArguments({ id: 'X', detail: false }), { id: 'X' })
  for (const section of ['all', 'constraints'])
    await assert.rejects(read.execute('invalid', { section }, undefined, undefined, ctx))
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
  assert.deepEqual(Object.keys(replies[0]), ['todo_get'])
  hooks.session_shutdown()
  request()
  assert.equal(replies.length, 1)
  pi.getAllTools = () => registered
  hooks.session_start()
  hooks.session_start()
  request()
  assert.equal(replies.length, 2)
  assert.deepEqual(Object.keys(replies[1]).sort(), registered.map(t => t.name).sort())
  for (const tool of registered) assert.match(replies[1][tool.name], /[一-龥]/)
  assert.match(replies[1].todo_edit, /更新|修改|编辑/)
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
  assert.match(errorZh('Invalid create arguments'), /tasks.*标题/)
  assert.match(errorZh('Missing version'), /版本号/)
})

test('分区替换与清单更新共享原子批次和变更上限', async () => {
  const { pi, ctx } = makeHost()
  const registered: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => registered.push(tool)
  registerTools(pi)
  const write = registered.find(t => t.name === 'todo_edit')
  const invoke = (changes: unknown[], version?: number) => write.execute('v', { changes, version }, undefined, undefined, ctx)
  const ids = Array.from({ length: 100 }, (_, i) => 't' + i)
  const create = registered.find(t => t.name === 'todo_create')
  await create.execute('new', { tasks: ids.map(id => ({ id, title: id })) }, undefined, undefined, ctx)
  const before = ensureTodo(pi, ctx)
  const batch = ids.map(id => ({
    op: 'patch', id, goal: 'Goal', detail: { constraints: ['Rule'], acceptance: ['Check'] },
  }))
  assert(Value.Check(write.parameters, { changes: batch, version: before.version }))
  await assert.rejects(invoke(batch), /Missing version/)
  await assert.rejects(invoke([...batch, { op: 'patch', id: ids[0], goal: 'Extra' }], before.version), /Change limit/)
  await assert.rejects(invoke([...batch.slice(0, 99), {
    id: ids.at(-1), detail: { constraints: [''] },
  }], before.version), /Change 100/)
  assert.deepEqual(ensureTodo(pi, ctx), before)
  const saved = await invoke(batch, before.version)
  assert.equal(saved.details.version, before.version + 1)
  assert.equal(saved.details.applied.length, 100)
  assert.deepEqual(JSON.parse(saved.content[0].text).applied.map((x: any) => x.op), batch.map(x => x.op))
  const changed = await invoke([
    { id: 't0', detail: { constraints: ['Check'], acceptance: [] } },
    { id: 't0', detail: { constraints: ['Double check'] } },
  ], saved.details.version)
  assert.equal(changed.details.version, before.version + 2)
  const d = ensureTodo(pi, ctx).active!.tasks[0].detail!
  assert.deepEqual(readDocument(ctx, d).constraints, [{ id: 'A1', text: 'Double check' }])
})

test('普通读取省略常规提示，完整读取开放任务的详情时才提示可直接编辑', async () => {
  const { pi, ctx } = makeHost()
  const tools: any[] = []
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const read = async (args: object) => {
    const result = await tools.find(t => t.name === 'todo_get').execute('read', args, undefined, undefined, ctx)
    return JSON.parse(result.content[0].text)
  }
  applyChanges(pi, ctx, { changes: [
    { op: 'add', id: 'A', title: '发布', detail: { constraints: ['离线'], acceptance: ['通过'] } },
    { op: 'add', id: 'B', title: '文档' },
  ] })
  const all = { id: 'A', section: 'all' }
  const full = await read(all)
  assert.match(full.message, /All sections included.*sections.*version/)
  assert.doesNotMatch(full.message, /No linked sources|selfRef/)
  assert.match(full.detailText, /Constraints[\s\S]*C1[\s\S]*离线[\s\S]*Suggestions[\s\S]*Acceptance[\s\S]*A1[\s\S]*通过/)
  assert.match(full.item.selfRef, /^work:/)
  for (const args of [{ id: 'A' }, { id: 'A', section: 'constraints' }, { ...all, id: 'B' }])
    assert.equal((await read(args)).message, undefined)
  assert.equal((await read({ ...all, ref: full.item.selfRef })).message, undefined)
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'A' }] })
  assert.doesNotMatch((await read(all)).message, /All sections included/)
  applyChanges(pi, ctx, { changes: [{ op: 'reopen', id: 'A' }] })
  const detail = ensureTodo(pi, ctx).active!.tasks[0].detail!
  writeFileSync(detailPath(ctx, detail), 'corrupt')
  ctx.executeTool = async (name: string, args: object) => ({
    result: await tools.find(t => t.name === name).execute('nested', args, undefined, undefined, ctx),
  })
  const ref = full.item.selfRef
  for (const missing of [false, true]) {
    if (missing) rmSync(detailPath(ctx, detail))
    const failed = await read(all)
    assert.equal(failed.detailError, 'Invalid detail')
    assert.equal(failed.message, undefined)
    assert.deepEqual(await read({ ref }), await read({ id: 'A' }))
    assert.deepEqual(await read({ ref, section: 'all' }), failed)
    await assert.rejects(read({ ...all, ref }), (error: Error) => {
      assert.match(error.message, /detail verification failed/)
      assert.doesNotMatch(error.message, /ENOENT|task-details|pi-todo-test-/)
      return true
    })
  }
})

test('已关闭任务需先通过状态工具重开，返工按回执版本逐步提交', async () => {
  const { pi, ctx } = makeHost()
  const tools: any[] = []
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const call = async (tool: any, args: object) => {
    const out = await tool.execute('test', args, undefined, undefined, ctx)
    return JSON.parse(out.content[0].text)
  }
  const list = tools.find(t => t.name === 'todo_list')
  const read = tools.find(t => t.name === 'todo_get')
  const write = tools.find(t => t.name === 'todo_edit')
  const status = tools.find(t => t.name === 'todo_status')
  const complete = { status: 'completed', id: 'A', evidence: '通过' }
  const initial = await call(tools.find(t => t.name === 'todo_create'), { tasks: [
    { id: 'A', title: '导出' }, { id: 'B', title: '同步' },
  ] })
  assert.equal((await call(list, {})).message, undefined)
  const done = await call(status, { ...complete, version: initial.version })
  assert.deepEqual(done.applied, [{ ...complete, title: '导出' }])
  assert.equal((await call(list, {})).message, undefined)
  assert.match((await call(read, { id: 'A' })).message, /todo_status.*pending/)
  assert.doesNotMatch((await call(read, { id: 'B' })).message ?? '', /todo_status.*pending/)
  const changes = [{ op: 'patch', id: 'A', goal: '保留列宽' }]
  await assert.rejects(call(write, { version: initial.version, changes }), /Stale version/)
  await assert.rejects(call(write, { version: done.version, changes }), /[Rr]eopen|pending/)
  const unchanged = await call(read, { id: 'A', section: 'all' })
  assert.equal(unchanged.version, done.version)
  assert.equal(unchanged.item.evidence.text, '通过')
  assert.equal(unchanged.item.goal, undefined)
  const reopened = await call(status, { version: done.version, id: 'A', status: 'pending' })
  await assert.rejects(call(write, { version: reopened.version, changes: [...changes, { op: 'remove', id: 'missing' }] }))
  const pending = await call(read, { id: 'A' })
  assert.equal(pending.item.status, 'pending')
  assert.equal(pending.version, reopened.version)
  assert.equal(pending.item.goal, undefined)
  const edit = await call(write, { version: reopened.version, changes })
  const result = await call(status, { version: edit.version, ...complete, evidence: '复测通过' })
  assert.equal(result.version, done.version + 3)
  assert.equal(result.applied[0].evidence, '复测通过')
  assert.equal((await call(read, { id: 'A' })).item.goal, '保留列宽')
  await call(status, { id: 'B', status: 'cancelled' })
  assert.equal((await call(list, {})).message, undefined)
  const cancelled = await call(read, { id: 'B' })
  assert.match(cancelled.message, /todo_status.*pending/)
  assert.match(cancelled.message, /Reopen before handing off selfRef/)
  assert.throws(() => resolveWork(ctx, cancelled.item.selfRef), /removed or outside this branch/)
  await call(status, { status: 'pending', id: 'B' })
  assert.equal(resolveWork(ctx, cancelled.item.selfRef).id, 'B')
})

test('自身引用须有唯一有效的任务，且权限检查期间不能切换分支或替换目标', async () => {
  const { pi, ctx, sm } = makeHost()
  const tools: any[] = []
  pi.registerTool = (t: any) => tools.push(t)
  registerTools(pi)
  const get = tools.find(t => t.name === 'todo_get')
  const read = (args: object) => get.execute('read', args, undefined, undefined, ctx)
  const before = sm.getLeafId()!
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'A', title: 'Private' }] })
  const current = sm.getLeafId()!
  const state = ensureTodo(pi, ctx)
  const ref = readTodo(pi, ctx, { id: 'A' }).item!.ref!
  const alias = () => read({ ref, section: 'all' })
  await assert.rejects(alias(), /Local task read unavailable/)
  ctx.executeTool = async () => ({ isError: true })
  await assert.rejects(alias(), /Local task read unavailable/)
  const nested = async (name: string, args: object) => {
    assert.equal(name, 'todo_get')
    assert.deepEqual(args, { id: 'A', section: 'all' })
    return { result: await read(args) }
  }
  ctx.executeTool = async (...args: [string, object]) => {
    const outcome = await nested(...args)
    sm.branch(before)
    return outcome
  }
  await assert.rejects(alias(), /Unlinked ref/)
  sm.branch(current)
  ctx.executeTool = async (...args: [string, object]) => {
    const { result } = await nested(...args)
    result.content[0].text = result.content[0].text.replace(ref, 'work:other')
    return { result }
  }
  await assert.rejects(alias(), /Local task read unavailable/)
  ctx.executeTool = nested
  sm.appendCustomEntry('work:index:v1', {
    pw: 1, owner: 'another-session',
    value: { group: 'todo:' + state.active!.listId, items: [{ id: 'A', workId: state.active!.tasks[0].workId }] },
  })
  await assert.rejects(alias(), /removed or outside this branch/)
  sm.branch(current)
  publishGroup(pi, ctx, 'todo:' + state.active!.listId, [])
  await assert.rejects(alias(), /removed or outside this branch/)
  sm.branch(current)
  state.active!.tasks.push(structuredClone(state.active!.tasks[0]))
  saveState(pi, ctx, STATE_KEY, state)
  await assert.rejects(alias(), /Unlinked ref/)
  sm.branch(current)
  applyChanges(pi, ctx, { version, changes: [
    { op: 'remove', id: 'A' }, { op: 'add', id: 'A', title: 'Replacement' },
  ] })
  await assert.rejects(alias(), /Unlinked ref/)
})

test('按 ref 只读当前分支活动清单的来源，区分直接、间接和自身，不给共享来源绑定任务', async () => {
  const { pi, ctx, sm } = makeHost()
  const tools: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const tool = tools.find(t => t.name === 'todo_get')
  const read = async (args: object) => {
    const result = await tool.execute('read', args, undefined, undefined, ctx)
    return JSON.parse(result.content[0].text)
  }
  ctx.executeTool = async (name: string, args: object) => {
    assert.equal(name, 'todo_get')
    return { result: await tool.execute('nested', args, undefined, undefined, ctx) }
  }
  const group = 'external:shared'
  const root = workRef(group, 'R')
  const child = workRef(group, 'C')
  const unlinked = workRef(group, 'U')
  const { version } = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'T', title: '无关联' }] })
  const branch = sm.getLeafId()!
  publishGroup(pi, ctx, group, [
    { id: 'R', title: '直接来源', refs: [child], revision: 1 },
    { id: 'C', title: '共享来源', goal: '来源目标', globalGoal: '全局目标', revision: 1, constraints: ['全局限制'],
      detail: makeDetail(ctx, { constraints: ['来源限制'], acceptance: ['来源验收'] }) },
    { id: 'U', title: '未关联', revision: 1 },
  ])
  const added = applyChanges(pi, ctx, { version, changes: [
    { op: 'add', id: 'A', title: '任务甲', refs: [root], detail: { constraints: ['本地限制'] } },
    { op: 'add', id: 'B', title: '任务乙', refs: [root, child] },
  ] })
  const { item, message } = await read({ id: 'A' })
  const full = await read({ id: 'A', section: 'all' })
  for (const hint of [message, full.message])
    assert.match(hint, /sources\[\]\.ref alone.*Source IDs are external.*selfRef.*handoff/i)
  assert.doesNotMatch(message, /All sections included/)
  assert.match(full.message, /All sections included/)
  assert.match(full.detailText, /C1[\s\S]*本地限制/)
  assert.equal(item.ref, undefined)
  assert.equal(item.refs, undefined)
  assert.match(item.selfRef, /^work:/)
  assert.deepEqual(item.sources.map((row: any) => [row.ref, row.indirect]), [[root, undefined], [child, true]])
  assert.equal((await read({ id: 'B' })).item.sources[1].indirect, undefined)
  const source = await read({ ref: child, section: 'all' })
  assert.equal(source.message, undefined)
  assert.equal(source.item, undefined)
  assert.equal(source.source.globalGoal, '全局目标')
  assert.equal(source.source.goal, '来源目标')
  assert.match(source.detailText, /全局限制[\s\S]*来源限制[\s\S]*来源验收/)
  assert.doesNotMatch(JSON.stringify(source), /任务甲|任务乙|本地限制/)
  const part = readTodo(pi, ctx, { ref: child, section: 'constraints' })
  assert.equal(part.title, undefined)
  assert.equal(part.goal, undefined)
  assert.equal(part.constraintsCount, undefined)
  assert.match(renderReadText(part), /全局限制[\s\S]*来源限制/)
  assert.doesNotMatch(renderReadText(part), /当前没有待办清单|独立任务/)
  assert.doesNotMatch(part.detailText!, /来源验收/)
  assert.equal((await read({ id: 'A', ref: child })).detailText, source.detailText)
  assert.match((await read({ id: 'A', ref: item.selfRef })).detailText, /本地限制/)
  assert.deepEqual(await read({ ref: item.selfRef, section: 'all' }), full)
  const byRef = await tool.execute('ref', { ref: item.selfRef, section: 'constraints' }, undefined, undefined, ctx)
  const byId = await tool.execute('id', { id: 'A', section: 'constraints' }, undefined, undefined, ctx)
  assert.deepEqual(byRef, byId)
  assert.equal(renderReadText(byRef.details), renderReadText(byId.details))
  for (const args of [{ id: 'T', ref: child }, { ref: unlinked }, { id: 'B', ref: item.selfRef }])
    await assert.rejects(read(args), /Unlinked ref[\s\S]*without ref.*sources\[\]\.ref/)
  const removed = applyChanges(pi, ctx, { version: added.version, changes: [{ op: 'remove', id: 'B' }] })
  assert.equal((await read({ ref: child })).detailText, source.detailText)
  applyChanges(pi, ctx, { version: removed.version, changes: [
    { op: 'archive' }, { op: 'add', id: 'A', title: '另一清单' },
  ] })
  await assert.rejects(read({ ref: item.selfRef }), /Unlinked ref/)
  await assert.rejects(read({ ref: root }), /Unlinked ref/)
  await assert.rejects(read({ ref: child }), /Unlinked ref/)
  sm.branch(branch)
  await assert.rejects(read({ ref: item.selfRef }), /Unlinked ref/)
  await assert.rejects(read({ ref: child }), /Unlinked ref/)
  assert.throws(() => resolveWork(ctx, child), /outside this branch/)
})

test('回执按执行顺序保留改名、目标、详情条目和被删除的同编号对象', async () => {
  const { pi, ctx } = makeHost()
  const tools: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const tool = tools.find(t => t.name === 'todo_edit')
  const create = tools.find(t => t.name === 'todo_create')
  const add = async (title: string, goal?: string) => {
    const result = await create.execute('create', { tasks: [{ id: 'T', title, goal }] }, undefined, undefined, ctx)
    return JSON.parse(result.content[0].text)
  }
  const first = await add('原任务', '原目标')
  const changes = [
    { op: 'patch', id: 'T', title: '  新标题 ', goal: ' 修订\n目标 ' },
    { op: 'patch', id: 'T', detail: { constraints: ['  初稿\r\n正文\u0001 '] } },
    { op: 'patch', id: 'T', detail: { constraints: [], suggestions: ['初稿\n正文'] } },
    { op: 'patch', id: 'T', detail: { suggestions: [] } },
    { op: 'patch', id: 'T', detail: { constraints: ['新增正文'] } },
    { op: 'patch', id: 'T', goal: '' },
    { op: 'remove', id: 'T' },
  ]
  const output = await tool.execute('write', { version: first.version, changes }, undefined, undefined, ctx)
  const last = await add('复用编号')
  const applied = [...first.applied, ...JSON.parse(output.content[0].text).applied, ...last.applied]
  assert.deepEqual(applied.map((x: any) => x.title), ['原任务', ...Array(7).fill('新标题'), '复用编号'])
  assert.deepEqual(applied[3].replacedSections, ['constraints', 'suggestions'])
  assert.deepEqual(applied.map((x: any) => x.op), ['add', ...changes.map(x => x.op), 'add'])
  assert.equal(applied[0].goal, '原目标')
  assert.equal(applied[1].goal, '修订 目标')
  assert.equal(applied[6].goal, '')
  assert.doesNotMatch(output.content[0].text, /初稿|新增正文/)
  assert.doesNotMatch(output.content[0].text, /detailItem/)
})

test('超长回执精简重复的目标，保留所有任务和实际写入的完整目标', async () => {
  const { pi, ctx } = makeHost()
  const tools: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const goal = '长'.repeat(1500)
  const tasks = Array.from({ length: 10 }, (_, i) => ({ id: 'T' + i, title: '清单项' + i, goal }))
  const output = await tools.find(t => t.name === 'todo_create').execute('write', { tasks }, undefined, undefined, ctx)
  const result = JSON.parse(output.content[0].text)
  assert.equal(result.compact, true)
  assert.deepEqual(result.applied.map((r: any) => [r.id, r.title]), tasks.map(r => [r.id, r.title]))
  assert.ok(result.applied.every((r: any) => r.goal === undefined))
  assert.equal(readTodo(pi, ctx, { id: 'T9' }).item?.goal, goal)
})

test('回执逐步记录详情和完成结果，不泄露旧结果', async () => {
  const { pi, ctx } = makeHost()
  const tools: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const write = async (name: string, version: number, changes: any[]) => {
    const out = await tools.find(t => t.name === name).execute('write', { version, changes }, undefined, undefined, ctx)
    return JSON.parse(out.content[0].text)
  }
  const edit = (text: string) => ({ id: 'T', detail: { acceptance: [text] } })
  const complete = { status: 'completed', id: 'T' }
  const reopen = { status: 'pending', id: 'T' }
  const created = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'T', title: '测试' }] })
  const edited = await write('todo_edit', created.version, [
    edit('初稿'), edit(' 修订\r\n一 '), edit('修订二'),
  ])
  const done = await write('todo_status', edited.version, [
    { ...complete, evidence: ' 第一次\r\n通过 ' },
    { ...complete, evidence: '第二次通过' },
  ])
  assert.deepEqual(edited.applied.map((x: any) => x.replacedSections), Array(3).fill(['acceptance']))
  assert.deepEqual(done.applied.map((x: any) => x.evidence), ['第一次\n通过', '第二次通过'])
  const empty = await write('todo_status', done.version, [complete, reopen, { ...complete, evidence: '  ' }])
  assert.deepEqual(empty.applied, [complete, reopen, complete].map(change => ({ ...change, title: '测试' })))
  assert.equal(ensureTodo(pi, ctx).active!.tasks[0].evidence, undefined)
  const prefix = '字'.repeat(239) + '🐱'
  const full = prefix + '尾'
  const pending = await write('todo_status', empty.version, [reopen])
  const body = await write('todo_edit', pending.version, [edit(full)])
  const evidence = await write('todo_status', body.version, [{ ...complete, evidence: full }])
  assert.equal(evidence.applied[0].evidence, prefix)
  assert.ok(!body.applied[0].text && evidence.applied[0].truncated)
  const task = ensureTodo(pi, ctx).active!.tasks[0]
  assert.equal(task.evidence?.text, full)
  assert.equal(readDocument(ctx, task.detail!).acceptance[0].text, full)
})

test('批量压缩省略详情正文和证据，保留操作顺序、标题及分类', async () => {
  const { pi, ctx } = makeHost()
  const tools: any[] = []
  pi.on = () => {}
  pi.registerTool = (tool: any) => tools.push(tool)
  registerTools(pi)
  const text = '长'.repeat(300)
  const created = applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'T', title: '批量' }] })
  const changes = Array.from({ length: 40 }, () => ({ op: 'patch', id: 'T', goal: text, detail: { constraints: [text] } }))
  const out = await tools.find(t => t.name === 'todo_edit').execute('write', { version: created.version, changes }, undefined, undefined, ctx)
  const edit = JSON.parse(out.content[0].text)
  const { applied, compact, version } = edit
  assert.equal(compact, true)
  assert.deepEqual(applied.map((x: any) => x.op), changes.map(x => x.op))
  assert.ok(applied.every((x: any) => x.id === 'T' && x.title === '批量'))
  assert.deepEqual(applied[39].replacedSections, ['constraints'])
  assert.doesNotMatch(out.content[0].text, /长|truncated|evidence/)
  const statuses = Array.from({ length: 50 }, () => ({ id: 'T', status: 'completed', evidence: text }))
  const result = await tools.find(t => t.name === 'todo_status').execute('status', { version, changes: statuses }, undefined, undefined, ctx)
  const receipt = JSON.parse(result.content[0].text)
  for (const [body, details, completed] of [[edit, out.details, 0], [receipt, result.details, 1]] as const) {
    assert.deepEqual(body.progress, { total: 1, completed })
    assert.ok(!('counts' in body) && !('total' in body))
    assert.equal(details.total, 1)
    assert.deepEqual(details.counts, { pending: 1 - completed, in_progress: 0, blocked: 0, completed, cancelled: 0 })
  }
  assert.equal(receipt.compact, true)
  assert.deepEqual(receipt.applied, statuses.map(({ id, status }) => ({ id, status, title: '批量' })))
  assert.deepEqual(result.details.applied.map((r: any) => r.op), statuses.map(() => 'complete'))
  assert.doesNotMatch(result.content[0].text, /长|truncated|evidence/)
})
