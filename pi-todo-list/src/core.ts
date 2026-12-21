import { randomUUID } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  detailPath,
  loadState,
  makeDetail,
  patchDetail,
  plain,
  readDetail,
  readDocument,
  saveState,
  sections,
  validId,
  type Approved,
  type DetailIndex,
  type Section,
  type TaskSpec,
} from './common/storage.ts'
import { updatePanel } from './common/panel.ts'
import { countsOf, panelLines, progressStats, taskStatusLabel } from './render.ts'
import {
  type ChangeResult,
  type DelegationView,
  type HistorySummary,
  type ReadOptions,
  type ReadSummary,
  type Task,
  type TaskChange,
  type TaskStatus,
  type TaskSummary,
  type TodoList,
  type TodoState,
  type UpdateInput,
  type UpdateResult,
} from './types.ts'

export const STATE_KEY = 'pw:todo:v1'

export type TodoCtx = Pick<ExtensionContext, 'sessionManager'> &
  Partial<Pick<ExtensionContext, 'ui' | 'hasUI' | 'mode'>>

function now(): number {
  return Date.now()
}

function freshState(sid: string): TodoState {
  return { schema: 1, ownerSessionId: sid, version: 0, history: [], imports: {}, plans: {}, updatedAt: now() }
}

function normalizeList(raw: any): TodoList {
  return {
    listId: String(raw?.listId ?? ''),
    ...(raw?.sourceListId ? { sourceListId: String(raw.sourceListId) } : {}),
    title: typeof raw?.title === 'string' ? raw.title : '待办清单',
    goal: typeof raw?.goal === 'string' ? raw.goal : '',
    constraints: Array.isArray(raw?.constraints)
      ? raw.constraints.filter((x: any) => typeof x === 'string')
      : [],
    tasks: Array.isArray(raw?.tasks) ? raw.tasks : [],
    version: Number.isInteger(raw?.version) ? raw.version : 0,
    source: raw?.source === 'plan' ? 'plan' : 'manual',
    ...(raw?.planId ? { planId: raw.planId } : {}),
    ...(raw?.approvalId ? { approvalId: raw.approvalId } : {}),
    ...(Number.isInteger(raw?.planRevision) ? { planRevision: raw.planRevision } : {}),
    createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : 0,
    updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : 0,
    ...(Number.isFinite(raw?.archivedAt) ? { archivedAt: raw.archivedAt } : {}),
    ...(raw?.archiveReason ? { archiveReason: raw.archiveReason } : {}),
  }
}

function readState(ctx: TodoCtx): TodoState {
  const sid = ctx.sessionManager.getSessionId()
  const raw = loadState<TodoState>(ctx, STATE_KEY)
  if (!raw || (raw as any).schema !== 1) return freshState(sid)
  return {
    schema: 1,
    ownerSessionId: typeof raw.ownerSessionId === 'string' ? raw.ownerSessionId : sid,
    version: Number.isInteger(raw.version) ? raw.version : 0,
    ...(raw.active ? { active: normalizeList(raw.active) } : {}),
    history: Array.isArray(raw.history) ? raw.history.map(normalizeList) : [],
    imports: raw.imports && typeof raw.imports === 'object' ? { ...raw.imports } : {},
    plans: raw.plans && typeof raw.plans === 'object' ? { ...raw.plans } : {},
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now(),
  }
}

function archiveIntoHistory(
  state: TodoState,
  list: TodoList,
  reason: TodoList['archiveReason'],
  at: number,
): void {
  const archived: TodoList = structuredClone(list)
  archived.archivedAt = at
  archived.archiveReason = reason
  archived.updatedAt = at
  state.history.push(archived)
  if (state.active?.listId === list.listId) delete state.active
}

function adoptForSession(state: TodoState, sid: string): void {
  const lists: TodoList[] = [...(state.active ? [state.active] : []), ...state.history]
  for (const list of lists) {
    const original = list.listId
    list.sourceListId = original
    list.listId = 'list-' + randomUUID()
    for (const record of [...Object.values(state.imports), ...Object.values(state.plans)])
      if (record.listId === original) record.listId = list.listId
    for (const task of list.tasks) {
      if (task.status === 'in_progress') {
        task.status = 'pending'
        task.takeover = true
        delete task.agentId
        task.revision = (task.revision ?? 0) + 1
        task.updatedAt = now()
      } else if (task.agentId && task.status !== 'completed' && task.status !== 'cancelled') {
        // 解除分叉副本中非完成任务的执行者绑定；已完成任务保留证据。
        delete task.agentId
        task.revision = (task.revision ?? 0) + 1
        task.updatedAt = now()
      }
    }
  }
  state.ownerSessionId = sid
}

function commit(pi: ExtensionAPI, ctx: TodoCtx, state: TodoState): void {
  state.version += 1
  const at = now()
  state.updatedAt = at
  if (state.active) {
    state.active.version = state.version
    state.active.updatedAt = at
  }
  saveState(pi, ctx, STATE_KEY, state)
}

/** 读取当前分支待办状态；若分支来自复制分叉（owner 不同）则自动交接并落盘。 */
export function ensureTodo(pi: ExtensionAPI, ctx: TodoCtx): TodoState {
  const state = readState(ctx)
  const sid = ctx.sessionManager.getSessionId()
  if (state.ownerSessionId !== sid) {
    adoptForSession(state, sid)
    commit(pi, ctx, state)
  }
  return state
}
export function restoreAssignments(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  stale: (ctx: ExtensionContext, id: string) => boolean,
) {
  const state = ensureTodo(pi, ctx)
  let changed = false
  for (const t of state.active?.tasks ?? []) {
    if (t.status !== 'in_progress' || !t.agentId || !stale(ctx, t.agentId)) continue
    delete t.agentId
    t.takeover = true
    t.reverify = true
    t.status = 'pending'
    t.updatedAt = now()
    changed = true
  }
  if (changed) commit(pi, ctx, state)
  return state
}

export function refreshPanel(ctx: TodoCtx, state: TodoState): void {
  try {
    updatePanel(ctx as ExtensionContext, 'todo', panelLines(state))
  } catch {
    // 面板刷新失败不能影响待办数据写入。
  }
}

export function planLocked(pi: Pick<ExtensionAPI, 'events'>): boolean {
  let locked = false
  try {
    pi.events.emit('pw:plan:lock', {
      block: () => {
        locked = true
      },
    })
  } catch {
    // 事件总线不可用时按未锁定处理。
  }
  return locked
}

function assertUnlocked(pi: Pick<ExtensionAPI, 'events'>): void {
  if (planLocked(pi)) throw Error('规划进行中，暂不能修改待办；请先完成规划或由用户批准执行')
}

/* -------------------------------------------------- 图校验与层级 */

export function ancestorsOf(tasks: readonly Task[], id: string): Task[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const out: Task[] = []
  const seen = new Set<string>([id])
  let p = byId.get(id)?.parentId
  while (p) {
    if (seen.has(p)) break
    seen.add(p)
    const parent = byId.get(p)
    if (!parent) break
    out.unshift(parent)
    p = parent.parentId
  }
  return out
}

