import { randomUUID } from 'node:crypto'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  type TaskSpec,
  type DetailInput,
  type Patch,
  type Approved,
  makeDetail,
  patchDetail,
  readDetail,
  validId,
  plain,
  labels,
  changedSections,
  readDocument,
} from './common/storage.ts'

import { workRef } from './work-refs.ts'

export const PLAN = 'pw:plan:v1'
export type Decision = { id: string; text: string; source?: string; ref?: string }
export type Chapter = { id: string; title?: string; body: string; refs: string[] }
export type Plan = Approved & {
  explicitTitle?: true
  sections?: Chapter[]
  body: string
  decisions: Decision[]
  acceptance: string[]
  open: string[]
  changes: string[]
  approved: boolean
  status: 'planning' | 'ready' | 'saved' | 'running' | 'archived' | 'handoff'
  owner: string
  draftId: string
  previous?: string
  handoff?: string
}
export type Edit = {
  id: string
  remove?: boolean
  title?: string
  goal?: string
  dependsOn?: string[]
  details?: DetailInput
  detailPatch?: Patch[]
  baseHash?: string
}
export type Submission = {
  title?: string
  goal?: string
  sections?: (Partial<Chapter> & { id: string; remove?: boolean })[]
  body?: string
  constraints?: string[]
  acceptance?: string[]
  open?: string[]
  decisions?: { id: string; text?: string; source?: string; ref?: string; remove?: boolean }[]
  tasks?: Edit[]
  status?: 'draft' | 'ready'
  baseDraft?: string
}
type Ctx = Pick<ExtensionContext, 'sessionManager'>
export function begin(ctx: Ctx): Plan {
  return {
    planId: randomUUID(),
    owner: ctx.sessionManager.getSessionId(),
    draftId: randomUUID(),
    revision: 1,
    approvalId: '',
    approved: false,
    status: 'planning',
    title: '',
    body: '',
    goal: '',
    constraints: [],
    acceptance: [],
    tasks: [],
    decisions: [],
    open: [],
    changes: [],
  }
}
export function revise(plan: Plan): Plan {
  if (plan.status === 'archived') throw Error('Open the archived plan from history to revise it')
  return {
    ...structuredClone(plan),
    status: 'planning',
    approved: false,
    approvalId: '',
    handoff: undefined,
    previous: plan.approvalId || plan.previous,
    revision: plan.revision + Number(plan.approved),
    draftId: randomUUID(),
    changes: [],
  }
}
export function history(ctx: Ctx) {
  const seen = new Set<string>(),
    list: Plan[] = []
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type !== 'custom' || entry.customType !== PLAN) continue
    const p = (entry.data as any)?.value as Plan | undefined
    if (p?.approvalId && !seen.has(p.approvalId)) {
      list.push(structuredClone(p))
      seen.add(p.approvalId)
    }
  }
  return list
}
function line(x: unknown, max = 240) {
  return plain(x, max).replace(/\s+/g, ' ')
}
function strings(arr: string[], count = 120) {
  if (!Array.isArray(arr) || arr.length > count) throw Error('Invalid or oversized list')
  return arr.map((v) => line(v, 1600))
}
export function chapters(p: Plan): Chapter[] {
  return p.sections ?? (p.body ? [{ id: 'S1', body: p.body, refs: [] }] : [])
}
export function chapterDecisions(p: Plan, chapter: Chapter) {
  return chapter.refs.map((id) => {
    const d = p.decisions.find((entry) => entry.id === id)
    if (!d) throw Error('Missing decision ' + id + ' in ' + chapter.id)
    return d
  })
}
export function markdownBody(p: Plan) {
  if (!p.sections) return p.body
  return p.sections
    .map((ch) =>
      [
        '### ' + ch.id + (ch.title ? ' · ' + ch.title : ''),
        ch.body,
        ...chapterDecisions(p, ch).map((d) => '> ' + d.id + ' · ' + d.text),
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
    .join('\n\n')
}
function mergeChapters(p: Plan, edits: NonNullable<Submission['sections']>) {
  const entries = new Map(chapters(p).map((ch) => [ch.id, ch]))
  const touched = new Set<string>()
  for (const { id, remove, title, body, refs } of edits) {
    if (!validId(id) || !/^S[\w.-]+$/.test(id) || touched.has(id))
      throw Error('Section IDs must be unique and start with S')
    touched.add(id)
    if (remove) {
      if (!entries.delete(id)) throw Error('Section to remove not found')
      continue
    }
    const old = entries.get(id)
    const ch = {
      id,
      title: title === undefined ? old?.title : line(title),
      body: body === undefined ? (old?.body ?? '') : plain(body, 64000),
      refs: refs === undefined ? (old?.refs ?? []) : [...new Set(strings(refs))],
    }
    if (!ch.body && !ch.refs.length && !ch.title) throw Error('Section requires title, body or refs')
    entries.set(id, ch)
  }
  // An edit listing every surviving chapter can also specify their order.
  const ids = edits.filter((e) => !e.remove).map((e) => e.id)
  p.sections = ids.length === entries.size ? ids.map((id) => entries.get(id)!) : [...entries.values()]
  p.body = ''
}
export function affectedSections(before: Plan, after: Plan) {
  const prior = new Map(before.decisions.map((d) => [d.id, d.text]))
  return chapters(after).flatMap((ch) => {
    const changed = chapterDecisions(after, ch)
      .filter((d) => prior.has(d.id) && prior.get(d.id) !== d.text)
      .map((d) => d.id)
    return changed.length
      ? [{ id: ch.id, title: ch.title, reason: 'Changed decisions: ' + changed.join(', ') }]
      : []
  })
}
function resolveDecisions(p: Plan, changes: Submission['decisions']) {
  const m = new Map(p.decisions.map((d) => [d.id, d]))
  const refs: Record<string, string> = Object.create(null)
  const changed = new Set<string>()
  for (const d of changes ?? []) {
    if (!validId(d.id) || !/^D[\w.-]+$/.test(d.id) || changed.has(d.id))
      throw Error('Decision IDs must be unique and start with D')
    changed.add(d.id)
    if (d.remove) {
      if (!m.delete(d.id)) throw Error('Decision to remove not found')
      continue
    }
    const old = m.get(d.id)
    const source =
      d.source === undefined
        ? (old?.source ?? (old?.ref?.startsWith('Q') ? old.ref : undefined))
        : d.source === ''
          ? undefined
          : line(d.source, 1600)
    if (d.ref !== undefined) {
      if (!d.ref.startsWith('D') || d.text !== undefined) throw Error('Use a decision ref or text, never both')
      m.set(d.id, { id: d.id, ref: d.ref, text: '', source })
    } else if (d.text !== undefined) m.set(d.id, { id: d.id, text: plain(d.text, 4000), source })
    else if (old && d.source !== undefined) m.set(d.id, { ...old, source })
    else throw Error('Missing decision text')
  }
  const visiting = new Set<string>()
  function resolve(id: string): string {
    if (!validId(id) || visiting.has(id)) throw Error('Invalid or cyclic reference')
    if (Object.hasOwn(refs, id)) return refs[id]
    const d = m.get(id)
    if (!d) throw Error('Decision reference unavailable on this branch')
    visiting.add(id)
    if (d.ref?.startsWith('Q') && d.text) {
      d.source ??= d.ref
      delete d.ref
    }
    if (d.ref) d.text = resolve(d.ref)
    visiting.delete(id)
    return (refs[id] = d.text)
  }
  for (const key of m.keys()) resolve(key)
  p.decisions = Array.from(m.values())
  return refs
}
export function validateGraph(tasks: TaskSpec[]) {
  const lookup = new Map(tasks.map((t) => [t.id, t]))
  if (lookup.size !== tasks.length || tasks.length > 300) throw Error('Duplicate task ID or over 300 tasks')
  const seen = new Set<string>(),
    done = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (seen.has(id)) throw Error('Task dependency cycle')
    const t = lookup.get(id)
    if (!t) throw Error('Task dependency not found')
    seen.add(id)
    for (const next of t.dependsOn) visit(next)
    seen.delete(id)
    done.add(id)
  }
  for (const t of tasks) visit(t.id)
}
// Older drafts stored the UI placeholder as the title without recording its origin.
// An approved version had to be named, and revisions inherit that title.
function planTitle(p: Plan) {
  return p.title === '新计划' && !p.explicitTitle && !p.approved && !p.previous ? '' : p.title
}

export function check(ctx: Ctx, p: Plan) {
  if (
    !planTitle(p) ||
    !p.goal ||
    !chapters(p).some((ch) => ch.body || ch.refs.length) ||
    !p.acceptance.length ||
    !p.tasks.length
  )
    throw Error('Ready requires title, goal, body, tasks and acceptance')
  if (p.open.length) throw Error('Resolve open questions before review')
  validateGraph(p.tasks)
  for (const t of p.tasks) {
    if (t.detail) readDocument(ctx, t.detail)
    if (!t.detail || !t.detail.counts.acceptance) throw Error('Missing acceptance for ' + t.id)
  }
}
function compare(ctx: Ctx, prev: Plan, p: Plan) {
  const result: string[] = []
  const diff = (a: any, b: any) => JSON.stringify(a) !== JSON.stringify(b)
  for (const [k, name] of [
    ['title', '标题'],
    ['goal', '目标'],
    ['constraints', '全局约束'],
    ['acceptance', '验收条件'],
  ] as const)
    if (diff(prev[k], p[k])) result.push('更新' + name)
  if (diff(chapters(prev), chapters(p))) result.push('更新方案')
  for (const d of p.decisions) {
    const old = prev.decisions.find((x) => x.id === d.id)
    if (!old || old.text !== d.text) result.push(d.id + ' ' + (old ? old.text + ' → ' : '新增 ') + d.text)
    else if (old.source !== d.source || old.ref !== d.ref) result.push(d.id + ' 更新来源或引用')
  }
  for (const d of prev.decisions) if (!p.decisions.some((x) => x.id === d.id)) result.push('删除决策 ' + d.id)
  for (const t of p.tasks) {
    const old = prev.tasks.find((x) => x.id === t.id)
    if (!old) result.push('新增 ' + t.id + ' ' + t.title)
    else if (diff(t, old)) {
      const changed = changedSections(ctx, old.detail, t.detail).map((k) => labels[k])
      result.push(t.id + ' ' + t.title + ' 已修改' + (changed.length ? ' · ' + changed.join('、') : ''))
    }
  }
  for (const t of prev.tasks)
    if (!p.tasks.some((x) => x.id === t.id)) result.push('移除 ' + t.id + ' ' + t.title)
  return result
}
export function submit(ctx: Ctx, original: Plan, args: Submission): Plan {
  if (!['planning', 'ready'].includes(original.status)) throw Error('User must start planning or revision first')
  if (args.baseDraft !== undefined && args.baseDraft !== original.draftId)
    throw Error('Stale draft. Read again')
  const p = structuredClone(original)
  if (args.title !== undefined) {
    p.title = line(args.title)
    p.explicitTitle = true
  }
  if (args.goal !== undefined) p.goal = line(args.goal, 1600)
  if (args.body !== undefined) {
    if (args.sections !== undefined) throw Error('Use either body or sections')
    p.body = plain(args.body, 64000)
    delete p.sections
  }
  for (const k of ['constraints', 'acceptance', 'open'] as const)
    if (args[k] !== undefined) p[k] = strings(args[k])
  const refs = resolveDecisions(p, args.decisions)
  if (args.sections) mergeChapters(p, args.sections)
  for (const ch of chapters(p)) chapterDecisions(p, ch)
  const before = new Map(original.decisions.map((d) => [d.id, d.text]))
  const touched = new Set<string>()
  for (const change of args.tasks ?? []) {
    const id = change.id
    if (!validId(id) || touched.has(id)) throw Error('Invalid or duplicate task ID')
    touched.add(id)
    const existing = p.tasks.find((t) => t.id === id)
    if (change.remove) {
      if (!existing) throw Error('Task to remove not found')
      p.tasks = p.tasks.filter((t) => t.id !== id)
      continue
    }
    const task: TaskSpec = existing ?? { id, workId: randomUUID(), title: line(change.title), dependsOn: [] }
    if (change.title !== undefined) task.title = line(change.title)
    if (change.goal !== undefined) task.goal = line(change.goal, 1600)
    if (change.dependsOn !== undefined) task.dependsOn = [...new Set(strings(change.dependsOn, 300))]
    if (change.details && change.detailPatch) throw Error('Use either details or detailPatch')
    if (
      task.detail &&
      (change.details || change.detailPatch) &&
      !change.baseHash &&
      args.baseDraft !== original.draftId
    )
      throw Error('Existing details require current baseDraft or baseHash')
    if (change.baseHash !== undefined && change.baseHash !== task.detail?.hash)
      throw Error('Stale details. Read again')
    if (change.details) task.detail = makeDetail(ctx, change.details, refs, task.detail)
    if (change.detailPatch) {
      if (!task.detail) throw Error('Create details before patching')
      task.detail = patchDetail(ctx, task.detail, change.detailPatch, refs)
    }
    if (!existing) p.tasks.push(task)
  }
  for (const task of p.tasks) {
    const index = task.detail
    if (!index) continue
    if (index.refs.some((r) => r.startsWith('D') && (!refs[r] || refs[r] !== before.get(r)))) {
      task.detail = patchDetail(ctx, index, [], refs)
    }
  }
  validateGraph(p.tasks)
  p.status = args.status === 'ready' ? 'ready' : 'planning'
  p.draftId = randomUUID()
  if (p.previous) {
    const prev = history(ctx).find((h) => h.approvalId === p.previous)
    if (prev) p.changes = compare(ctx, prev, p)
  }
  if (p.status === 'ready') check(ctx, p)
  return p
}
export function indexOfPlan(p: Plan) {
  const { goal, revision, status, planId, draftId, open, acceptance, tasks, constraints } = p
  return {
    title: planTitle(p),
    goal,
    revision,
    status,
    planId,
    draftId,
    baseDraft: draftId,
    open,
    constraints,
    acceptance,
    tasks: tasks.map(({ workId, ...task }) =>
      p.approved && p.approvalId ? { ...task, ref: workRef('plan:' + planId, task.id, workId) } : task,
    ),
    sections: chapters(p).map(({ id, title, refs }) => ({ id, title, refs })),
    decisions: p.decisions.map((d) => d.id),
  }
}
export function toMarkdown(ctx: Ctx, p: Plan, full: boolean) {
  const out = ['# ' + p.title, '', '版本 ' + p.revision, '', p.goal, '', '## 实施方案', '', markdownBody(p)]
  function list(name: string, lines: string[]) {
    if (lines.length) out.push('', '## ' + name, '', ...lines.map((t) => '- ' + t))
  }
  list('全局约束', p.constraints)
  list(
    '决策',
    p.decisions.map((d) => d.id + ' · ' + d.text + (d.source ? '（来源 ' + d.source + '）' : '')),
  )
  list('未决问题', p.open)
  out.push('', '## 任务与依赖')
  for (const t of p.tasks) {
    out.push(
      '',
      '### ' + t.id + ' · ' + t.title,
      '',
      t.goal || '',
      t.dependsOn.length ? '依赖 ' + t.dependsOn.join(', ') : '',
    )
    if (t.detail)
      out.push(
        full
          ? readDetail(ctx, t.detail).replace(/^#/gm, '###')
          : '详情 v' + t.detail.revision + ' · ' + t.detail.hash,
      )
  }
  list('验收条件', p.acceptance)
  return out.join('\n') + '\n'
}
