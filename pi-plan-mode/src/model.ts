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

export const PLAN = 'pw:plan:v1'
export type Decision = { id: string; text: string; ref?: string }
export type Plan = Approved & {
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
  direct?: boolean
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
  body?: string
  constraints?: string[]
  acceptance?: string[]
  open?: string[]
  decisions?: { id: string; text?: string; ref?: string; remove?: boolean }[]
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
    title: '新计划',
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
  if (plan.status === 'archived') throw Error('请从历史版本打开要修订的方案')
  return {
    ...structuredClone(plan),
    status: 'planning',
    approved: false,
    approvalId: '',
    handoff: undefined,
    direct: undefined,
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
  if (!Array.isArray(arr) || arr.length > count) throw Error('列表过长或格式错误')
  return arr.map((v) => line(v, 1600))
}
export function answers(ctx: Ctx) {
  const out: Record<string, string> = Object.create(null)
  for (const e of ctx.sessionManager.getBranch()) {
    if (e.type !== 'message' || e.message.role !== 'toolResult' || e.message.toolName !== 'ask_user_question')
      continue
    const m = e.message,
      d = m.details as any
    if (m.isError || d?.cancelled || d?.status !== 'answered' || !Array.isArray(d.answers)) continue
    for (const a of d.answers) {
      const key = 'Q' + m.toolCallId + '#' + (a.questionIndex + 1)
      const s = Array.isArray(a.answer) ? a.answer.join('、') : a.answer
      if (validId(key) && typeof s === 'string' && s.trim())
        out[key] = line(s + (a.notes ? '（' + a.notes + '）' : ''), 32000)
    }
  }
  return out
}
function resolveDecisions(ctx: Ctx, p: Plan, changes: Submission['decisions']) {
  const m = new Map(p.decisions.map((d) => [d.id, d]))
  const refs = answers(ctx)
  const changed = new Set<string>()
  for (const d of changes ?? []) {
    if (!validId(d.id) || !/^D[\w.-]+$/.test(d.id) || changed.has(d.id))
      throw Error('决策编号应以 D 起始且不能重复')
    changed.add(d.id)
    if (d.remove) {
      if (!m.delete(d.id)) throw Error('待删除决策不存在')
      continue
    }
    if ((d.ref !== undefined) === (d.text !== undefined)) throw Error('每个决策需提供 text 或 ref 之一')
    m.set(
      d.id,
      d.ref !== undefined ? { id: d.id, ref: d.ref, text: '' } : { id: d.id, text: line(d.text, 4000) },
    )
  }
  const visiting = new Set<string>()
  function resolve(id: string): string {
    if (!validId(id) || visiting.has(id)) throw Error('引用无效或形成循环')
    if (Object.hasOwn(refs, id)) return refs[id]
    const d = m.get(id)
    if (!d) throw Error('引用不可用，请检查当前分支中的决策或问题编号')
    visiting.add(id)
    if (d.ref) {
      // A fresh handoff need not carry the questionnaire transcript.
      if (d.ref.startsWith('Q') && !refs[d.ref] && d.text) refs[d.ref] = d.text
      d.text = resolve(d.ref)
    }
    visiting.delete(id)
    return (refs[id] = d.text)
  }
  for (const key of m.keys()) resolve(key)
  p.decisions = Array.from(m.values())
  return refs
}
export function validateGraph(tasks: TaskSpec[]) {
  const lookup = new Map(tasks.map((t) => [t.id, t]))
  if (lookup.size !== tasks.length || tasks.length > 300) throw Error('任务编号重复或超过 300 项')
  const seen = new Set<string>(),
    done = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (seen.has(id)) throw Error('任务依赖形成循环')
    const t = lookup.get(id)
    if (!t) throw Error('依赖的任务不存在')
    seen.add(id)
    for (const next of t.dependsOn) visit(next)
    seen.delete(id)
    done.add(id)
  }
  for (const t of tasks) visit(t.id)
}
export function check(ctx: Ctx, p: Plan) {
  if (!p.title || p.title === '新计划' || !p.goal || !p.body || !p.acceptance.length || !p.tasks.length)
    throw Error('定稿需要标题、目标、方案正文、任务和验收条件')
  if (p.open.length) throw Error('仍有未决问题，先澄清并更新 open')
  validateGraph(p.tasks)
  for (const t of p.tasks) {
    if (t.detail) readDocument(ctx, t.detail)
    if (!t.detail || !t.detail.counts.acceptance) throw Error('请为 ' + t.id + ' 补充验收细节后定稿')
  }
}
function compare(ctx: Ctx, prev: Plan, p: Plan) {
  const result: string[] = []
  const diff = (a: any, b: any) => JSON.stringify(a) !== JSON.stringify(b)
  for (const [k, name] of [
    ['title', '标题'],
    ['goal', '目标'],
    ['constraints', '全局约束'],
    ['body', '方案'],
    ['acceptance', '验收条件'],
  ] as const)
    if (diff(prev[k], p[k])) result.push('更新' + name)
  for (const d of p.decisions) {
    const old = prev.decisions.find((x) => x.id === d.id)
    if (!old || diff(d, old)) result.push(d.id + ' ' + (old ? old.text + ' → ' : '新增 ') + d.text)
  }
  for (const d of prev.decisions) if (!p.decisions.some((x) => x.id === d.id)) result.push('删除决策 ' + d.id)
  for (const t of p.tasks) {
    const old = prev.tasks.find((x) => x.id === t.id)
    if (!old) result.push('新增 ' + t.id + ' ' + t.title)
    else if (diff(t, old)) {
      const changed = changedSections(ctx, old.detail, t.detail).map((k) => labels[k])
      result.push(
        t.id +
          ' ' +
          t.title +
          ' 已修改' +
          (changed.length ? ' · ' + changed.join('、') : '') +
          '，执行者将收到通知，旧结果需复验',
      )
    }
  }
  for (const t of prev.tasks)
    if (!p.tasks.some((x) => x.id === t.id)) result.push('移除 ' + t.id + ' ' + t.title)
  return result
}
export function submit(ctx: Ctx, original: Plan, args: Submission): Plan {
  if (!['planning', 'ready'].includes(original.status)) throw Error('请先由用户进入规划或修订状态')
  if (args.baseDraft && args.baseDraft !== original.draftId) throw Error('草案已更新，请重新读取')
  const p = structuredClone(original)
  if (args.title !== undefined) p.title = line(args.title)
  if (args.goal !== undefined) p.goal = line(args.goal, 1600)
  if (args.body !== undefined) p.body = plain(args.body, 64000)
  for (const k of ['constraints', 'acceptance', 'open'] as const)
    if (args[k] !== undefined) p[k] = strings(args[k])
  const refs = resolveDecisions(ctx, p, args.decisions)
  // Preserve question references already approved in a different source session.
  for (const t of p.tasks) {
    if (!t.detail?.refs.some((r) => r.startsWith('Q') && !refs[r])) continue
    for (const it of Object.values(readDocument(ctx, t.detail)).flat())
      if (it.ref?.startsWith('Q') && !refs[it.ref]) refs[it.ref] = it.text
  }
  const before = new Map(original.decisions.map((d) => [d.id, d.text]))
  const touched = new Set<string>()
  for (const change of args.tasks ?? []) {
    const id = change.id
    if (!validId(id) || touched.has(id)) throw Error('任务编号无效或重复')
    touched.add(id)
    const existing = p.tasks.find((t) => t.id === id)
    if (change.remove) {
      if (!existing) throw Error('待删除任务不存在')
      p.tasks = p.tasks.filter((t) => t.id !== id)
      continue
    }
    const task: TaskSpec = existing ?? { id, title: line(change.title), dependsOn: [] }
    if (change.title !== undefined) task.title = line(change.title)
    if (change.goal !== undefined) task.goal = line(change.goal, 1600)
    if (change.dependsOn !== undefined) task.dependsOn = [...new Set(strings(change.dependsOn, 300))]
    if (change.details && change.detailPatch) throw Error('详情替换与增量修改不能同时提交')
    if (
      task.detail &&
      (change.details || change.detailPatch) &&
      !change.baseHash &&
      args.baseDraft !== original.draftId
    )
      throw Error('更新已有详情请提供当前 baseDraft 或 baseHash')
    if (change.baseHash && change.baseHash !== task.detail?.hash) throw Error('详情已更新，请重新读取')
    if (change.details) task.detail = makeDetail(ctx, change.details, refs, task.detail)
    if (change.detailPatch) {
      if (!task.detail) throw Error('新任务先用 details 创建条目')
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
export function toApproved(p: Plan): Approved {
  const { planId, approvalId, revision, title, goal, constraints, tasks } = p
  return structuredClone({ planId, approvalId, revision, title, goal, constraints, tasks })
}
export function indexOfPlan(p: Plan) {
  const { title, goal, revision, status, planId, draftId, open, acceptance, tasks, constraints } = p
  return {
    title,
    goal,
    revision,
    status,
    planId,
    draftId,
    open,
    constraints,
    acceptance,
    tasks,
    decisions: p.decisions.map((d) => d.id),
  }
}
export function toMarkdown(ctx: Ctx, p: Plan, full: boolean) {
  const out = ['# ' + p.title, '', '版本 ' + p.revision, '', p.goal, '', '## 实施方案', '', p.body]
  function list(name: string, lines: string[]) {
    if (lines.length) out.push('', '## ' + name, '', ...lines.map((t) => '- ' + t))
  }
  list('全局约束', p.constraints)
  list(
    '决策',
    p.decisions.map((d) => d.id + ' · ' + d.text),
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
