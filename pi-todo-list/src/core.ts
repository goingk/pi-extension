import { changesFor, ReviewRequired, reviewSources, type ReviewCheck } from './reviews.ts'
import { describeWork, listSnapshot, refEditor, rememberSources, taskRef } from './links.ts'
import { publishGroups, readWork, resolveWork } from './work-refs.ts'
import { randomUUID } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  detailPath,
  loadState,
  makeDetail,
  patchDetail,
  plain,
  readModelDetail,
  readDocument,
  sections,
  validId,
  withStagedDetails,
  withoutSnapshotNotice,
} from './common/storage.ts'
import { updatePanel } from './common/panel.ts'
import { countsOf, panelLines, progressStats, taskStatusLabel } from './render.ts'
import {
  type ChangeResult,
  type DetailInput,
  type Patch,
  type HistorySummary,
  type ReadOptions,
  type ReadSummary,
  type Task,
  type TaskChange,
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

function commit(pi: ExtensionAPI, ctx: TodoCtx, state: TodoState, previousId?: string): void {
  state.version += 1
  const at = now()
  state.updatedAt = at
  if (state.active) {
    state.active.version = state.version
    state.active.updatedAt = at
  }
  const groups = state.active ? [listSnapshot(state.active)] : []
  if (previousId && previousId !== state.active?.listId)
    groups.push({ group: 'todo:' + previousId, items: [] })
  publishGroups(pi, ctx, groups, { key: STATE_KEY, value: state })
}

/** 读取当前分支待办状态；若分支来自复制分叉（owner 不同）则自动交接并落盘。 */
export function ensureTodo(pi: ExtensionAPI, ctx: TodoCtx): TodoState {
  const state = readState(ctx)
  const sid = ctx.sessionManager.getSessionId()
  if (state.ownerSessionId !== sid) {
    const original = state.active?.listId
    adoptForSession(state, sid)
    commit(pi, ctx, state, original)
  }
  return state
}

export function refreshPanel(ctx: TodoCtx, state: TodoState): void {
  try {
    updatePanel(ctx as ExtensionContext, 'todo', panelLines(state))
  } catch {
    // 面板刷新失败不能影响待办数据写入。
  }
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
  if (!Array.isArray(tasks)) throw Error('Invalid task list')
  if (tasks.length > 300) throw Error('Task limit 300')
  const byId = new Map<string, Task>()
  for (const t of tasks) {
    if (!t || typeof t !== 'object' || !validId(t.id)) throw Error('Invalid task id')
    if (byId.has(t.id)) throw Error('Duplicate task: ' + t.id)
    if (typeof t.title !== 'string' || !t.title.trim()) throw Error('Missing title: ' + t.id)
    if (!Array.isArray(t.dependsOn)) throw Error('Invalid dependencies: ' + t.id)
    byId.set(t.id, t)
  }
  const anc = new Map<string, string[]>()
  for (const t of tasks) {
    const chain: string[] = []
    const seen = new Set<string>([t.id])
    let p: string | undefined = t.parentId
    while (p !== undefined && p !== null && p !== '') {
      if (!validId(p)) throw Error('Invalid parent id: ' + String(p))
      if (!byId.has(p)) throw Error('Unknown parent: ' + p)
      if (seen.has(p)) throw Error('Parent cycle: ' + t.id)
      seen.add(p)
      chain.push(p)
      p = byId.get(p)!.parentId
    }
    anc.set(t.id, chain)
  }
  for (const t of tasks) {
    const ownAnc = new Set(anc.get(t.id)!)
    for (const d of new Set(t.dependsOn)) {
      if (!validId(d) || !byId.has(d)) throw Error('Unknown dependency: ' + String(d))
      if (d === t.id) throw Error('Self dependency: ' + t.id)
      if (ownAnc.has(d)) throw Error('Cannot depend on ancestor: ' + t.id + ' → ' + d)
      if (anc.get(d)!.includes(t.id)) throw Error('Cannot depend on descendant: ' + t.id + ' → ' + d)
    }
  }
  const eff = new Map<string, string[]>()
  for (const t of tasks) {
    const deps = new Set<string>(t.dependsOn)
    for (const a of anc.get(t.id)!) {
      for (const d of byId.get(a)!.dependsOn) deps.add(d)
    }
    if (deps.has(t.id)) throw Error('Inherited dependency cycle: ' + t.id)
    // A parent cannot be accepted until all its children finish.
    for (const child of tasks) if (child.parentId === t.id) deps.add(child.id)
    eff.set(t.id, [...deps])
  }
  const color = new Map<string, number>()
  const visit = (id: string): void => {
    const c = color.get(id) ?? 0
    if (c === 1) throw Error('Dependency cycle')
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
  if (typeof value !== 'string') throw Error('Invalid ' + label)
  // Keep intentional spacing in copied text while keeping display fields on one line.
  return plain(value, max).replace(/[\t\n\r\u2028\u2029]+/g, ' ')
}

function optionalGoal(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw Error('Invalid goal')
  if (!value.trim()) return undefined
  return cleanLine(value, 1600, 'goal')
}

function cleanEvidence(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw Error('Invalid evidence')
  if (!value.trim()) return undefined
  return plain(value, 2000)
}

function normalizeDeps(list: TodoList, raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw Error('Invalid dependencies')
  if (raw.length > 300) throw Error('Dependency limit 300')
  const ids = new Set<string>()
  for (const d of raw) {
    if (typeof d !== 'string' || !validId(d)) throw Error('Invalid dependency id: ' + String(d))
    if (!list.tasks.some((t) => t.id === d)) throw Error('Unknown dependency: ' + d)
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

function detailError(ctx: TodoCtx, task: Task, allowStaged: boolean): string | undefined {
  if (!task.detail) return undefined
  try {
    readDocument(ctx, task.detail, allowStaged)
    return undefined
  } catch (e: any) {
    return String(e?.message || e)
  }
}

function recordEvidence(
  ctx: TodoCtx,
  state: TodoState,
  task: Task,
  text: string,
  change: TaskChange,
  checks: ReviewCheck[],
) {
  const previous = task.baseline
  const entry = {
    text,
    version: state.version,
    taskVersion: task.scopeRevision ?? task.revision ?? 1,
    at: now(),
    ...reviewSources(ctx, task, change, checks),
  }
  rememberSources(task, previous)
  if (task.evidence) (task.evidence.supplements ??= []).push(entry)
  else task.evidence = entry
}

function completeOnTask(
  ctx: TodoCtx,
  state: TodoState,
  task: Task,
  change: TaskChange,
  checks: ReviewCheck[],
  versionProvided: number | undefined,
  detailIds: ReadonlyMap<string, Set<string>>,
): boolean {
  if (task.status === 'completed') {
    const text = cleanEvidence(change.evidence)
    if (!text) return false
    recordEvidence(ctx, state, task, text, change, checks)
    task.updatedAt = now()
    return true
  }
  if (task.status === 'cancelled') throw Error('Reopen before completing: ' + task.id)
  const list = state.active!
  for (const item of [task, ...ancestorsOf(list.tasks, task.id)]) {
    if (item.status === 'blocked' || item.status === 'cancelled')
      throw Error('Unblock or reopen: ' + item.id)
    const error = detailError(ctx, item, detailIds.has(taskRef(list, item)))
    if (error) throw Error('Invalid detail: ' + item.id)
  }
  const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
  if (unmet.length) throw Error('Incomplete dependencies for: ' + task.id + ' - ' + unmet.map((d) => d.id).join(', '))
  const activeKids = descendantsOf(list.tasks, task.id).filter(
    (t) => !['completed', 'cancelled'].includes(t.status),
  )
  if (activeKids.length)
    throw Error('Open subtasks for: ' + task.id + ' - ' + activeKids.map((t) => t.id).join(', '))
  const evidenceText = cleanEvidence(change.evidence)
  if (task.refs?.length || task.reverify) {
    if (!evidenceText) {
      const changes = changesFor(ctx, task)
      if (changes.length) throw new ReviewRequired(changes)
      throw Error('Missing evidence: ' + task.id)
    }
    if (task.reverify && versionProvided === undefined)
      throw Error('Reverification needs version and new evidence: ' + task.id)
    if (
      task.reverify &&
      [task.evidence, ...(task.evidence?.supplements ?? [])].some(
        (e) => e?.text.replace(/\s+/g, ' ') === evidenceText.replace(/\s+/g, ' '),
      )
    )
      throw Error('Reverification needs fresh evidence')
  }
  const at = now()
  if (evidenceText) recordEvidence(ctx, state, task, evidenceText, change, checks)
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
    throw Error('Cannot start: ' + task.id)
  const anc = ancestorsOf(list.tasks, task.id)
  for (const a of anc) {
    if (a.status === 'cancelled') throw Error('Cancelled parent: ' + a.id)
    if (a.status === 'blocked') throw Error('Blocked parent: ' + a.id)
    if (a.status === 'completed') throw Error('Completed parent: ' + a.id)
  }
  const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
  if (unmet.length) throw Error('Incomplete dependencies for: ' + task.id + ' - ' + unmet.map((d) => d.id).join(', '))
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
    throw Error('Cannot block closed task: ' + task.id)
  const blockReason =
    reason === undefined || reason === null || String(reason).trim() === ''
      ? undefined
      : cleanLine(reason, 300, 'reason')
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
  if (task.status !== 'blocked') throw Error('Task not blocked: ' + task.id)
  delete task.blockReason
  delete task.agentId
  task.status = 'pending'
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

function cancelOnTask(state: TodoState, task: Task): boolean {
  if (task.status === 'cancelled') return false
  if (task.status === 'completed') throw Error('Reopen before cancelling: ' + task.id)
  const list = state.active!
  const activeKids = descendantsOf(list.tasks, task.id).filter(
    (t) => !['completed', 'cancelled'].includes(t.status),
  )
  if (activeKids.length)
    throw Error('Close subtasks before cancelling: ' + task.id + ' - ' + activeKids.map((t) => t.id).join(', '))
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
    throw Error('Only closed tasks can reopen: ' + task.id)
  const list = state.active!
  for (const a of ancestorsOf(list.tasks, task.id)) {
    if (['completed', 'cancelled'].includes(a.status))
      throw Error('Reopen parent first: ' + a.id)
  }
  const blockedBy = list.tasks.filter(
    (t) =>
      t.id !== task.id &&
      ['completed', 'in_progress'].includes(t.status) &&
      effectiveDeps(list.tasks, t).some((d) => d.id === task.id),
  )
  if (blockedBy.length)
    throw Error('Active or completed dependents: ' + blockedBy.map((t) => t.id).join(', '))
  delete task.agentId
  delete task.completedAt
  delete task.blockReason
  task.status = 'pending'
  task.takeover = false
  task.updatedAt = now()
  task.revision = (task.revision ?? 0) + 1
  return true
}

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
      taskVersion: task.evidence.taskVersion,
      versions: task.evidence.versions,
      ...(includeEvidence ? { reviews: task.evidence.reviews, supplements: task.evidence.supplements } : {}),
      at: task.evidence.at,
      ...(includeEvidence ? { text: task.evidence.text } : {}),
    }
  }
  return out
}

export function readTodo(pi: ExtensionAPI, ctx: TodoCtx, opts: ReadOptions = {}): ReadSummary {
  const state = ensureTodo(pi, ctx)
  if (opts.section !== undefined && !sections.includes(opts.section)) throw Error('Unknown section')
  if (opts.ref !== undefined && !opts.id) throw Error('ref requires id')
  const wantDetail = opts.ref === undefined && (!!opts.detail || !!opts.section)
  const base: ReadSummary = {
    version: state.version,
    stateKey: STATE_KEY,
    listId: null,
    historyCount: state.history.length,
    ...(opts.includeHistory ? { history: historySummaries(state) } : {}),
  }
  const list = state.active
  if (!list && opts.ref !== undefined) throw Error('No list')
  if (!list) return { ...base, message: 'No list' }
  const summarize = (task: Task) => {
    const summary = taskSummary(ctx, task, wantDetail, wantDetail)
    describeWork(pi, ctx, list, task, summary)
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
      return { text: readModelDetail(ctx, task.detail, opts.section) }
    } catch {
      return { error: 'Invalid detail' }
    }
  }
  if (opts.id !== undefined) {
    const task = list.tasks.find((t) => t.id === opts.id)
    if (!task) throw Error('Unknown task: ' + String(opts.id))
    const item = summarize(task)
    const out: ReadSummary = { ...meta, item }
    if (item.warnings) out.warnings = item.warnings
    if (opts.ref !== undefined) {
      if (opts.ref !== item.ref && !item.refs?.some((r) => r.ref === opts.ref))
        throw Error('Unlinked ref')
      const source = resolveWork(ctx, opts.ref)
      const global = !opts.section || opts.section === 'constraints' ? (source.constraints ?? []) : []
      out.ref = opts.ref
      const body = withoutSnapshotNotice(readWork(ctx, opts.ref, opts.section))
      out.workText = [...global, body].join('\n')
      const count = source.acceptanceCount ?? 0
      out.workHeaderZh = global.map((s, i) =>
        (i >= global.length - count ? s.replace(/^Global acceptance: /, '全局验收：') : s) + '\n').join('')
      out.workBodyStart = out.workText.length - body.length
      out.detailText = out.workText
    }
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
        out.detailText = 'No detail'
      }
    }
    return out
  }
  if (wantDetail) throw Error('Detail requires id')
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
    warnings: items.flatMap((t) => t.warnings ?? []),
    items,
  }
  return out
}

