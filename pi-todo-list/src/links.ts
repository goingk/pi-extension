import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { changedSections, digest } from './common/storage.ts'
import type { TodoCtx } from './core.ts'
import type { SourceBaseline, Task, TaskSummary, TodoList, WorkRefSummary } from './types.ts'
import { expandWork, participants, publishGroup, workRef, type Resolved } from './work-refs.ts'

export const DEFAULT_WORK_GOAL = 'Independent tasks'

export const taskRef = (list: TodoList, task: Task) => workRef('todo:' + list.listId, task.id, task.workId)

export function publishList(pi: ExtensionAPI, ctx: TodoCtx, list: TodoList) {
  const { group, items } = listSnapshot(list)
  publishGroup(pi, ctx, group, items)
}

export function listSnapshot(list: TodoList) {
  const byId = new Map(list.tasks.map((task) => [task.id, taskRef(list, task)]))
  const defaultGoal = list.source === 'manual' && list.goal === '独立任务清单'
  return {
    group: 'todo:' + list.listId,
    items: list.tasks
      .filter((t) => t.status !== 'cancelled')
      .map((t) => ({
        id: t.id,
        workId: t.workId,
        title: t.title,
        goal: t.goal,
        defaultGoal,
        globalGoal: defaultGoal ? DEFAULT_WORK_GOAL : list.goal,
        constraints: list.constraints,
        dependsOn: t.dependsOn,
        detail: t.detail,
        refs: t.parentId ? [byId.get(t.parentId)!, ...(t.refs ?? [])] : t.refs,
        revision: t.scopeRevision ?? t.revision ?? 1,
      })),
  }
}

function snapshot(item: Resolved): SourceBaseline {
  const { title, goal, globalGoal, dependsOn, refs, version, detail, constraints } = item
  return {
    version, detail,
    constraintsHash: digest(JSON.stringify(constraints ?? [])),
    summaryHash: digest(JSON.stringify([title, goal, globalGoal, dependsOn, refs])),
  }
}

function sourceSections(ctx: TodoCtx, old: SourceBaseline | undefined, next: SourceBaseline) {
  const changes: NonNullable<WorkRefSummary['changedSections']> = changedSections(ctx, old?.detail, next.detail)
  if ((old?.constraintsHash ?? digest('[]')) !== next.constraintsHash && !changes.includes('constraints'))
    changes.unshift('constraints')
  // Older snapshots cannot rule out a simultaneous summary change.
  if (old?.summaryHash !== next.summaryHash || !changes.length) changes.unshift('summary')
  return changes
}

export function refEditor(ctx: TodoCtx, local: ReadonlySet<string>) {
  return (task: Task, refs: string[]) => {
    if (!Array.isArray(refs) || refs.some((r) => typeof r !== 'string' || !r.trim()))
      throw Error('Expected work refs')
    const unique = [...new Set(refs)]
    const items = expandWork(ctx, unique)
    if (items.some(({ ref }) => local.has(ref))) throw Error('Use dependsOn for local tasks')
    if (JSON.stringify(unique) === JSON.stringify(task.refs ?? [])) return false

    task.refs = unique
    task.baseline = Object.fromEntries(items.map(item => [item.ref, task.baseline?.[item.ref] ?? snapshot(item)]))
    return true
  }
}

// A branch may publish work unrelated to the active list. Never use the global
// index alone to authorize a read, or pick one task when several share a source.
export function hasSource(ctx: TodoCtx, tasks: Task[], ref: string) {
  const roots = new Set(tasks.flatMap(task => task.refs ?? []))
  if (roots.has(ref)) return true
  for (const root of roots) {
    try {
      if (expandWork(ctx, [root]).some(item => item.ref === ref)) return true
    } catch {
      // An unavailable chain cannot authorize a read. Other roots may still do so.
    }
  }
  return false
}

export function describeWork(pi: ExtensionAPI, ctx: TodoCtx, list: TodoList, task: Task, out: TaskSummary) {
  out.ref = taskRef(list, task)
  const sources = new Map<string, WorkRefSummary>()
  const warnings: string[] = []
  for (const root of task.refs ?? []) {
    try {
      for (const item of expandWork(ctx, [root])) {
        const { ref, title, id, goal, globalGoal, revision, version, offline, refs } = item
        if (sources.has(ref)) continue
        const source: WorkRefSummary = {
          ...(!task.refs?.includes(ref) ? { indirect: true } : {}),
          ref,
          title,
          id,
          goal,
          globalGoal,
          revision,
          version,
          offline,
          refs,
          constraintsCount: item.constraints?.length ?? 0,
          counts: item.detail?.counts ?? { constraints: 0, suggestions: 0, acceptance: 0 },
        }
        sources.set(ref, source)
        const old = task.baseline?.[ref]
        if (old?.version !== version) {
          source.changedSections = sourceSections(ctx, old, snapshot(item))
          warnings.push('Changed ' + ref + ' ' + source.changedSections.join(','))
        }
        if (offline) warnings.push('Offline snapshot ' + ref)
      }
    } catch {
      sources.set(root, { ref: root, error: 'Unavailable' })
      warnings.push('Unavailable ' + root)
    }
  }
  for (const ref of Object.keys(task.baseline ?? {}))
    if (!sources.has(ref)) warnings.push('Detached ' + ref)
  if (sources.size) out.refs = [...sources.values()]
  const rows = new Map<string, NonNullable<TaskSummary['participants']>[number]>()
  for (const ref of [out.ref, ...sources.keys()]) {
    for (const p of participants(pi, ctx, ref)) {
      const key = JSON.stringify([p.id, p.run])
      if (!rows.has(key)) {
        const { id, run, role, state, versions } = p
        rows.set(key, { id, run, role, state, versions: { ...versions } })
      }
    }
  }
  if (rows.size) {
    out.participants = [...rows.values()]
    const active = out.participants.filter((p) =>
      /^(active|running|queued|starting|working|in_progress|pending|busy|waiting|stopping)$/i.test(p.state),
    )
    if (active.length)
      warnings.push('Active participants ' + active.map((p) => p.id + '#' + p.run).join(', '))
  }
  if (warnings.length) out.warnings = warnings
}