export function descendantsOf(tasks: readonly Task[], id: string): Task[] {
  const children = new Map<string, Task[]>()
  for (const t of tasks) {
    if (!t.parentId) continue
    const arr = children.get(t.parentId) ?? []
    arr.push(t)
    children.set(t.parentId, arr)
  }
  const out: Task[] = []
  const seen = new Set<string>([id])
  const queue = [...(children.get(id) ?? [])]
  while (queue.length) {
    const t = queue.shift()!
    if (seen.has(t.id)) continue
    seen.add(t.id)
    out.push(t)
    queue.push(...(children.get(t.id) ?? []))
  }
  return out
}

/** 严格校验编号唯一、父子层级、直接依赖与继承父依赖后的有效依赖无环。 */
export function validateGraph(tasks: readonly Task[]): void {
  if (!Array.isArray(tasks)) throw Error('任务列表格式无效')
  if (tasks.length > 300) throw Error('任务数量超过 300 项')
  const byId = new Map<string, Task>()
  for (const t of tasks) {
    if (!t || typeof t !== 'object' || !validId(t.id)) throw Error('任务编号无效')
    if (byId.has(t.id)) throw Error('任务编号重复: ' + t.id)
    if (typeof t.title !== 'string' || !t.title.trim()) throw Error('任务缺少标题: ' + t.id)
    if (!Array.isArray(t.dependsOn)) throw Error('任务依赖格式无效: ' + t.id)
    byId.set(t.id, t)
  }
  const anc = new Map<string, string[]>()
  for (const t of tasks) {
    const chain: string[] = []
    const seen = new Set<string>([t.id])
    let p: string | undefined = t.parentId
    while (p !== undefined && p !== null && p !== '') {
      if (!validId(p)) throw Error('上级任务编号无效: ' + String(p))
      if (!byId.has(p)) throw Error('上级任务不存在: ' + p)
      if (seen.has(p)) throw Error('任务父子层级形成循环: ' + t.id)
      seen.add(p)
      chain.push(p)
      p = byId.get(p)!.parentId
    }
    anc.set(t.id, chain)
  }
  for (const t of tasks) {
    const ownAnc = new Set(anc.get(t.id)!)
    for (const d of new Set(t.dependsOn)) {
      if (!validId(d) || !byId.has(d)) throw Error('依赖的任务不存在: ' + String(d))
      if (d === t.id) throw Error('任务不能依赖自身: ' + t.id)
      if (ownAnc.has(d)) throw Error('子任务不能依赖上级任务: ' + t.id + ' → ' + d)
      if (anc.get(d)!.includes(t.id)) throw Error('任务不能依赖下级任务: ' + t.id + ' → ' + d)
    }
  }
  const eff = new Map<string, string[]>()
  for (const t of tasks) {
    const deps = new Set<string>(t.dependsOn)
    for (const a of anc.get(t.id)!) {
      for (const d of byId.get(a)!.dependsOn) deps.add(d)
    }
    if (deps.has(t.id)) throw Error('任务继承的依赖形成循环: ' + t.id)
    // A parent cannot be accepted until all its children finish.
    for (const child of tasks) if (child.parentId === t.id) deps.add(child.id)
    eff.set(t.id, [...deps])
  }
  const color = new Map<string, number>()
  const visit = (id: string): void => {
    const c = color.get(id) ?? 0
    if (c === 1) throw Error('任务依赖形成循环')
    if (c === 2) return
    color.set(id, 1)
    for (const d of eff.get(id) ?? []) visit(d)
    color.set(id, 2)
  }
  for (const t of tasks) visit(t.id)
}

export function effectiveDeps(tasks: readonly Task[], task: Task): Task[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const ids = new Set<string>(task.dependsOn)
  for (const a of ancestorsOf(tasks, task.id)) {
    for (const d of a.dependsOn) ids.add(d)
  }
  ids.delete(task.id)
  const out: Task[] = []
  for (const id of ids) {
    const t = byId.get(id)
    if (t) out.push(t)
  }
  return out
}

/* -------------------------------------------------- 基础清洗 */

function cleanLine(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string') throw Error(label + '格式无效')
  return plain(value, max).replace(/\s+/g, ' ')
}

function optionalGoal(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw Error('任务目标格式无效')
  if (!value.trim()) return undefined
  return cleanLine(value, 1600, '任务目标')
}

function cleanAgentId(value: unknown): string {
  if (typeof value !== 'string') throw Error('执行者标识格式无效')
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value))
    throw Error('执行者标识不能包含控制字符')
  const s = value.trim()
  if (!s || s.length > 160) throw Error('执行者标识无效')
  return s
}

function cleanEvidence(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw Error('验收证据格式无效')
  if (!value.trim()) return undefined
  return cleanLine(value, 2000, '验收证据')
}

function normalizeDeps(list: TodoList, raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw Error('任务依赖格式无效')
  if (raw.length > 300) throw Error('任务依赖数量过多')
  const ids = new Set<string>()
  for (const d of raw) {
    if (typeof d !== 'string' || !validId(d)) throw Error('依赖编号无效: ' + String(d))
    if (!list.tasks.some((t) => t.id === d)) throw Error('依赖的任务不存在: ' + d)
    ids.add(d)
  }
  return [...ids]
}

function nextTaskId(tasks: readonly Task[]): string {
  const used = new Set(tasks.map((t) => t.id))
  let n = 1
  while (used.has('t' + n)) n++
  return 't' + n
}

/* -------------------------------------------------- 就绪检查与任务状态操作 */

function detailError(ctx: TodoCtx, task: Task): string | undefined {
  if (!task.detail) return undefined
  try {
    readDocument(ctx, task.detail)
    return undefined
  } catch (e: any) {
    return String(e?.message || e)
  }
}

function readinessReason(ctx: TodoCtx, state: TodoState, task: Task): string | undefined {
  if (task.status === 'completed') return '任务已完成'
  if (task.status === 'cancelled') return '任务已取消'
  if (task.status === 'blocked') return '任务已阻塞' + (task.blockReason ? '：' + task.blockReason : '')
  if (task.status === 'in_progress')
    return task.agentId ? '任务正在执行（执行者 ' + task.agentId + '）' : '任务已开始执行'
  if (task.status !== 'pending') return '任务状态不可执行'
  const list = state.active
  if (!list) return '当前没有待办清单'
  const anc = ancestorsOf(list.tasks, task.id)
  for (const a of anc) {
    if (a.status === 'cancelled') return '上级任务已取消: ' + a.id
    if (a.status === 'blocked') return '上级任务已阻塞: ' + a.id
    if (a.status === 'completed') return '上级任务已完成: ' + a.id
  }
  const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
  if (unmet.length) return '依赖未完成: ' + unmet.map((d) => d.id + '(' + d.status + ')').join('、')
  const derr = detailError(ctx, task)
  if (derr) return '任务详情不可用: ' + derr
  for (const a of anc) {
    const e = detailError(ctx, a)
    if (e) return '上级任务详情不可用: ' + a.id + ' · ' + e
  }
  return undefined
}