/* -------------------------------------------------- 批量更新 */

function requireActive(state: TodoState): TodoList {
  if (!state.active) throw Error('No active list')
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
  if (typeof id !== 'string' || !id) throw Error('Missing task id')
  const task = list.tasks.find((t) => t.id === id)
  if (!task) throw Error('Unknown task: ' + safeId(id))
  return task
}

function safeId(id: string): string {
  return /^[a-z0-9][a-z0-9_:.#|@-]{0,159}$/i.test(id) && !Object.hasOwn(Object.prototype, id)
    ? id
    : '[invalid]'
}

const legacyOps = new Map([
  ['pending', 'pending'], ['completed', 'complete'], ['in_progress', 'start'],
  ['blocked', 'block'], ['cancelled', 'cancel'],
])

export function operation(change: TaskChange) {
  return change.op === 'status' ? legacyOps.get(change.status ?? '') ?? 'status' : change.op
}

const VERSIONED_OPS = new Set(['update', 'remove', 'archive', 'clear', 'restore'])

function validateInitialDetail(input: DetailInput): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw Error('Invalid detail object')
  if (Object.keys(input).some((key) => !sections.includes(key as keyof DetailInput)))
    throw Error('Invalid detail section')
  let count = 0
  for (const section of sections) {
    if (!(section in input)) continue
    const items = input[section]
    if (!Array.isArray(items)) throw Error('Expected an array of section items')
    for (const item of items) {
      if (typeof item !== 'string')
        throw Error('Expected detail strings only. Item IDs are assigned automatically')
    }
    count += items.length
  }
  return count > 0
}

