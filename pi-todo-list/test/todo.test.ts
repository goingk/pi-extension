import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { detailPath, makeDetail, restoreCopies, type Approved, type TaskSpec } from '../src/common/storage.ts'
import {
  applyChanges,
  bindTask,
  ensureTodo,
  getDelegation,
  importApproved,
  readTodo,
  reportTask,
} from '../src/core.ts'
import { panelLines, renderUpdateText, safeText, treeLines } from '../src/render.ts'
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

interface TaskInput {
  id: string
  title: string
  goal?: string
  dependsOn?: string[]
  parentId?: string
  detailText?: string | null
}

function makeApproved(
  ctx: any,
  opts: {
    planId: string
    approvalId: string
    revision: number
    title?: string
    goal?: string
    constraints?: string[]
    tasks: TaskInput[]
  },
): Approved {
  const tasks: TaskSpec[] = opts.tasks.map((t) => {
    const spec: TaskSpec = { id: t.id, title: t.title, dependsOn: t.dependsOn ?? [] }
    if (t.goal !== undefined) spec.goal = t.goal
    if (t.parentId !== undefined) spec.parentId = t.parentId
    const text = t.detailText === null ? null : (t.detailText ?? t.id + ' 验收细节')
    if (text !== null) spec.detail = makeDetail(ctx, { acceptance: [text] }, {}, undefined)
    return spec
  })
  return {
    planId: opts.planId,
    approvalId: opts.approvalId,
    revision: opts.revision,
    title: opts.title ?? '测试计划',
    goal: opts.goal ?? '测试目标',
    constraints: opts.constraints ?? ['保持兼容'],
    tasks,
  }
}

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

  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'B' }] }), /依赖未完成/)
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'start', id: 'B' }] }), /依赖未完成/)
  assert.throws(
    () => applyChanges(pi, ctx, { changes: [{ op: 'update', id: 'C', title: '改名' }] }),
    /版本号/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: 99, changes: [{ op: 'update', id: 'C', title: '改名' }] }),
    /版本已变化/,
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
    /依赖未完成/,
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
    /循环/,
  )
  assert.equal(ensureTodo(pi, ctx).version, v)
  applyChanges(pi, ctx, { version: v, changes: [{ op: 'add', id: 'CH', title: '子项', parentId: 'X' }] })
  v = ensureTodo(pi, ctx).version
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'CH', dependsOn: ['X'] }] }),
    /上级/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'X', dependsOn: ['CH'] }] }),
    /下级/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'X', parentId: 'CH' }] }),
    /父子层级形成循环/,
  )
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'cancel', id: 'X' }] }), /子任务/)
  // 子项完成后父任务仍需单独完成
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'CH' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'X')!.status, 'pending')
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'X' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'X')!.status, 'completed')
  applyChanges(pi, ctx, { changes: [{ op: 'add', id: 'DEP', title: '依赖者', dependsOn: ['Y'] }] })
  v = ensureTodo(pi, ctx).version
  assert.throws(() => applyChanges(pi, ctx, { version: v, changes: [{ op: 'remove', id: 'X' }] }), /子任务/)
  assert.throws(() => applyChanges(pi, ctx, { version: v, changes: [{ op: 'remove', id: 'Y' }] }), /依赖/)
})