function completeOnTask(
  ctx: TodoCtx,
  state: TodoState,
  task: Task,
  change: TaskChange | undefined,
  versionProvided: number | undefined,
): boolean {
  if (task.status === 'completed') return false
  if (task.status === 'cancelled') throw Error('已取消的任务不能直接完成，请先重新打开: ' + task.id)
  const list = state.active!
  for (const item of [task, ...ancestorsOf(list.tasks, task.id)]) {
    if (item.status === 'blocked' || item.status === 'cancelled')
      throw Error('请先解除阻塞或重新打开任务 ' + item.id)
    const error = detailError(ctx, item)
    if (error) throw Error(item.id + ' 详情无法核对，暂不能验收。' + error)
  }
  const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
  if (unmet.length) throw Error('依赖未完成，不能完成 ' + task.id + '：' + unmet.map((d) => d.id).join('、'))
  const activeKids = descendantsOf(list.tasks, task.id).filter(
    (t) => !['completed', 'cancelled'].includes(t.status),
  )
  if (activeKids.length)
    throw Error('仍有未完成子任务，不能完成 ' + task.id + '：' + activeKids.map((t) => t.id).join('、'))
  const evidenceText = cleanEvidence(change?.evidence)
  if (task.approved || task.reverify) {
    if (!evidenceText) throw Error('完成已批准计划的任务必须提供独立验收证据 evidence: ' + task.id)
    if (task.reverify && versionProvided === undefined)
      throw Error('修订后完成须携当前版本号 version 与新验收证据: ' + task.id)
    if (task.reverify && task.evidence?.text === evidenceText)
      throw Error('旧验收证据不能用于当前修订，请提供本次复验结果')
  }
  const at = now()
  if (evidenceText) task.evidence = { text: evidenceText, version: state.version, at }
  task.status = 'completed'
  task.completedAt = at
  task.updatedAt = at
  task.reverify = false
  task.takeover = false
  delete task.agentId
  delete task.blockReason
  task.revision = (task.revision ?? 0) + 1
  return true
}