const patchFields = {
  add: ['op', 'section', 'text'],
  replace: ['op', 'section', 'id', 'text'],
  remove: ['op', 'section', 'id'],
  move: ['op', 'section', 'id', 'to'],
}

function validatePatches(changes: Patch[]) {
  if (!Array.isArray(changes) || !changes.length) throw Error('Expected a non-empty detailPatch array')
  for (const p of changes) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.op !== 'string' || !Object.hasOwn(patchFields, p.op))
      throw Error('Invalid detailPatch operation')
    if (!sections.includes(p.section)) throw Error('Invalid section')
    if (p.op === 'add' && 'id' in p)
      throw Error('detailPatch.add does not accept id. Item IDs are assigned automatically')
    const fields = patchFields[p.op]
    if (Object.keys(p).some((key) => !fields.includes(key)) || fields.some((key) => !Object.hasOwn(p, key)))
      throw Error('detailPatch.' + p.op + ' requires only ' + fields.slice(1).join(', '))
    if (p.op !== 'add' && !validId(p.id)) throw Error('Invalid detail item ID')
    if ((p.op === 'add' || p.op === 'replace') && typeof p.text !== 'string')
      throw Error('Expected detailPatch text to be a string')
    if (p.op === 'move' && !sections.includes(p.to)) throw Error('Invalid destination section')
  }
}