test('已批准计划任务：仅跟踪状态、可增补子任务、继承父依赖且完成强制验收证据', () => {
  const { pi, ctx } = makeHost()
  const plan = makeApproved(ctx, {
    planId: 'plan-a',
    approvalId: 'appr-1',
    revision: 1,
    constraints: ['不改公共接口'],
    tasks: [
      { id: 'T1', title: '基础模块', detailText: 'T1 绝密验收正文' },
      { id: 'T2', title: '上层模块', dependsOn: ['T1'], detailText: 'T2 验收' },
    ],
  })
  const { listId } = importApproved(pi, ctx, plan)
  let list = ensureTodo(pi, ctx).active!
  assert.equal(list.listId, listId)
  assert.equal(list.source, 'plan')
  assert.equal(list.goal, '测试目标')
  assert.deepEqual(list.constraints, ['不改公共接口'])
  const v = ensureTodo(pi, ctx).version
  assert.equal(JSON.stringify(readTodo(pi, ctx)).includes('T1 绝密验收正文'), false)
  assert.match(readTodo(pi, ctx, { id: 'T1', detail: true }).detailText ?? '', /T1 绝密验收正文/)
  // 批准字段不可通过待办更新改动
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'T1', title: '偷改' }] }),
    /已批准/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'T2', dependsOn: [] }] }),
    /已批准/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { version: v, changes: [{ op: 'update', id: 'T1', goal: '偷改目标' }] }),
    /已批准/,
  )
  assert.throws(
    () =>
      applyChanges(pi, ctx, {
        version: v,
        changes: [
          { op: 'update', id: 'T1', detailPatch: [{ op: 'add', section: 'constraints', text: '绕过批准' }] },
        ],
      }),
    /已批准/,
  )
  assert.throws(
    () =>
      applyChanges(pi, ctx, {
        version: v,
        changes: [{ op: 'update', id: 'T1', detail: { acceptance: ['替换'] } }],
      }),
    /已批准/,
  )
  assert.throws(() => applyChanges(pi, ctx, { version: v, changes: [{ op: 'remove', id: 'T1' }] }), /已批准/)
  assert.equal(ensureTodo(pi, ctx).version, v)
  // 完成批准任务必须在变更中提供独立验收证据
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'T1' }] }), /验收证据/)
  // 允许在批准任务内部增补子任务
  applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'S1', parentId: 'T1', title: '补充验证' },
      { op: 'add', id: 'S2', parentId: 'T2', title: '补充测试' },
    ],
  })
  list = ensureTodo(pi, ctx).active!
  assert.equal(list.tasks.find((t) => t.id === 'S1')!.approved, false)
  // 子任务不能跳过父依赖：S2 继承 T2 的依赖 T1
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'start', id: 'S2' }] }), /依赖未完成/)
  // 有未完成子任务时不能完成 T1
  assert.throws(
    () =>
      applyChanges(pi, ctx, {
        version: ensureTodo(pi, ctx).version,
        changes: [{ op: 'complete', id: 'T1', evidence: '已验收' }],
      }),
    /子任务/,
  )
  // 完成手动子任务后，父任务仍待单独验收
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'S1' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'T1')!.status, 'pending')
  let cur = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, {
    version: cur,
    changes: [{ op: 'complete', id: 'T1', evidence: '人工复核：模块测试全部通过' }],
  })
  const t1 = ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'T1')!
  assert.equal(t1.status, 'completed')
  assert.equal(t1.evidence?.text, '人工复核：模块测试全部通过')
  assert.equal(t1.evidence?.version, cur)
  // T1 完成后，S2 继承的父依赖已满足
  applyChanges(pi, ctx, { changes: [{ op: 'start', id: 'S2' }] })
  assert.throws(
    () =>
      applyChanges(pi, ctx, {
        version: ensureTodo(pi, ctx).version,
        changes: [{ op: 'complete', id: 'T2', evidence: '过早' }],
      }),
    /子任务/,
  )
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'S2' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'T2')!.status, 'pending')
  cur = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, { version: cur, changes: [{ op: 'complete', id: 'T2', evidence: '上层复验通过' }] })
  assert.equal(ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'T2')!.status, 'completed')
  // 仍有已完成依赖方时不能重新打开
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'reopen', id: 'T1' }] }), /依赖它的任务/)
})

