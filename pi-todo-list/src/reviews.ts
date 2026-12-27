import { plain } from './common/storage.ts'
import type { TodoCtx } from './core.ts'
import { assertExternal, capture, sourceSections } from './links.ts'
import type { SourceReview, Task, TaskChange } from './types.ts'
import { knownVersion } from './work-refs.ts'

type Sources = ReturnType<typeof capture>

export function changesFor(ctx: TodoCtx, task: Task, current = capture(ctx, task.refs ?? [])) {
  return Object.entries(current).flatMap(([ref, next]) => {
    const old = task.baseline?.[ref]
    if (old?.version === next.version) return []
    const sections = sourceSections(ctx, old, next)
    return [{ id: task.id, ref, version: next.version, sections: sections.length ? sections : ['summary'] }]
  })
}

export class ReviewRequired extends Error {
  changes: ReturnType<typeof changesFor>
  constructor(changes: ReturnType<typeof changesFor>) {
    super('Review required ' + JSON.stringify(changes))
    this.changes = changes
  }
}

export type ReviewCheck = (local: ReadonlySet<string>) => ReturnType<typeof changesFor>

export function reviewSources(ctx: TodoCtx, task: Task, change: TaskChange, checks: ReviewCheck[]) {
  const current = capture(ctx, task.refs ?? [])
  const previous = task.baseline ?? {}
  const baseline: Sources = { ...previous }
  const versions: Record<string, string> = {}
  const reviews: SourceReview[] = []
  const verified = change.verifiedVersions
  const supplement = task.status === 'completed'
  if (verified !== undefined) {
    if (!verified || typeof verified !== 'object' || Array.isArray(verified) || !Object.keys(verified).length)
      throw Error('Expected nonempty verifiedVersions')
    for (const [ref, version] of Object.entries(verified)) {
      if (!Object.hasOwn(current, ref) || typeof version !== 'string' || !version.trim())
        throw Error('Invalid verifiedVersions entry')
      if (version === current[ref].version) baseline[ref] = current[ref]
      else if (version !== previous[ref]?.version && !knownVersion(ctx, ref, version))
        throw Error('Unknown verifiedVersions entry')
      versions[ref] = version
    }
  }
  if (!supplement || (verified === undefined && change.reviews === undefined)) {
    for (const [ref, old] of Object.entries(previous))
      if (!old.inapplicable && Object.hasOwn(current, ref) && !Object.hasOwn(versions, ref))
        versions[ref] = old.version
  }

  const seen = new Set<string>()
  let stale = false
  if (change.reviews !== undefined) {
    if (!Array.isArray(change.reviews) || !change.reviews.length) throw Error('Expected nonempty reviews')
    for (const row of change.reviews) {
      if (!row || typeof row !== 'object' || typeof row.ref !== 'string' || !Object.hasOwn(current, row.ref) ||
          seen.has(row.ref) || Object.hasOwn(verified ?? {}, row.ref) ||
          ('reason' in row) === ('evidence' in row)) throw Error('Invalid or duplicate review')
      const { ref, version } = row
      seen.add(ref)
      if (version !== current[ref].version) {
        stale = true
        continue
      }
      if ('reason' in row) {
        reviews.push({ ref, version, reason: plain(row.reason, 2000) })
        baseline[ref] = { ...current[ref], inapplicable: true }
        delete versions[ref]
      } else {
        reviews.push({ ref, version, evidence: plain(row.evidence, 2000) })
        baseline[ref] = current[ref]
        versions[ref] = version
      }
    }
  }

  // An edited parent source may have dropped a transitive reference.
  for (const ref of Object.keys(previous))
    if (!Object.hasOwn(current, ref) && !supplement) delete baseline[ref]

  const snapshot = { ...task, baseline: previous }
  const changed = changesFor(ctx, snapshot, current)
  const missing = !supplement && changed.some(({ ref, version }) => baseline[ref]?.version !== version)
  if (stale && !changed.length) throw Error('Stale review')
  if (task.refs?.length) checks.push((local) => {
    const latest = capture(ctx, snapshot.refs!)
    assertExternal(latest, local)
    if (JSON.stringify(latest) !== JSON.stringify(current)) {
      const diff = changesFor(ctx, snapshot, latest)
      if (!diff.length) throw Error('Sources changed during submission')
      return diff
    }
    return stale || missing ? changed : []
  })
  task.baseline = baseline
  return { versions, ...(reviews.length ? { reviews } : {}) }
}
