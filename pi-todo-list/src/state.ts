import { isDeepStrictEqual } from 'node:util'
import { loadState } from './common/storage.ts'
import type { TodoCtx } from './core.ts'
import type { Task, TaskChange, TaskEvidence, TodoList, TodoState } from './types.ts'

export const STATE_KEY = 'pw:todo:v1'

// Old entries remain immutable. Carry human-readable findings forward without
// their approval, task, source or evidence version records.
function resultNotes(entry: Pick<TaskEvidence, 'text' | 'reviews'>) {
  const { text, reviews } = entry
  if (!reviews?.length) return { text }
  return {
    text, reviews: reviews.map(({ ref, reason, evidence }) =>
      reason !== undefined ? { ref, reason } : { ref, evidence }),
  }
}

// loadState already cloned the stored value, including the archived lists.
function normalizeTask(task: Task & Record<string, unknown>): Task {
  for (const key of ['revision', 'scopeRevision', 'sourceHistory', 'reverify',
    'origin', 'approved', 'planId', 'approvalId', 'planRevision']) delete task[key]
  if (task.baseline) {
    for (const [ref, value] of Object.entries<unknown>(task.baseline)) {
      if (typeof value === 'string') continue
      if (value && typeof value === 'object' && 'version' in value && typeof value.version === 'string')
        task.baseline[ref] = value.version
      else delete task.baseline[ref]
    }
  }
  const result = task.evidence
  if (result) task.evidence = {
    ...resultNotes(result), at: result.at,
    ...(result.supplements?.length && { supplements: result.supplements.map(resultNotes) }),
  }
  return task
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
    tasks: Array.isArray(raw?.tasks) ? raw.tasks.map(normalizeTask) : [],
    source: raw?.source === 'plan' ? 'plan' : 'manual',
    createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : 0,
    updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : 0,
    ...(Number.isFinite(raw?.archivedAt) ? { archivedAt: raw.archivedAt } : {}),
    ...(raw?.archiveReason ? { archiveReason: raw.archiveReason } : {}),
  }
}

export function readState(ctx: TodoCtx): TodoState {
  const sid = ctx.sessionManager.getSessionId()
  const raw = loadState<TodoState>(ctx, STATE_KEY)
  if (raw?.schema !== 1) return { schema: 1, ownerSessionId: sid, version: 0, history: [], updatedAt: Date.now() }
  return {
    schema: 1,
    ownerSessionId: typeof raw.ownerSessionId === 'string' ? raw.ownerSessionId : sid,
    version: Number.isInteger(raw.version) ? raw.version : 0,
    ...(raw.active ? { active: normalizeList(raw.active) } : {}),
    history: Array.isArray(raw.history) ? raw.history.map(normalizeList) : [],
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  }
}

export class StaleVersion extends Error {
  target?: string

  constructor(version: number, target?: string) {
    super('Stale version, current v' + version)
    this.target = target
  }
}

// Only on a stale tool write. Compare existing branch entries, without keeping
// another history or inferring which version the caller last read.
export function requireUnchangedTargets(ctx: TodoCtx, state: TodoState, version: number, changes: TaskChange[]) {
  const list = state.active
  const conflict = new StaleVersion(state.version)
  if (!list || version < 1 || version >= state.version) throw conflict
  const targets = new Set<string>()
  for (const c of changes) {
    if (!c?.id || !['update', 'start', 'pending', 'block', 'cancel', 'complete'].includes(c.op) ||
        c.parentId !== undefined || c.dependsOn !== undefined || c.refs !== undefined) throw conflict
    targets.add(c.id)
  }
  const byId = new Map(list.tasks.map(t => [t.id, t]))
  const watched = new Set(targets)
  for (const id of watched) {
    const task = byId.get(id)
    if (!task?.workId) throw new StaleVersion(state.version, id)
    if (task.parentId) watched.add(task.parentId)
    for (const dep of task.dependsOn) watched.add(dep)
  }
  // Children and dependents also affect whether a status transition is safe.
  const relevant = (t: Task) => watched.has(t.id) || (t.parentId && targets.has(t.parentId)) ||
    t.dependsOn.some(d => targets.has(d))
  const current = list.tasks.filter(relevant)
  const branch = ctx.sessionManager.getBranch()
  let expected = state.version
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]
    if (entry.type !== 'custom' || entry.customType !== STATE_KEY) continue
    const record = entry.data as { pw: number; owner: string; value: TodoState }
    const snapshot = record?.value
    if (record?.pw !== 1 || record.owner !== state.ownerSessionId || snapshot?.schema !== 1 ||
        snapshot.ownerSessionId !== state.ownerSessionId || snapshot.version !== expected ||
        snapshot.active?.listId !== list.listId || !Array.isArray(snapshot.active.tasks)) throw conflict
    const previous = snapshot.active.tasks.filter(relevant)
    if (!isDeepStrictEqual(current, previous)) {
      const changed = current.find(t => targets.has(t.id) && !isDeepStrictEqual(t, previous.find(p => p.id === t.id)))
      throw new StaleVersion(state.version, changed?.id)
    }
    if (expected === version) {
      // A numeric version can be ambiguous after branching. Never substitute
      // the current branch's target for a different snapshot at that number.
      if (!entry.id || typeof ctx.sessionManager.getEntries !== 'function' || ctx.sessionManager.getEntries().some(other =>
        other.type === 'custom' && other.customType === STATE_KEY && other.id !== entry.id &&
        (other.data as { value?: TodoState })?.value?.version === version)) throw conflict
      return
    }
    expected--
  }
  throw conflict
}