test('计划导入幂等、清单切换自动保留历史并可恢复', () => {
  const { pi, ctx, emitted } = makeHost()
  const planA = makeApproved(ctx, {
    planId: 'plan-a',
    approvalId: 'a-1',
    revision: 1,
    title: '计划 A',
    tasks: [
      { id: 'A1', title: 'A1' },
      { id: 'A2', title: 'A2' },
    ],
  })
  const first = importApproved(pi, ctx, planA)
  assert.equal(ensureTodo(pi, ctx).version, 1)
  const second = importApproved(pi, ctx, planA)
  assert.equal(second.listId, first.listId)
  assert.equal(ensureTodo(pi, ctx).version, 1)
  assert.equal(ensureTodo(pi, ctx).active!.tasks.length, 2)
  assert.equal(emitted.filter((e) => e.channel === 'pw:todo:changed').length, 0)
  const planB = makeApproved(ctx, {
    planId: 'plan-b',
    approvalId: 'b-1',
    revision: 1,
    title: '计划 B',
    tasks: [{ id: 'B1', title: 'B1' }],
  })
  const b = importApproved(pi, ctx, planB)
  assert.notEqual(b.listId, first.listId)
  let st = ensureTodo(pi, ctx)
  assert.equal(st.active!.listId, b.listId)
  assert.equal(st.history.length, 1)
  assert.equal(st.history[0].listId, first.listId)
  const v = st.version
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'restore', listId: first.listId }] }), /版本号/)
  applyChanges(pi, ctx, { version: v, changes: [{ op: 'restore', listId: first.listId }] })
  st = ensureTodo(pi, ctx)
  assert.equal(st.active!.listId, first.listId)
  assert.equal(st.active!.tasks.length, 2)
  assert.equal(st.history.length, 1)
  assert.equal(st.history[0].listId, b.listId)
  // 重放旧审批不改变当前活动清单
  const vAfter = st.version
  assert.equal(importApproved(pi, ctx, planA).listId, first.listId)
  assert.equal(ensureTodo(pi, ctx).version, vAfter)
  assert.equal(importApproved(pi, ctx, planB).listId, b.listId)
  assert.equal(ensureTodo(pi, ctx).active!.listId, first.listId)
  // 归档 → 无活动清单，面板行清空
  let v2 = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, { version: v2, changes: [{ op: 'archive' }] })
  st = ensureTodo(pi, ctx)
  assert.equal(st.active, undefined)
  assert.equal(st.history.length, 2)
  assert.deepEqual(panelLines(st), [])
  // 恢复后再清空：原清单进入历史可恢复
  v2 = st.version
  applyChanges(pi, ctx, { version: v2, changes: [{ op: 'restore', listId: first.listId }] })
  v2 = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, { version: v2, changes: [{ op: 'clear' }] })
  st = ensureTodo(pi, ctx)
  assert.equal(st.active, undefined)
  assert.equal(
    st.history.some((l) => l.listId === first.listId),
    true,
  )
})