export function applyChanges(pi: ExtensionAPI, ctx: TodoCtx, input: UpdateInput): UpdateResult {
  if (!input || typeof input !== 'object' || !Array.isArray(input.changes))
    throw Error('Missing changes')
  if (input.changes.length === 0) throw Error('Empty changes')
  if (input.changes.length > 100) throw Error('Change limit 100')
  const state = ensureTodo(pi, ctx)
  const previousId = state.active?.listId
  // Validation and detail reads share the staged files. Publish them before any session write.
  const position = { index: -1 }
  const validate = () => {
    try {
      return prepareChanges(ctx, state, input, position)
    } catch (error) {
      const change = input.changes[position.index]
      if (!change || !(error instanceof Error) || error instanceof ReviewRequired) throw error
      const task = typeof change.id === 'string' ? ' (' + safeId(change.id) + ')' : ''
      throw new Error('Change ' + (position.index + 1) + task + ': ' + error.message, { cause: error })
    }
  }
  const { applied } = withStagedDetails(ctx, validate, ({ changed }) => {
    if (changed) commit(pi, ctx, state, previousId)
  })
  const warnings: string[] = []
  for (const result of applied) {
    if (!result.completion) continue
    const { list, task } = result.completion
    delete result.completion
    const summary = taskSummary(ctx, task, false, false)
    describeWork(pi, ctx, list, task, summary)
    if (summary.warnings?.length) {
      result.warning = summary.warnings.join(' | ')
      warnings.push(...summary.warnings)
    }
  }
  refreshPanel(ctx, state)
  const counts = countsOf(state.active?.tasks ?? [])
  return {
    ok: true,
    version: state.version,
    ...(state.active ? { listId: state.active.listId } : {}),
    applied,
    ...(warnings.length ? { warnings } : {}),
    counts,
    total: state.active?.tasks.length ?? 0,
  }
}