function startOnTask(state: TodoState, task: Task): boolean {
  if (task.status === 'in_progress') return false
  const list = state.active!
  if (!['pending', 'blocked'].includes(task.status))
    throw Error('当前状态不能开始: ' + task.id + '（' + taskStatusLabel(task) + '）')
  const anc = ancestorsOf(list.tasks, task.id)
  for (const a of anc) {
    if (a.status === 'cancelled') throw Error('上级任务已取消: ' + a.id)
    if (a.status === 'blocked') throw Error('上级任务已阻塞: ' + a.id)
    if (a.status === 'completed') throw Error('上级任务已完成: ' + a.id)
  }
  const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
  if (unmet.length) throw Error('依赖未完成，不能开始 ' + task.id + '：' + unmet.map((d) => d.id).join('、'))
  delete task.agentId
  delete task.blockReason
  task.status = 'in_progress'
  task.takeover = false
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function blockOnTask(task: Task, reason: unknown): boolean {
  if (['completed', 'cancelled'].includes(task.status))
    throw Error('已完成或已取消的任务不能阻塞: ' + task.id)
  const blockReason =
    reason === undefined || reason === null || String(reason).trim() === ''
      ? undefined
      : cleanLine(reason, 300, '阻塞原因')
  if (task.status === 'blocked') {
    if (blockReason !== undefined) {
      task.blockReason = blockReason
      task.updatedAt = now()
      task.revision = (task.revision ?? 0) + 1
      return true
    }
    return false
  }
  delete task.agentId
  task.status = 'blocked'
  task.takeover = false
  if (blockReason !== undefined) task.blockReason = blockReason
  else delete task.blockReason
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function unblockOnTask(task: Task): boolean {
  if (task.status !== 'blocked') throw Error('任务未阻塞: ' + task.id)
  delete task.blockReason
  delete task.agentId
  task.status = 'pending'
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function cancelOnTask(state: TodoState, task: Task): boolean {
  if (task.approved) throw Error('取消已批准的交付项需要通过 /plan revise 修订')
  if (task.status === 'cancelled') return false
  if (task.status === 'completed') throw Error('已完成的任务不能直接取消，请先重新打开: ' + task.id)
  const list = state.active!
  const activeKids = descendantsOf(list.tasks, task.id).filter(
    (t) => !['completed', 'cancelled'].includes(t.status),
  )
  if (activeKids.length)
    throw Error('请先完成或取消子任务，不能取消 ' + task.id + '：' + activeKids.map((t) => t.id).join('、'))
  delete task.agentId
  delete task.blockReason
  task.status = 'cancelled'
  task.takeover = false
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function reopenOnTask(state: TodoState, task: Task): boolean {
  if (task.status === 'pending') return false
  if (!['completed', 'cancelled'].includes(task.status))
    throw Error('仅已完成或已取消的任务可以重新打开: ' + task.id)
  const list = state.active!
  for (const a of ancestorsOf(list.tasks, task.id)) {
    if (['completed', 'cancelled'].includes(a.status))
      throw Error('上级任务已完成或取消，请先处理上级任务: ' + a.id)
  }
  const blockedBy = list.tasks.filter(
    (t) =>
      t.id !== task.id &&
      ['completed', 'in_progress'].includes(t.status) &&
      effectiveDeps(list.tasks, t).some((d) => d.id === task.id),
  )
  if (blockedBy.length)
    throw Error('仍有依赖它的任务处于执行或完成状态: ' + blockedBy.map((t) => t.id).join('、'))
  delete task.agentId
  delete task.completedAt
  delete task.blockReason
  task.status = 'pending'
  task.takeover = false
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function bindOnTask(ctx: TodoCtx, state: TodoState, task: Task, rawAgentId: unknown): boolean {
  const empty =
    rawAgentId === null ||
    rawAgentId === undefined ||
    (typeof rawAgentId === 'string' && rawAgentId.trim() === '')
  if (!empty) {
    const agentId = cleanAgentId(rawAgentId)
    if (task.agentId === agentId && task.status === 'in_progress') return false
    if (task.agentId && task.agentId !== agentId) throw Error('任务已由其他执行者接手: ' + task.id)
    if (task.status === 'in_progress') throw Error('任务已开始执行，请先解除分派: ' + task.id)
    if (task.status !== 'pending')
      throw Error('任务当前状态不可分派: ' + task.id + '（' + taskStatusLabel(task) + '）')
    const reason = readinessReason(ctx, state, task)
    if (reason) throw Error('任务暂不可分派: ' + reason)
    task.agentId = agentId
    task.status = 'in_progress'
    task.takeover = false
    task.updatedAt = now()
    task.revision = (task.revision ?? 0) + 1
    return true
  }
  if (['completed', 'cancelled'].includes(task.status))
    throw Error('已完成或已取消的任务不能解除分派: ' + task.id)
  if (!task.agentId && task.status !== 'in_progress') return false
  delete task.agentId
  if (task.status === 'in_progress') {
    task.status = 'pending'
    task.takeover = true
  }
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function reportOnTask(task: Task, rawAgentId: unknown, ok: unknown, rawSummary: unknown): boolean {
  if (typeof rawAgentId !== 'string' || typeof rawSummary !== 'string' || typeof ok !== 'boolean')
    return false
  const agentId = rawAgentId.trim()
  if (!agentId || !task.agentId || task.agentId !== agentId || task.status !== 'in_progress') return false
  let summary: string
  try {
    summary = plain(rawSummary, 4000).replace(/\s+/g, ' ').slice(0, 600)
  } catch {
    return false
  }
  if (!summary) return false
  const at = now()
  task.report = { agentId, ok, summary, at }
  delete task.agentId
  task.status = 'pending'
  task.takeover = !ok
  task.updatedAt = at
  task.revision = (task.revision ?? 0) + 1
  return true
}

/* -------------------------------------------------- 对外读取 */

function historySummaries(state: TodoState): HistorySummary[] {
  return state.history
    .slice()
    .reverse()
    .map((list) => {
      const counts = countsOf(list.tasks)
      return {
        listId: list.listId,
        title: list.title,
        source: list.source,
        total: list.tasks.length,
        completed: counts.completed,
        counts,
        ...(list.archivedAt !== undefined ? { archivedAt: list.archivedAt } : {}),
        ...(list.archiveReason ? { archiveReason: list.archiveReason } : {}),
        ...(list.planId ? { planId: list.planId } : {}),
        ...(list.planRevision !== undefined ? { planRevision: list.planRevision } : {}),
      }
    })
}

export function listHistory(pi: ExtensionAPI, ctx: TodoCtx): HistorySummary[] {
  return historySummaries(ensureTodo(pi, ctx))
}

function taskSummary(
  ctx: TodoCtx,
  task: Task,
  includeReport: boolean,
  includeEvidence: boolean,
): TaskSummary {
  const out: TaskSummary = {
    id: task.id,
    title: task.title,
    status: task.status,
    statusLabel: taskStatusLabel(task),
    dependsOn: [...task.dependsOn],
    ...(task.approved ? { approved: true } : {}),
    ...(task.parentId ? { parentId: task.parentId } : {}),
    ...(task.approvalId ? { approvalId: task.approvalId, planRevision: task.planRevision } : {}),
    ...(task.goal ? { goal: task.goal } : {}),
    ...(task.agentId ? { agentId: task.agentId } : {}),
    ...(task.blockReason ? { blockReason: task.blockReason } : {}),
    ...(task.takeover ? { takeover: true } : {}),
    ...(task.reverify ? { reverify: true } : {}),
  }
  if (task.detail) {
    out.detail = {
      revision: task.detail.revision,
      hash: task.detail.hash,
      counts: { ...task.detail.counts },
      file: detailPath(ctx, task.detail),
    }
  }
  if (task.report) {
    out.report = {
      agentId: task.report.agentId,
      ok: task.report.ok,
      at: task.report.at,
      ...(includeReport ? { summary: task.report.summary } : {}),
    }
  }
  if (task.evidence) {
    out.evidence = {
      version: task.evidence.version,
      at: task.evidence.at,
      ...(includeEvidence ? { text: task.evidence.text } : {}),
    }
  }
  return out
}

export function readTodo(pi: ExtensionAPI, ctx: TodoCtx, opts: ReadOptions = {}): ReadSummary {
  const state = ensureTodo(pi, ctx)
  if (opts.section !== undefined && !sections.includes(opts.section)) throw Error('未知详情分类')
  const wantDetail = !!opts.detail || !!opts.section
  const base: ReadSummary = {
    version: state.version,
    stateKey: STATE_KEY,
    listId: null,
    historyCount: state.history.length,
    ...(opts.includeHistory ? { history: historySummaries(state) } : {}),
  }
  const list = state.active
  if (!list) return { ...base, message: '当前没有待办清单' }
  const summarize = (task: Task) => {
    const summary = taskSummary(ctx, task, wantDetail, wantDetail)
    if (task.parentId)
      summary.parents = ancestorsOf(list.tasks, task.id).map((parent) => {
        const { id, detail } = taskSummary(ctx, parent, false, false)
        return { id, detail }
      })
    return summary
  }
  const meta = {
    ...base,
    listId: list.listId,
    title: list.title,
    goal: list.goal,
    source: list.source,
    ...(list.planId ? { planId: list.planId } : {}),
    ...(list.approvalId ? { approvalId: list.approvalId } : {}),
    ...(list.planRevision !== undefined ? { planRevision: list.planRevision } : {}),
    constraintsCount: list.constraints.length,
  }
  const getDetail = (task: Task): { text?: string; error?: string } => {
    if (!task.detail) return {}
    try {
      return { text: readDetail(ctx, task.detail, opts.section) }
    } catch (e: any) {
      return { error: String(e?.message || e) }
    }
  }
  if (opts.id !== undefined) {
    const task = list.tasks.find((t) => t.id === opts.id)
    if (!task) throw Error('任务不存在: ' + String(opts.id))
    const item = summarize(task)
    const out: ReadSummary = { ...meta, item }
    if (wantDetail) {
      if (task.detail) {
        const d = getDetail(task)
        if (d.error !== undefined) {
          out.detailError = d.error
          item.detailError = d.error
        } else {
          out.detailText = d.text ?? ''
          item.detailText = out.detailText
        }
      } else {
        out.detailText = '（该任务暂无详情）'
      }
    }
    return out
  }
  if (wantDetail) throw Error('读取详情需指定任务 id，避免加载无关任务的正文')
  const items = list.tasks.map(summarize)
  const progress = progressStats(list.tasks)
  const out: ReadSummary = {
    ...meta,
    progress: {
      total: progress.total,
      pending: progress.pending,
      in_progress: progress.in_progress,
      blocked: progress.blocked,
      completed: progress.completed,
      cancelled: progress.cancelled,
    },
    counts: countsOf(list.tasks),
    items,
  }
  return out
}

/* -------------------------------------------------- 批量更新 */

function requireActive(state: TodoState): TodoList {
  if (!state.active) throw Error('当前没有活动清单')
  return state.active
}

function ensureActive(state: TodoState): TodoList {
  if (state.active) return state.active
  const at = now()
  const list: TodoList = {
    listId: 'list-' + randomUUID(),
    title: '待办清单',
    goal: '独立任务清单',
    constraints: [],
    tasks: [],
    version: state.version,
    source: 'manual',
    createdAt: at,
    updatedAt: at,
  }
  state.active = list
  return list
}

function requireTask(list: TodoList, id: unknown): Task {
  if (typeof id !== 'string' || !id) throw Error('缺少任务编号 id')
  const task = list.tasks.find((t) => t.id === id)
  if (!task) throw Error('任务不存在: ' + safeId(id))
  return task
}

function safeId(id: string): string {
  return /^[a-z0-9][a-z0-9_:.#|@-]{0,159}$/i.test(id) && !Object.hasOwn(Object.prototype, id)
    ? id
    : '[无效编号]'
}

const PLANNER_OPS = new Set(['update', 'remove', 'archive', 'clear', 'restore'])

export function applyChanges(pi: ExtensionAPI, ctx: TodoCtx, input: UpdateInput): UpdateResult {
  assertUnlocked(pi)
  if (!input || typeof input !== 'object' || !Array.isArray(input.changes))
    throw Error('缺少变更列表 changes')
  if (input.changes.length === 0) throw Error('变更列表不能为空')
  if (input.changes.length > 100) throw Error('单次最多提交 100 项变更')
  const state = ensureTodo(pi, ctx)
  const oldList = state.active && structuredClone(state.active)
  const versionProvided = input.version
  if (versionProvided !== undefined) {
    if (!Number.isInteger(versionProvided)) throw Error('版本号格式无效')
    if (versionProvided !== state.version) {
      throw Error(
        '待办版本已变化（当前 v' + state.version + '，提交 v' + versionProvided + '），请重新读取后再提交',
      )
    }
  }
  if (input.changes.some((c) => c && PLANNER_OPS.has(String(c.op))) && versionProvided === undefined) {
    throw Error('修改已有任务或清单需提供读取时的版本号 version（当前 v' + state.version + '）')
  }
  const applied: ChangeResult[] = []
  let changed = false
  for (const change of input.changes) {
    if (!change || typeof change !== 'object' || typeof change.op !== 'string') throw Error('变更格式无效')
    const op = change.op
    if (op === 'add') {
      const list = ensureActive(state)
      const title = cleanLine(change.title, 200, '任务标题')
      let id: string
      if (change.id !== undefined) {
        if (!validId(change.id)) throw Error('任务编号无效')
        if (list.tasks.some((t) => t.id === change.id)) throw Error('任务编号已存在: ' + change.id)
        id = change.id
      } else {
        id = nextTaskId(list.tasks)
      }
      let parentId: string | undefined
      if (change.parentId !== undefined && change.parentId !== null && change.parentId !== '') {
        if (typeof change.parentId !== 'string' || !validId(change.parentId)) throw Error('上级任务编号无效')
        if (!list.tasks.some((t) => t.id === change.parentId))
          throw Error('上级任务不存在: ' + change.parentId)
        parentId = change.parentId
      }
      if (list.source === 'plan' && !parentId)
        throw Error('新增顶层交付项请先 /plan revise。内部拆分请指定 parentId')
      const parent = list.tasks.find((t) => t.id === parentId)
      if (parent && ['completed', 'cancelled'].includes(parent.status))
        throw Error('请先重新打开上级任务 ' + parent.id)
      const dependsOn = normalizeDeps(list, change.dependsOn)
      const goal = optionalGoal(change.goal)
      const at = now()
      const task: Task = {
        id,
        title,
        ...(goal !== undefined ? { goal } : {}),
        dependsOn,
        ...(parentId ? { parentId } : {}),
        status: 'pending',
        approved: false,
        origin: 'manual',
        revision: 1,
        createdAt: at,
        updatedAt: at,
      }
      if (change.detail !== undefined) task.detail = makeDetail(ctx, change.detail, {}, undefined)
      if (list.source === 'plan')
        Object.assign(task, {
          approvalId: list.approvalId,
          planId: list.planId,
          planRevision: list.planRevision,
        })
      list.tasks.push(task)
      validateGraph(list.tasks)
      applied.push({ op: 'add', id, status: task.status, result: 'added' })
      changed = true
      continue
    }
    if (op === 'archive' || op === 'clear') {
      if (!state.active) throw Error('当前没有活动清单')
      const listId = state.active.listId
      archiveIntoHistory(state, state.active, op, now())
      applied.push({ op, listId, result: op === 'archive' ? 'archived' : 'cleared' })
      changed = true
      continue
    }
    if (op === 'restore') {
      if (typeof change.listId !== 'string' || !change.listId) throw Error('缺少要恢复的清单编号 listId')
      const idx = state.history.findIndex((l) => l.listId === change.listId)
      if (idx < 0) throw Error('历史清单不存在: ' + safeId(change.listId))
      if (state.active?.listId === change.listId) {
        applied.push({ op, listId: change.listId, result: 'unchanged' })
        continue
      }
      const target = state.history[idx]
      state.history.splice(idx, 1)
      if (state.active) archiveIntoHistory(state, state.active, 'switch', now())
      delete target.archivedAt
      delete target.archiveReason
      target.updatedAt = now()
      state.active = target
      applied.push({ op, listId: target.listId, result: 'restored' })
      changed = true
      continue
    }
    const list = requireActive(state)
    if (op === 'update') {
      const task = requireTask(list, change.id)
      if (task.approved) {
        let differs = false
        if (change.title !== undefined) differs ||= cleanLine(change.title, 200, '任务标题') !== task.title
        if (change.goal !== undefined) differs ||= (optionalGoal(change.goal) ?? '') !== (task.goal ?? '')
        if (change.parentId !== undefined) {
          const p = change.parentId === null || change.parentId === '' ? undefined : change.parentId
          differs ||= (p ?? '') !== (task.parentId ?? '')
        }
        if (change.dependsOn !== undefined) {
          const deps = normalizeDeps(list, change.dependsOn)
          differs ||= JSON.stringify([...deps].sort()) !== JSON.stringify([...new Set(task.dependsOn)].sort())
        }
        if (change.detail !== undefined || change.detailPatch !== undefined) differs = true
        if (differs)
          throw Error('已批准计划的任务只能跟踪状态，目标、依赖和约束须通过计划修订调整: ' + task.id)
        applied.push({ op: 'update', id: task.id, status: task.status, result: 'unchanged' })
        continue
      }
      if (['completed', 'cancelled'].includes(task.status))
        throw Error('已完成或已取消的任务不能修改，请先重新打开: ' + task.id)
      let touched = false
      if (change.title !== undefined) {
        const t = cleanLine(change.title, 200, '任务标题')
        if (t !== task.title) {
          task.title = t
          touched = true
        }
      }
      if (change.goal !== undefined) {
        const g = optionalGoal(change.goal)
        if ((g ?? '') !== (task.goal ?? '')) {
          if (g === undefined) delete task.goal
          else task.goal = g
          touched = true
        }
      }
      if (change.parentId !== undefined) {
        let p: string | undefined
        if (change.parentId !== null && change.parentId !== '') {
          if (typeof change.parentId !== 'string' || !validId(change.parentId))
            throw Error('上级任务编号无效')
          if (!list.tasks.some((t) => t.id === change.parentId))
            throw Error('上级任务不存在: ' + change.parentId)
          p = change.parentId
        }
        if ((p ?? '') !== (task.parentId ?? '')) {
          if (list.source === 'plan') {
            const oldRoot = ancestorsOf(list.tasks, task.id).find((a) => a.approved)
            const parent = list.tasks.find((t) => t.id === p)
            if (
              !parent ||
              !oldRoot ||
              ![parent, ...ancestorsOf(list.tasks, parent.id)].some((a) => a.id === oldRoot.id)
            )
              throw Error('子任务不能移出已批准父任务的范围')
          }
          if (list.tasks.some((t) => t.id === p && ['completed', 'cancelled'].includes(t.status)))
            throw Error('目标父任务已结束')
          if (p === undefined) delete task.parentId
          else task.parentId = p
          touched = true
        }
      }
      if (change.dependsOn !== undefined) {
        const deps = normalizeDeps(list, change.dependsOn)
        if (JSON.stringify([...deps].sort()) !== JSON.stringify([...new Set(task.dependsOn)].sort())) {
          task.dependsOn = deps
          touched = true
        } else {
          task.dependsOn = deps
        }
      }
      if (change.detail !== undefined && change.detailPatch !== undefined)
        throw Error('详情替换与增量修改不能同时提交')
      if (change.detailPatch !== undefined) {
        if (!task.detail) throw Error('任务尚无详情，请先使用 detail 创建: ' + task.id)
        const next = patchDetail(ctx, task.detail, change.detailPatch, {})
        if (next.hash !== task.detail.hash) {
          task.detail = next
          touched = true
        }
      } else if (change.detail !== undefined) {
        const next = makeDetail(ctx, change.detail, {}, task.detail)
        if (!task.detail || next.hash !== task.detail.hash) {
          task.detail = next
          touched = true
        }
      }
      if (touched) {
        validateGraph(list.tasks)
        if (task.status === 'in_progress') {
          const anc = ancestorsOf(list.tasks, task.id)
          const badAnc = anc.find((a) => ['blocked', 'cancelled', 'completed'].includes(a.status))
          if (badAnc) throw Error('正在执行的任务不能变更为受上级限制: ' + badAnc.id)
          const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
          if (unmet.length)
            throw Error('正在执行的任务不能依赖未完成项: ' + unmet.map((d) => d.id).join('、'))
        }
        task.updatedAt = now()
        task.revision = (task.revision ?? 0) + 1
      }
      applied.push({
        op: 'update',
        id: task.id,
        status: task.status,
        result: touched ? 'updated' : 'unchanged',
      })
      changed ||= touched
      continue
    }
    if (op === 'remove') {
      const task = requireTask(list, change.id)
      if (task.approved) throw Error('已批准计划的任务不能直接删除，请通过计划修订移除: ' + task.id)
      if (task.status === 'in_progress' || task.agentId)
        throw Error('请先取消或解除分派后再移除任务: ' + task.id)
      if (list.tasks.some((t) => t.parentId === task.id)) throw Error('请先移除子任务，不能移除: ' + task.id)
      const dependents = list.tasks.filter((t) => t.dependsOn.includes(task.id))
      if (dependents.length)
        throw Error('仍有任务依赖它，不能移除: ' + dependents.map((t) => t.id).join('、'))
      list.tasks = list.tasks.filter((t) => t.id !== task.id)
      applied.push({ op: 'remove', id: task.id, result: 'removed' })
      changed = true
      continue
    }
    const task = requireTask(list, change.id)
    if (op === 'complete') {
      const did = completeOnTask(ctx, state, task, change, versionProvided)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'start') {
      const did = startOnTask(state, task)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'block') {
      const did = blockOnTask(task, change.reason)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'unblock') {
      const did = unblockOnTask(task)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'cancel') {
      const did = cancelOnTask(state, task)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'reopen') {
      const did = reopenOnTask(state, task)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'assign' || op === 'unassign') {
      const did = bindOnTask(ctx, state, task, op === 'unassign' ? '' : change.agentId)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    if (op === 'status') {
      const target = String(change.status ?? '')
      let did = false
      if (target === 'completed') did = completeOnTask(ctx, state, task, change, versionProvided)
      else if (target === 'in_progress') did = startOnTask(state, task)
      else if (target === 'blocked') did = blockOnTask(task, change.reason)
      else if (target === 'cancelled') did = cancelOnTask(state, task)
      else if (target === 'pending') {
        if (task.status === 'blocked') did = unblockOnTask(task)
        else if (task.status === 'in_progress') did = bindOnTask(ctx, state, task, '')
        else if (['completed', 'cancelled'].includes(task.status)) did = reopenOnTask(state, task)
      } else throw Error('未知任务状态: ' + target)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    throw Error('不支持的待办操作: ' + String(op))
  }
  if (changed) {
    const updates: Task[] = []
    if (oldList) {
      const after = state.active?.listId === oldList.listId ? state.active : undefined
      const impacted = new Set<string>()
      const before = new Map(oldList.tasks.map((t) => [t.id, t]))
      if (after) {
        for (const task of after.tasks) {
          const old = before.get(task.id)
          if (old && (!sameApprovedFields(old, task) || old.parentId !== task.parentId)) impacted.add(task.id)
        }
        extendImpact(after.tasks, impacted)
        for (const task of after.tasks) {
          if (!impacted.has(task.id)) continue
          if (before.get(task.id)?.status === 'in_progress' && task.status === 'completed')
            throw Error('修订执行中的任务后请单独复验')
          markReverify(task, now())
          if (task.agentId) updates.push(task)
        }
      }
      for (const old of oldList.tasks) {
        if (!old.agentId) continue
        const next = after?.tasks.find((t) => t.id === old.id)
        if (next?.agentId !== old.agentId) updates.push({ ...old, status: 'cancelled' })
      }
    }
    commit(pi, ctx, state)
    for (const task of updates) pi.events.emit('pw:todo:changed', { ctx, task, listId: oldList?.listId })
  }
  refreshPanel(ctx, state)
  const counts = countsOf(state.active?.tasks ?? [])
  return {
    ok: true,
    version: state.version,
    ...(state.active ? { listId: state.active.listId } : {}),
    applied,
    counts,
    total: state.active?.tasks.length ?? 0,
  }
}

/* -------------------------------------------------- 委派桥接 */

export function getDelegation(pi: ExtensionAPI, ctx: TodoCtx, id: string): DelegationView | undefined {
  if (typeof id !== 'string' || !id) return undefined
  const state = ensureTodo(pi, ctx)
  const list = state.active
  if (!list) return undefined
  const task = list.tasks.find((t) => t.id === id)
  if (!task) return undefined
  const parents = ancestorsOf(list.tasks, id).map((t) => structuredClone(t))
  const blockedReason = readinessReason(ctx, state, task)
  return {
    task: structuredClone(task),
    listId: list.listId,
    goal: list.goal,
    constraints: [...list.constraints],
    parents,
    waiting: effectiveDeps(list.tasks, task).some((t) => t.status !== 'completed'),
    ...(blockedReason ? { blockedReason } : {}),
  }
}

export function bindTask(
  pi: ExtensionAPI,
  ctx: TodoCtx,
  id: string,
  rawAgentId: string | null | undefined,
): Task {
  assertUnlocked(pi)
  const state = ensureTodo(pi, ctx)
  const list = requireActive(state)
  const task = requireTask(list, id)
  const did = bindOnTask(ctx, state, task, rawAgentId)
  if (did) {
    commit(pi, ctx, state)
    refreshPanel(ctx, state)
  }
  return structuredClone(task)
}

/** 只记录当前执行者的简短结果供验收，绝不自动完成任务。 */
export function reportTask(
  pi: ExtensionAPI,
  ctx: TodoCtx,
  id: string,
  rawAgentId: unknown,
  ok: unknown,
  summary: unknown,
): boolean {
  const state = ensureTodo(pi, ctx)
  const task = state.active?.tasks.find((t) => t.id === id)
  if (!task) return false
  if (!reportOnTask(task, rawAgentId, ok, summary)) return false
  commit(pi, ctx, state)
  refreshPanel(ctx, state)
  return true
}

/* -------------------------------------------------- 计划导入与修订 */

function validateDetailIndex(raw: any, taskId: string): DetailIndex {
  if (!raw || typeof raw !== 'object') throw Error('任务详情索引无效: ' + taskId)
  if (!Number.isInteger(raw.revision) || raw.revision < 1) throw Error('任务详情版本无效: ' + taskId)
  if (typeof raw.hash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.hash))
    throw Error('任务详情摘要无效: ' + taskId)
  if (!Array.isArray(raw.refs) || raw.refs.some((r: any) => typeof r !== 'string'))
    throw Error('任务详情引用无效: ' + taskId)
  const counts: Record<Section, number> = { constraints: 0, suggestions: 0, acceptance: 0 }
  for (const k of sections) {
    const n = raw.counts?.[k]
    if (!Number.isInteger(n) || n < 0) throw Error('任务详情计数无效: ' + taskId)
    counts[k] = n
  }
  return { revision: raw.revision, hash: raw.hash, counts, refs: [...raw.refs] }
}

interface NormalizedApproved {
  planId: string
  approvalId: string
  revision: number
  title: string
  goal: string
  constraints: string[]
  specs: TaskSpec[]
}

function normalizeApproved(approved: Approved): NormalizedApproved {
  if (!approved || typeof approved !== 'object') throw Error('批准计划格式无效')
  if (typeof approved.planId !== 'string' || !approved.planId.trim() || approved.planId.length > 160)
    throw Error('计划编号无效')
  if (
    typeof approved.approvalId !== 'string' ||
    !approved.approvalId.trim() ||
    approved.approvalId.length > 160
  )
    throw Error('审批编号无效')
  if (!Number.isInteger(approved.revision) || approved.revision < 1) throw Error('计划修订号无效')
  const title = cleanLine(approved.title, 240, '计划标题')
  const goal = cleanLine(approved.goal, 1600, '计划目标')
  if (!Array.isArray(approved.constraints) || approved.constraints.length > 200)
    throw Error('全局约束格式无效')
  const constraints = approved.constraints.map((v) => cleanLine(v, 1600, '全局约束'))
  if (!Array.isArray(approved.tasks) || approved.tasks.length === 0 || approved.tasks.length > 300)
    throw Error('计划任务列表为空或超过 300 项')
  const specs: TaskSpec[] = []
  for (const raw of approved.tasks) {
    if (!raw || typeof raw !== 'object' || !validId(raw.id)) throw Error('计划任务编号无效')
    const spec: TaskSpec = { id: raw.id, title: cleanLine(raw.title, 240, '任务标题'), dependsOn: [] }
    const goal = optionalGoal(raw.goal)
    if (goal !== undefined) spec.goal = goal
    if (!Array.isArray(raw.dependsOn)) throw Error('任务依赖格式无效: ' + raw.id)
    const deps: string[] = []
    const seen = new Set<string>()
    for (const d of raw.dependsOn) {
      if (typeof d !== 'string' || !validId(d)) throw Error('依赖编号无效: ' + String(d))
      if (!seen.has(d)) {
        seen.add(d)
        deps.push(d)
      }
    }
    spec.dependsOn = deps
    if (raw.parentId !== undefined && raw.parentId !== null && raw.parentId !== '') {
      if (typeof raw.parentId !== 'string' || !validId(raw.parentId))
        throw Error('上级任务编号无效: ' + raw.id)
      spec.parentId = raw.parentId
    }
    if (raw.detail !== undefined) spec.detail = validateDetailIndex(raw.detail, raw.id)
    specs.push(spec)
  }
  validateGraph(specs.map((s) => ({ ...s, status: 'pending' as TaskStatus })))
  return {
    planId: approved.planId,
    approvalId: approved.approvalId,
    revision: approved.revision,
    title,
    goal,
    constraints,
    specs,
  }
}

function sameApprovedFields(oldTask: Task, spec: TaskSpec): boolean {
  if (oldTask.title !== spec.title) return false
  if ((oldTask.goal ?? '') !== (spec.goal ?? '')) return false
  if ((oldTask.parentId ?? '') !== (spec.parentId ?? '')) return false
  if ((oldTask.detail?.hash ?? '') !== (spec.detail?.hash ?? '')) return false
  const a = [...new Set(oldTask.dependsOn)].sort()
  const b = [...new Set(spec.dependsOn)].sort()
  if (a.length !== b.length || a.some((v, i) => v !== b[i])) return false
  return true
}

function newPlanTask(
  spec: TaskSpec,
  planId: string,
  approvalId: string,
  planRevision: number,
  at: number,
): Task {
  return {
    ...structuredClone(spec),
    status: 'pending',
    approved: true,
    origin: 'plan',
    planId,
    approvalId,
    planRevision,
    revision: 1,
    createdAt: at,
    updatedAt: at,
  }
}

function applySpecToTask(oldTask: Task, spec: TaskSpec): Task {
  const task = structuredClone(oldTask)
  task.title = spec.title
  if (spec.goal !== undefined) task.goal = spec.goal
  else delete task.goal
  task.dependsOn = [...spec.dependsOn]
  if (spec.parentId !== undefined) task.parentId = spec.parentId
  else delete task.parentId
  if (spec.detail !== undefined) task.detail = structuredClone(spec.detail)
  else delete task.detail
  task.approved = true
  task.origin = 'plan'
  return task
}

// A prerequisite change also affects its dependents and children, at every depth.
function extendImpact(tasks: readonly Task[], ids: Set<string>) {
  const queue = [...ids]
  for (const id of queue)
    for (const task of tasks) {
      if (ids.has(task.id) || !(task.parentId === id || task.dependsOn.includes(id))) continue
      ids.add(task.id)
      queue.push(task.id)
    }
}

function markReverify(task: Task, at: number): void {
  task.scopeRevision = (task.scopeRevision ?? 1) + 1
  task.revision = (task.revision ?? 0) + 1
  task.updatedAt = at
  if (task.status === 'completed') {
    // 保留旧 evidence 作为历史记录，但旧证据不足以直接完成；重新完成须携带新证据与当前版本号。
    task.status = 'pending'
    task.reverify = true
    delete task.completedAt
    delete task.agentId
    delete task.blockReason
    task.takeover = false
  } else if (task.status === 'in_progress') {
    // 运行中的任务保持执行与绑定，通知委派层；验收前仍需按新版补充证据。
    task.reverify = true
  } else {
    if (task.evidence || task.report || task.takeover) task.reverify = true
  }
}

export function importApproved(pi: ExtensionAPI, ctx: TodoCtx, approved: Approved): { listId: string } {
  const norm = normalizeApproved(approved)
  const state = ensureTodo(pi, ctx)
  const at = now()
  const priorImport = state.imports[norm.approvalId]
  if (priorImport) {
    if (priorImport.planId !== norm.planId) throw Error('审批编号已用于其他计划，拒绝重复导入')
    return { listId: priorImport.listId }
  }
  const planRec = state.plans[norm.planId]
  let target: TodoList | undefined
  let targetHistoryIndex = -1
  let lastRevision = 0
  if (planRec) {
    lastRevision = planRec.revision
    if (state.active?.listId === planRec.listId) target = state.active
    else {
      targetHistoryIndex = state.history.findIndex((l) => l.listId === planRec.listId)
      if (targetHistoryIndex >= 0) target = state.history[targetHistoryIndex]
    }
  } else {
    if (state.active?.source === 'plan' && state.active.planId === norm.planId) {
      target = state.active
      lastRevision = state.active.planRevision ?? 0
    } else {
      const idx = state.history.findIndex((l) => l.source === 'plan' && l.planId === norm.planId)
      if (idx >= 0) {
        target = state.history[idx]
        targetHistoryIndex = idx
        lastRevision = target.planRevision ?? 0
      }
    }
  }
  if (target && norm.revision <= lastRevision) {
    throw Error(
      '计划修订版本过旧（当前修订 ' + lastRevision + '，提交 ' + norm.revision + '），请基于最新版本修订',
    )
  }
  const notifications: Task[] = []
  let list: TodoList
  if (!target) {
    if (state.active) archiveIntoHistory(state, state.active, 'switch', at)
    list = {
      listId: 'list-' + randomUUID(),
      title: norm.title,
      goal: norm.goal,
      constraints: [...norm.constraints],
      tasks: norm.specs.map((s) => newPlanTask(s, norm.planId, norm.approvalId, norm.revision, at)),
      version: state.version,
      source: 'plan',
      planId: norm.planId,
      approvalId: norm.approvalId,
      planRevision: norm.revision,
      createdAt: at,
      updatedAt: at,
    }
    state.active = list
  } else {
    list = target
    const oldTasks = list.tasks
    const oldById = new Map(oldTasks.map((t) => [t.id, t]))
    const newById = new Map(norm.specs.map((s) => [s.id, s]))
    for (const spec of norm.specs) {
      const old = oldById.get(spec.id)
      if (old && !old.approved) throw Error('计划任务编号与手动任务冲突: ' + spec.id)
    }
    // 计划中删除的任务（含其手动子任务）级联移除；运行中的先通知取消。
    const removed = new Set<string>()
    for (const t of oldTasks) if (t.approved && !newById.has(t.id)) removed.add(t.id)
    let grew = true
    while (grew) {
      grew = false
      for (const t of oldTasks) {
        if (!removed.has(t.id) && t.parentId && removed.has(t.parentId)) {
          removed.add(t.id)
          grew = true
        }
      }
    }
    for (const t of oldTasks) {
      if (removed.has(t.id) && t.status === 'in_progress' && t.agentId)
        notifications.push({ ...structuredClone(t), status: 'cancelled' })
    }
    const changedIds = new Set<string>()
    const globalChange =
      list.goal !== norm.goal || JSON.stringify(list.constraints) !== JSON.stringify(norm.constraints)
    for (const spec of norm.specs) {
      const old = oldById.get(spec.id)
      if (old && old.approved && (globalChange || !sameApprovedFields(old, spec))) changedIds.add(spec.id)
    }
    extendImpact(
      oldTasks.filter((t) => !removed.has(t.id)),
      changedIds,
    )
    const notifyIds = new Set<string>()
    const newTasks: Task[] = []
    for (const spec of norm.specs) {
      const old = oldById.get(spec.id)
      if (!old) {
        newTasks.push(newPlanTask(spec, norm.planId, norm.approvalId, norm.revision, at))
        continue
      }
      const task = applySpecToTask(old, spec)
      task.planId = norm.planId
      task.approvalId = norm.approvalId
      task.planRevision = norm.revision
      const affected = changedIds.has(spec.id)
      if (affected) {
        if (task.status === 'in_progress') {
          markReverify(task, at)
          notifyIds.add(task.id)
        } else {
          markReverify(task, at)
        }
      }
      newTasks.push(task)
    }
    for (const old of oldTasks) {
      if (old.approved || removed.has(old.id)) continue
      const task = structuredClone(old)
      task.approvalId = norm.approvalId
      task.planRevision = norm.revision
      if (changedIds.has(task.id)) {
        if (task.status === 'in_progress') {
          markReverify(task, at)
          notifyIds.add(task.id)
        } else {
          markReverify(task, at)
        }
      }
      newTasks.push(task)
    }
    validateGraph(newTasks)
    // 保持完成不变量：新子任务或依赖变化使已完成任务不再满足条件时，退回待复验。
    let fix = true
    let guard = 0
    while (fix && guard++ <= newTasks.length) {
      fix = false
      for (const t of newTasks) {
        if (
          t.status === 'cancelled' &&
          newTasks.some(
            (c) => c.id !== t.id && c.parentId === t.id && !['completed', 'cancelled'].includes(c.status),
          )
        ) {
          t.status = 'pending'
          t.reverify = false
          t.revision = (t.revision ?? 0) + 1
          t.updatedAt = at
          fix = true
        }
        if (t.status !== 'completed') continue
        const unmet = effectiveDeps(newTasks, t).filter((d) => d.status !== 'completed')
        const activeKids = descendantsOf(newTasks, t.id).filter(
          (c) => !['completed', 'cancelled'].includes(c.status),
        )
        if (unmet.length || activeKids.length) {
          t.status = 'pending'
          t.reverify = true
          delete t.completedAt
          delete t.agentId
          delete t.blockReason
          t.takeover = false
          t.revision = (t.revision ?? 0) + 1
          t.updatedAt = at
          fix = true
        }
      }
    }
    for (const id of notifyIds) {
      const t = newTasks.find((x) => x.id === id)
      if (t && t.status === 'in_progress') notifications.push(structuredClone(t))
    }
    list.tasks = newTasks
    list.title = norm.title
    list.goal = norm.goal
    list.constraints = [...norm.constraints]
    list.source = 'plan'
    list.planId = norm.planId
    list.approvalId = norm.approvalId
    list.planRevision = norm.revision
    list.updatedAt = at
    if (state.active?.listId !== list.listId) {
      state.history.splice(targetHistoryIndex, 1)
      if (state.active) archiveIntoHistory(state, state.active, 'switch', at)
      delete list.archivedAt
      delete list.archiveReason
      state.active = list
    }
  }
  state.imports[norm.approvalId] = {
    planId: norm.planId,
    approvalId: norm.approvalId,
    revision: norm.revision,
    listId: list.listId,
    importedAt: at,
  }
  state.plans[norm.planId] = { listId: list.listId, revision: norm.revision, approvalId: norm.approvalId }
  commit(pi, ctx, state)
  refreshPanel(ctx, state)
  for (const task of notifications) {
    try {
      pi.events.emit('pw:todo:changed', { ctx, listId: list.listId, task: structuredClone(task) })
    } catch {
      // 通知监听者异常不影响已保存的待办状态。
    }
  }
  return { listId: list.listId }
}