test('计划修订：稳定 ID 协调、待复验、运行中通知、移除取消与防重复导入', () => {
  const { pi, ctx } = makeHost()
  const v1 = makeApproved(ctx, {
    planId: 'plan-r',
    approvalId: 'r-1',
    revision: 1,
    title: '修订计划',
    goal: '原目标',
    constraints: ['原约束'],
    tasks: [
      { id: 'A', title: '保持不变', detailText: 'A 验收' },
      { id: 'B', title: '运行中任务', detailText: 'B 旧验收' },
      { id: 'C', title: '将变更的完成任务', detailText: 'C 旧验收' },
      { id: 'D', title: '将被移除', detailText: 'D 验收' },
    ],
  })
  const { listId } = importApproved(pi, ctx, v1)
  applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'M', title: 'B 的子任务', parentId: 'B' },
      { op: 'add', id: 'S', title: 'A 的保留子任务', parentId: 'A' },
    ],
  })
  applyChanges(pi, ctx, {
    changes: [
      { op: 'complete', id: 'M' },
      { op: 'complete', id: 'S' },
    ],
  })
  let v = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, { version: v, changes: [{ op: 'complete', id: 'A', evidence: 'A-证据-1' }] })
  v = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, { version: v, changes: [{ op: 'complete', id: 'C', evidence: 'C-证据-旧' }] })
  assert.equal(bindTask(pi, ctx, 'B', 'agent-B').status, 'in_progress')
  assert.equal(bindTask(pi, ctx, 'D', 'agent-D').status, 'in_progress')
  const vBefore = ensureTodo(pi, ctx).version
  const v2 = makeApproved(ctx, {
    planId: 'plan-r',
    approvalId: 'r-2',
    revision: 2,
    title: '修订计划 v2',
    goal: '原目标',
    constraints: ['原约束'],
    tasks: [
      { id: 'A', title: '保持不变', detailText: 'A 验收' },
      { id: 'B', title: '运行中任务（已修订）', detailText: 'B 新验收' },
      { id: 'C', title: '将变更的完成任务', goal: '新子目标', detailText: 'C 旧验收' },
      { id: 'E', title: '新增任务', detailText: 'E 验收' },
    ],
  })
  const changeEvents: any[] = []
  pi.events.on('pw:todo:changed', (ev: any) => changeEvents.push(ev))
  const r2 = importApproved(pi, ctx, v2)
  assert.equal(r2.listId, listId)
  let st = ensureTodo(pi, ctx)
  assert.equal(st.active!.listId, listId)
  assert.equal(st.active!.planRevision, 2)
  assert.equal(st.active!.goal, '原目标')
  assert.deepEqual(st.active!.constraints, ['原约束'])
  assert.equal(st.version, vBefore + 1)
  const tasks = new Map(st.active!.tasks.map((t) => [t.id, t]))
  assert.equal(tasks.has('D'), false)
  // 不变任务保持完成与旧证据
  assert.equal(tasks.get('A')!.status, 'completed')
  assert.equal(tasks.get('A')!.evidence?.text, 'A-证据-1')
  // 运行中且变更：保持执行与绑定并通知
  const b = tasks.get('B')!
  assert.equal(b.status, 'in_progress')
  assert.equal(b.agentId, 'agent-B')
  assert.equal(b.title, '运行中任务（已修订）')
  assert.equal(b.reverify, true)
  // 已完成且变更：改待复验，旧证据保留但不足以直接完成
  const c = tasks.get('C')!
  assert.equal(c.status, 'pending')
  assert.equal(c.reverify, true)
  assert.equal(c.agentId, undefined)
  assert.equal(c.evidence?.text, 'C-证据-旧')
  assert.equal(c.goal, '新子目标')
  // 子任务继承上级变更
  const m = tasks.get('M')!
  assert.equal(m.status, 'pending')
  assert.equal(m.reverify, true)
  assert.equal(m.approved, false)
  // 未受影响上级下的手动子任务保持完成
  assert.equal(tasks.get('S')!.status, 'completed')
  assert.notEqual(tasks.get('S')!.reverify, true)
  // 新增计划任务
  assert.equal(tasks.get('E')!.status, 'pending')
  assert.equal(tasks.get('E')!.approved, true)
  // 逐个通知：B 更新、D 移除取消
  assert.equal(changeEvents.length, 2)
  const evB = changeEvents.find((e) => e.task.id === 'B')
  const evD = changeEvents.find((e) => e.task.id === 'D')
  assert.equal(evB?.task.status, 'in_progress')
  assert.equal(evB?.task.agentId, 'agent-B')
  assert.equal(evB?.ctx, ctx)
  assert.equal(evD?.task.status, 'cancelled')
  assert.equal(evD?.ctx, ctx)
  // 修订后完成须携当前版本号与新证据
  assert.throws(
    () => applyChanges(pi, ctx, { version: st.version, changes: [{ op: 'complete', id: 'C' }] }),
    /验收证据/,
  )
  assert.throws(
    () => applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'C', evidence: 'C-证据-新' }] }),
    /版本号/,
  )
  assert.throws(
    () =>
      applyChanges(pi, ctx, {
        version: vBefore,
        changes: [{ op: 'complete', id: 'C', evidence: 'C-证据-新' }],
      }),
    /版本已变化/,
  )
  const beforeComplete = st.version
  applyChanges(pi, ctx, {
    version: beforeComplete,
    changes: [{ op: 'complete', id: 'C', evidence: 'C-证据-新' }],
  })
  const c2 = ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'C')!
  assert.equal(c2.status, 'completed')
  assert.equal(c2.reverify, false)
  assert.equal(c2.evidence?.text, 'C-证据-新')
  assert.equal(c2.evidence?.version, beforeComplete)
  // 过期修订与冲突审批编号被拒绝，重放同 approvalId 幂等
  assert.throws(
    () => importApproved(pi, ctx, { ...v2, approvalId: 'r-stale-2', revision: 2 }),
    /修订版本过旧/,
  )
  assert.throws(
    () => importApproved(pi, ctx, { ...v2, approvalId: 'r-stale-1', revision: 1 }),
    /修订版本过旧/,
  )
  const vAfter = ensureTodo(pi, ctx).version
  assert.equal(importApproved(pi, ctx, v2).listId, listId)
  assert.equal(ensureTodo(pi, ctx).version, vAfter)
  assert.equal(changeEvents.length, 2)
  assert.throws(() => importApproved(pi, ctx, { ...v2, planId: 'other-plan' }), /审批编号/)
  assert.equal(importApproved(pi, ctx, v1).listId, listId)
  assert.equal(ensureTodo(pi, ctx).active!.planRevision, 2)
  // 归档该计划清单后再修订：自动切回并保留任务状态
  applyChanges(pi, ctx, { version: ensureTodo(pi, ctx).version, changes: [{ op: 'archive' }] })
  const v3 = makeApproved(ctx, {
    planId: 'plan-r',
    approvalId: 'r-3',
    revision: 3,
    title: '修订计划 v3',
    goal: '新目标 3',
    constraints: ['新约束'],
    tasks: [
      { id: 'A', title: '保持不变', detailText: 'A 验收' },
      { id: 'B', title: '运行中任务（已修订）', detailText: 'B 新验收' },
      { id: 'C', title: '将变更的完成任务', goal: '新子目标', detailText: 'C 旧验收' },
      { id: 'E', title: '新增任务', detailText: 'E 验收' },
    ],
  })
  assert.equal(importApproved(pi, ctx, v3).listId, listId)
  const st3 = ensureTodo(pi, ctx)
  assert.equal(st3.active!.listId, listId)
  assert.equal(st3.active!.planRevision, 3)
  assert.equal(st3.active!.goal, '新目标 3')
  assert.deepEqual(st3.active!.constraints, ['新约束'])
  assert.equal(st3.history.length, 0)
  const t3 = new Map(st3.active!.tasks.map((t) => [t.id, t]))
  // 全局目标与约束变化会让旧完成结果全部进入待复验
  assert.equal(t3.get('A')!.status, 'pending')
  assert.equal(t3.get('A')!.reverify, true)
  assert.equal(t3.get('C')!.status, 'pending')
  assert.equal(t3.get('C')!.reverify, true)
  assert.equal(t3.get('S')!.status, 'pending')
  assert.equal(t3.get('S')!.reverify, true)
  assert.equal(t3.get('B')!.status, 'in_progress')
  assert.equal(t3.get('B')!.agentId, 'agent-B')
  assert.equal(t3.get('E')!.status, 'pending')
  const lastB = changeEvents.filter((e) => e.task.id === 'B').at(-1)
  assert.equal(lastB?.task.status, 'in_progress')
})

