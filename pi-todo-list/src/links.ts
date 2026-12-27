import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { changedSections, digest } from './common/storage.ts'
import type { TodoCtx } from './core.ts'
import type { Task, TaskSummary, TodoList, WorkRefSummary } from './types.ts'
import { expandWork, participants, publishGroup, workRef } from './work-refs.ts'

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

export function capture(ctx: TodoCtx, refs: string[]): NonNullable<Task['baseline']> {
  return Object.fromEntries(
    expandWork(ctx, refs).map((item) => [
      item.ref,
      {
        version: item.version,
        detail: item.detail,
        constraintsHash: digest(JSON.stringify(item.constraints ?? [])),
      },
    ]),
  )
}

type Source = NonNullable<Task['baseline']>[string]

export function sourceSections(ctx: TodoCtx, old: Source | undefined, next: Source) {
  const changes = changedSections(ctx, old?.detail, next.detail)
  if ((old?.constraintsHash ?? digest('[]')) !== next.constraintsHash && !changes.includes('constraints'))
    changes.unshift('constraints')
  return changes
}

export function assertExternal(sources: Record<string, Source>, local: ReadonlySet<string>) {
  if (Object.keys(sources).some((ref) => local.has(ref))) throw Error('Use dependsOn for local tasks')
}

// Keep detached sources out of the active index and evidence, but remember
// them on this task across batches, restores and forks. Null survives JSON.
export function rememberSources(task: Task, previous: Task['baseline']) {
  for (const [ref, source] of Object.entries(previous ?? {})) {
    if (!task.baseline?.[ref]) (task.sourceHistory ??= {})[ref] = source.inapplicable ? null : source
  }
  if (!task.sourceHistory) return
  for (const ref of Object.keys(task.baseline ?? {})) delete task.sourceHistory[ref]
  if (!Object.keys(task.sourceHistory).length) delete task.sourceHistory
}

export function refEditor(ctx: TodoCtx, local: ReadonlySet<string>) {
  return (task: Task, refs: string[]) => {
    if (!Array.isArray(refs) || refs.some((r) => typeof r !== 'string' || !r.trim()))
      throw Error('Expected work refs')
    const unique = [...new Set(refs)]
    const baseline = capture(ctx, unique)
    assertExternal(baseline, local)
    if (JSON.stringify(unique) === JSON.stringify(task.refs ?? [])) return false

    const previous = task.baseline

    // A new descendant of an existing root still needs review, even if promoted
    // to a direct ref or temporarily detached. Missing roots may be unlinked.
    for (const root of task.refs ?? []) {
      try {
        for (const { ref } of expandWork(ctx, [root])) {
          if (!previous?.[ref]) (task.sourceHistory ??= {})[ref] ??= null
        }
      } catch (err) {
        if (unique.includes(root)) throw err
      }
    }
    for (const ref of Object.keys(baseline)) {
      const old = previous?.[ref] ?? task.sourceHistory?.[ref]
      if (old) baseline[ref] = old
      else if (old === null) delete baseline[ref]
    }
    task.refs = unique
    task.baseline = baseline
    rememberSources(task, previous)
    return true
  }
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
          source.changedSections = sourceSections(ctx, old, {
            version, detail: item.detail, constraintsHash: digest(JSON.stringify(item.constraints ?? [])),
          })
          warnings.push('Changed ' + ref + ' ' + version + ' ' + (source.changedSections.join(',') || 'summary'))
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