function prepareChanges(ctx: TodoCtx, state: TodoState, input: UpdateInput, position: { index: number }) {
  const checks: ReviewCheck[] = []
  // Stable across archive/restore, which clones task objects.
  const detailIds = new Map<string, Set<string>>()
  const revisedInProgress = new Set<string>()
  const local = new Set<string>()
  const rememberList = (list: TodoList) => {
    for (const task of list.tasks) local.add(taskRef(list, task))
  }
  if (state.active) rememberList(state.active)
  const setRefs = refEditor(ctx, local)
  const versionProvided = input.version
  if (versionProvided !== undefined) {
    if (!Number.isInteger(versionProvided)) throw Error('Invalid version')
    if (versionProvided !== state.version) {
      throw Error('Stale version, current v' + state.version)
    }
  }
  if (input.changes.some((c) => c && VERSIONED_OPS.has(String(c.op))) && versionProvided === undefined) {
    throw Error('Missing version, current v' + state.version)
  }
  const applied: (ChangeResult & { completion?: { list: TodoList; task: Task } })[] = []
  let changed = false
  for (const [index, change] of input.changes.entries()) {
    position.index = index
    if (!change || typeof change !== 'object' || typeof change.op !== 'string') throw Error('Invalid change')
    const op = operation(change)
    if (change.detail !== undefined && op !== 'add')
      throw Error('detail is only allowed on add. Use detailPatch for updates')
    if (change.detailPatch !== undefined && op !== 'update')
      throw Error('detailPatch requires update')
    if (change.verifiedVersions !== undefined || change.reviews !== undefined) {
      if (op !== 'complete')
        throw Error('Reviews and verifiedVersions require complete')
      if (!cleanEvidence(change.evidence)) throw Error('Reviews and verifiedVersions require evidence')
    }
    if (change.refs !== undefined && op !== 'add' && op !== 'update') throw Error('refs require add or update')
    if (op === 'add') {
      const list = ensureActive(state)
      const title = cleanLine(change.title, 200, 'title')
      let id: string
      if (change.id !== undefined) {
        if (!validId(change.id)) throw Error('Invalid task id')
        if (list.tasks.some((t) => t.id === change.id)) throw Error('Task id exists: ' + change.id)
        id = change.id
      } else {
        id = nextTaskId(list.tasks)
      }
      let parentId: string | undefined
      if (change.parentId !== undefined && change.parentId !== null && change.parentId !== '') {
        if (typeof change.parentId !== 'string' || !validId(change.parentId)) throw Error('Invalid parent id')
        if (!list.tasks.some((t) => t.id === change.parentId))
          throw Error('Unknown parent: ' + change.parentId)
        parentId = change.parentId
      }
      const parent = list.tasks.find((t) => t.id === parentId)
      if (parent && ['completed', 'cancelled'].includes(parent.status))
        throw Error('Reopen parent: ' + parent.id)
      const dependsOn = normalizeDeps(list, change.dependsOn)
      const goal = optionalGoal(change.goal)
      const at = now()
      const task: Task = {
        id,
        workId: randomUUID(),
        title,
        ...(goal !== undefined ? { goal } : {}),
        dependsOn,
        ...(parentId ? { parentId } : {}),
        status: 'pending',
        approved: false,
        origin: 'manual',
        revision: 1,
        scopeRevision: 1,
        createdAt: at,
        updatedAt: at,
      }
      if (change.refs !== undefined) setRefs(task, change.refs)
      local.add(taskRef(list, task))
      if (change.detail !== undefined && validateInitialDetail(change.detail)) {
        task.detail = makeDetail(ctx, change.detail)
        detailIds.set(taskRef(list, task), new Set())
      }
      list.tasks.push(task)
      validateGraph(list.tasks)
      applied.push({ op: 'add', id, status: task.status, result: 'added' })
      changed = true
      continue
    }
    if (op === 'archive' || op === 'clear') {
      if (!state.active) throw Error('No active list')
      const listId = state.active.listId
      archiveIntoHistory(state, state.active, op, now())
      applied.push({ op, listId, result: op === 'archive' ? 'archived' : 'cleared' })
      changed = true
      continue
    }
    if (op === 'restore') {
      if (typeof change.listId !== 'string' || !change.listId) throw Error('Missing listId')
      const idx = state.history.findIndex((l) => l.listId === change.listId)
      if (idx < 0) throw Error('Unknown history list: ' + safeId(change.listId))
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
      rememberList(target)
      state.active = target
      applied.push({ op, listId: target.listId, result: 'restored' })
      changed = true
      continue
    }
    const list = requireActive(state)
    if (op === 'update') {
      const task = requireTask(list, change.id)
      if (['completed', 'cancelled'].includes(task.status))
        throw Error('Reopen before editing: ' + task.id)
      if (change.status !== undefined) {
        if (!['pending', 'in_progress', 'blocked'].includes(change.status))
          throw Error('Invalid update status')
        if (change.status !== task.status)
          throw Error('Status mismatch: expected ' + change.status + ', current ' + task.status)
      }
      let touched = change.refs !== undefined && setRefs(task, change.refs)
      if (change.title !== undefined) {
        const t = cleanLine(change.title, 200, 'title')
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
            throw Error('Invalid parent id')
          if (!list.tasks.some((t) => t.id === change.parentId))
            throw Error('Unknown parent: ' + change.parentId)
          p = change.parentId
        }
        if ((p ?? '') !== (task.parentId ?? '')) {
          if (list.tasks.some((t) => t.id === p && ['completed', 'cancelled'].includes(t.status)))
            throw Error('Closed parent')
          if (p === undefined) delete task.parentId
          else task.parentId = p
          touched = true
        }
      }
      if (change.dependsOn !== undefined) {
        const deps = normalizeDeps(list, change.dependsOn)
        if (deps.length !== task.dependsOn.length || deps.some((id, i) => id !== task.dependsOn[i])) {
          task.dependsOn = deps
          touched = true
        }
      }
      if (change.detailPatch !== undefined) {
        validatePatches(change.detailPatch)
        const key = taskRef(list, task)
        const reserved = detailIds.get(key) ?? new Set<string>()
        const next = patchDetail(ctx, task.detail, change.detailPatch, {}, reserved, detailIds.has(key))
        detailIds.set(key, reserved)
        if (next.hash !== task.detail?.hash) {
          task.detail = next
          touched = true
        }
      }
      if (touched) {
        validateGraph(list.tasks)
        if (task.status === 'in_progress') {
          const anc = ancestorsOf(list.tasks, task.id)
          const badAnc = anc.find((a) => ['blocked', 'cancelled', 'completed'].includes(a.status))
          if (badAnc) throw Error('Restricted parent for active task: ' + badAnc.id)
          const unmet = effectiveDeps(list.tasks, task).filter((d) => d.status !== 'completed')
          if (unmet.length)
            throw Error('Incomplete dependencies: ' + unmet.map((d) => d.id).join(', '))
        }
        const impacted = new Set([task.id])
        extendImpact(list.tasks, impacted)
        for (const item of list.tasks) {
          if (!impacted.has(item.id)) continue
          if (item.status === 'in_progress') revisedInProgress.add(taskRef(list, item))
          markReverify(item, now())
        }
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
      if (task.status === 'in_progress') throw Error('Cancel before removing: ' + task.id)
      if (list.tasks.some((t) => t.parentId === task.id)) throw Error('Remove subtasks first: ' + task.id)
      const dependents = list.tasks.filter((t) => t.dependsOn.includes(task.id))
      if (dependents.length)
        throw Error('Dependent tasks: ' + dependents.map((t) => t.id).join(', '))
      list.tasks = list.tasks.filter((t) => t.id !== task.id)
      applied.push({ op: 'remove', id: task.id, result: 'removed' })
      changed = true
      continue
    }
    const task = requireTask(list, change.id)
    if (op === 'complete' && revisedInProgress.has(taskRef(list, task)))
      throw Error('Reverify active edits separately')
    if (op === 'complete') {
      const did = completeOnTask(ctx, state, task, change, checks, versionProvided, detailIds)
      // Later operations can switch lists or reuse this display id.
      applied.push({ op, id: task.id, status: task.status, completion: { list, task: { ...task } } })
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
    if (op === 'pending') {
      let did = false
      if (task.status === 'blocked') did = unblockOnTask(task)
      else if (task.status === 'in_progress') {
        task.status = 'pending'
        delete task.agentId
        task.updatedAt = now()
        task.revision = (task.revision ?? 0) + 1
        did = true
      } else if (['completed', 'cancelled'].includes(task.status)) did = reopenOnTask(state, task)
      applied.push({ op, id: task.id, status: task.status })
      changed ||= did
      continue
    }
    throw Error('Unsupported operation: ' + String(op))
  }
  position.index = -1
  const outstanding = checks.flatMap((check) => check(local))
  if (outstanding.length) throw new ReviewRequired(outstanding)
  return { applied, changed }
}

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
  // A scope change invalidates earlier exclusions, but the evidence keeps their reasons.
  if (task.baseline) {
    const previous = task.baseline
    task.baseline = Object.fromEntries(Object.entries(previous).filter(([, source]) => !source.inapplicable))
    rememberSources(task, previous)
  }
  task.scopeRevision = (task.scopeRevision ?? task.revision ?? 1) + 1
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
    // 运行中的任务保持执行；验收前仍需按新版补充证据。
    task.reverify = true
  } else {
    if (task.evidence || task.report || task.takeover) task.reverify = true
  }
}