test('复制分叉：解除执行者绑定并待接手，已完成保留证据与详情副本', () => {
  const { pi, ctx, sm } = makeHost()
  const plan = makeApproved(ctx, {
    planId: 'plan-f',
    approvalId: 'f-1',
    revision: 1,
    tasks: [
      { id: 'F1', title: '先做', detailText: 'F1 详情正文' },
      { id: 'F2', title: '执行中', dependsOn: ['F1'] },
      { id: 'F3', title: '已报告', dependsOn: ['F1'] },
    ],
  })
  const { listId } = importApproved(pi, ctx, plan)
  bindTask(pi, ctx, 'F1', 'agent-1')
  const v = ensureTodo(pi, ctx).version
  applyChanges(pi, ctx, { version: v, changes: [{ op: 'complete', id: 'F1', evidence: 'F1 已完成证据' }] })
  bindTask(pi, ctx, 'F2', 'agent-2')
  bindTask(pi, ctx, 'F3', 'agent-3')
  assert.equal(reportTask(pi, ctx, 'F3', 'agent-3', true, '实现完毕，等待验收'), true)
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
  const t3 = st.active!.tasks.find((t) => t.id === 'F3')!
  assert.equal(t1.status, 'completed')
  assert.equal(t1.agentId, undefined) // 完成时已解除绑定
  assert.equal(t1.evidence?.text, 'F1 已完成证据')
  assert.equal(t2.status, 'pending')
  assert.equal(t2.takeover, true)
  assert.equal(t2.agentId, undefined)
  assert.equal(t3.status, 'pending')
  assert.equal(t3.agentId, undefined)
  assert.equal(t3.takeover, false)
  assert.equal(t3.report?.summary, '实现完毕，等待验收')
  // 分叉清单重新编号，审批/计划索引同步指向新编号
  const forkListId = st.active!.listId
  assert.notEqual(forkListId, listId)
  assert.equal(st.active!.sourceListId, listId)
  assert.equal(st.imports['f-1'].listId, forkListId)
  assert.equal(st.plans['plan-f'].listId, forkListId)
  assert.match(readTodo(forkPi, forkCtx, { id: 'F1', detail: true }).detailText ?? '', /F1 详情正文/)
  // 分叉中重新导入同一审批幂等，不重复建清单也不再次改号
  const before = st.version
  assert.equal(importApproved(forkPi, forkCtx, plan).listId, forkListId)
  assert.equal(ensureTodo(forkPi, forkCtx).version, before)
  assert.equal(ensureTodo(forkPi, forkCtx).active!.listId, forkListId)
  // 待接手任务可由新执行者接手
  const bound = bindTask(forkPi, forkCtx, 'F2', 'agent-new')
  assert.equal(bound.status, 'in_progress')
  assert.equal(bound.agentId, 'agent-new')
  assert.equal(bound.takeover, false)
})

test('委派桥接：get 就绪与 blockedReason、bind 状态校验、report 不自动完成', () => {
  const { pi, ctx } = makeHost()
  applyChanges(pi, ctx, {
    changes: [
      { op: 'add', id: 'R', title: '根任务', detail: { acceptance: ['根验收'] } },
      { op: 'add', id: 'P', title: '父任务', dependsOn: ['R'] },
      { op: 'add', id: 'C', title: '子任务', parentId: 'P' },
      { op: 'add', id: 'U', title: '带详情任务', detail: { acceptance: ['U 验收'] } },
    ],
  })
  const listId = ensureTodo(pi, ctx).active!.listId
  const blockedC = getDelegation(pi, ctx, 'C')!
  assert.equal(blockedC.listId, listId)
  assert.deepEqual(
    blockedC.parents.map((p) => p.id),
    ['P'],
  )
  assert.match(blockedC.blockedReason ?? '', /依赖未完成/)
  assert.throws(() => bindTask(pi, ctx, 'C', 'agent-c'), /暂不可分派/)
  assert.equal(getDelegation(pi, ctx, 'R')!.blockedReason, undefined)
  const bound = bindTask(pi, ctx, 'R', 'agent-r')
  assert.equal(bound.status, 'in_progress')
  assert.equal(bound.agentId, 'agent-r')
  const vBound = ensureTodo(pi, ctx).version
  bindTask(pi, ctx, 'R', 'agent-r')
  assert.equal(ensureTodo(pi, ctx).version, vBound)
  assert.match(getDelegation(pi, ctx, 'R')!.blockedReason ?? '', /正在执行/)
  assert.throws(() => bindTask(pi, ctx, 'R', 'agent-other'), /其他执行者|已开始执行/)
  assert.equal(reportTask(pi, ctx, 'R', 'agent-other', true, '冒名报告'), false)
  assert.equal(reportTask(pi, ctx, 'R', 'agent-r', true, '已完成 R，请验收'), true)
  let rTask = ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'R')!
  // 报告绝不自动完成：回到未验收待办并解除执行者绑定
  assert.equal(rTask.status, 'pending')
  assert.equal(rTask.agentId, undefined)
  assert.equal(rTask.takeover, false)
  assert.equal(rTask.report?.ok, true)
  assert.equal(rTask.report?.summary, '已完成 R，请验收')
  assert.equal(getDelegation(pi, ctx, 'R')!.blockedReason, undefined)
  const bound2 = bindTask(pi, ctx, 'R', 'agent-r2')
  assert.equal(bound2.status, 'in_progress')
  assert.equal(bound2.agentId, 'agent-r2')
  const unbound = bindTask(pi, ctx, 'R', '')
  assert.equal(unbound.status, 'pending')
  assert.equal(unbound.agentId, undefined)
  assert.equal(unbound.takeover, true)
  const bound3 = bindTask(pi, ctx, 'R', 'agent-r3')
  assert.equal(bound3.status, 'in_progress')
  assert.equal(bound3.agentId, 'agent-r3')
  assert.equal(bound3.takeover, false)
  applyChanges(pi, ctx, { changes: [{ op: 'complete', id: 'R' }] })
  assert.equal(getDelegation(pi, ctx, 'C')!.blockedReason, undefined)
  assert.equal(bindTask(pi, ctx, 'C', 'agent-c').status, 'in_progress')
  // 详情失效时 get 返回 blockedReason，bind 拒绝
  const u = ensureTodo(pi, ctx).active!.tasks.find((t) => t.id === 'U')!
  rmSync(detailPath(ctx, u.detail!))
  assert.match(getDelegation(pi, ctx, 'U')!.blockedReason ?? '', /详情/)
  assert.throws(() => bindTask(pi, ctx, 'U', 'agent-u'), /暂不可分派|详情/)
  assert.throws(() => bindTask(pi, ctx, 'R', 'agent-x'), /状态不可分派|已完成/)
  assert.throws(() => bindTask(pi, ctx, 'R', ''), /不能解除/)
  assert.equal(getDelegation(pi, ctx, 'NOPE'), undefined)
})

test('插件装配：工具/命令注册、pw:todo:probe 握手、规划锁定与只读读取', async () => {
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
  assert.ok(tools.find((t) => t.name === 'todo_delegate'))
  assert.ok(commands.find((c) => c.name === 'todo'))
  const ctx: any = { sessionManager: h.sm, hasUI: false, mode: 'print' }
  let receiver: any
  pi.events.emit('pw:todo:probe', {
    accept: (r: any) => {
      receiver = r
    },
  })
  assert.equal(receiver?.version, 1)
  assert.equal(typeof receiver?.importPlan, 'function')
  const plan = makeApproved(ctx, {
    planId: 'plan-i',
    approvalId: 'i-1',
    revision: 1,
    tasks: [{ id: 'I1', title: '集成任务', detailText: 'I1 正文' }],
  })
  const receipt = receiver.importPlan(ctx, plan)
  assert.equal(typeof receipt.listId, 'string')
  assert.equal(ensureTodo(pi, ctx).active!.listId, receipt.listId)
  // 会话恢复钩子不抛异常
  for (const fn of handlers.get('session_start') ?? []) fn({ type: 'session_start', reason: 'startup' }, ctx)
  // todo_read 工具：默认仅索引，detail:true 才读正文
  const readTool = tools.find((t) => t.name === 'todo_read')
  const readDefault = await readTool.execute('c1', {}, undefined, undefined, ctx)
  assert.equal(JSON.stringify(readDefault).includes('I1 正文'), false)
  assert.match(readDefault.content[0].text, /集成任务/)
  const readDetail = await readTool.execute('c2', { id: 'I1', detail: true }, undefined, undefined, ctx)
  assert.match(readDetail.content[0].text, /I1 正文/)
  // todo_update 工具：增补、锁定字段拒绝、旧版本拒绝
  const updateTool = tools.find((t) => t.name === 'todo_update')
  const up1 = await updateTool.execute(
    'c3',
    { changes: [{ op: 'add', id: 'I2', title: '子任务', parentId: 'I1' }] },
    undefined,
    undefined,
    ctx,
  )
  assert.match(up1.content[0].text, /add I2/)
  const st1 = ensureTodo(pi, ctx)
  await assert.rejects(
    () =>
      updateTool.execute(
        'c4',
        { version: st1.version, changes: [{ op: 'update', id: 'I1', title: '绕过' }] },
        undefined,
        undefined,
        ctx,
      ),
    /已批准/,
  )
  await assert.rejects(
    () =>
      updateTool.execute(
        'c5',
        { version: st1.version - 1, changes: [{ op: 'update', id: 'I1', title: '旧版本' }] },
        undefined,
        undefined,
        ctx,
      ),
    /版本已变化/,
  )
  await updateTool.execute('c6', { changes: [{ op: 'complete', id: 'I2' }] }, undefined, undefined, ctx)
  const st2 = ensureTodo(pi, ctx)
  assert.ok(st2.version > st1.version)
  // 规划锁定探针：读取可用，写入被拒绝
  const off = pi.events.on('pw:plan:lock', (data: any) => data.block())
  assert.throws(() => applyChanges(pi, ctx, { changes: [{ op: 'add', title: '规划中不应写入' }] }), /规划/)
  assert.throws(() => bindTask(pi, ctx, 'I1', 'agent-x'), /规划/)
  assert.equal(readTodo(pi, ctx).version, st2.version)
  off()
  assert.equal(
    applyChanges(pi, ctx, { changes: [{ op: 'add', title: '退出规划后可写入', parentId: 'I1' }] }).ok,
    true,
  )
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
  bindTask(pi, ctx, 'TA', 'agent-a')
  bindTask(pi, ctx, 'TA', '')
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
