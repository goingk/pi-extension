import { Type as T, type Static, type TSchema } from 'typebox'
import { Check, Errors } from 'typebox/value'
import type { ExtensionAPI, ExtensionContext, ToolLoadout } from '@earendil-works/pi-coding-agent'
import { createGrepTool, createLsTool, createFindTool } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { sanitizeText } from './ui-text.ts'
import { errorZh } from './zh.ts'
import { readModelDetail, readDetail, readDocument, sections, type Section, plain } from './common/storage.ts'
import {
  type Plan,
  type Submission,
  submit,
  indexOfPlan,
  chapters,
  chapterDecisions,
  markdownBody,
  affectedSections,
  checkFields,
} from './model.ts'

import type { Permissions } from './permissions.ts'

const opt = T.Optional,
  s = T.String,
  lines = () => T.Array(s()),
  id = s({ minLength: 1, maxLength: 160 })
// The same item shape appears in all three sections and in patches. Storage validates IDs and decision refs.
const item = { id: opt(s({ minLength: 1 })), text: opt(s()), ref: opt(s()) }
const items = () => opt(T.Array(T.Union([s(), T.Object(item)])))
const section = s({ enum: ['constraints', 'suggestions', 'acceptance'] })
const categories = { constraints: items(), suggestions: items(), acceptance: items() }
const edits = T.Object({
  id,
  remove: opt(T.Boolean()),
  title: opt(s()),
  goal: opt(s()),
  dependsOn: opt(T.Array(id)),
  ...categories,
  detailPatch: opt(T.Array(T.Object({
    ...item,
    op: s({ enum: ['add', 'replace', 'remove', 'move'] }),
    section,
    to: opt(section),
  }, { description: 'Use id except on add, text or ref to add/replace, to for move.' }))),
})
const params = T.Object({
  status: s({ enum: ['draft', 'ready'] }),
  baseDraft: opt(s()),
  title: opt(s()),
  goal: opt(s()),
  body: opt(s()),
  constraints: opt(lines()),
  acceptance: opt(lines()),
  open: opt(lines()),
  tasks: opt(T.Array(edits, { description: 'New: id and title. Replace named lists or use detailPatch. ref names a decision.' })),
  decisions: opt(T.Array(T.Object({
    id,
    text: opt(s({ maxLength: 4000 })),
    source: opt(s()),
    ref: opt(id),
    remove: opt(T.Boolean()),
  }), { description: 'D1 etc. Use text or ref to another decision.' })),
  sections: opt(T.Array(T.Object({
    id, title: opt(s()), body: opt(s()), refs: opt(lines()), remove: opt(T.Boolean()),
  }), { description: 'S1 etc. Use instead of body. refs name decisions. List all to reorder.' })),
})
const readParams = T.Object({
  view: opt(s({ enum: ['index', 'plan', 'task', 'section', 'decision', 'ls', 'grep', 'find'] })),
  id: opt(id),
  section: opt(section),
  path: opt(s({ description: 'Investigation root. Defaults to cwd.' })),
  pattern: opt(s({ description: 'Required glob for find or regex for grep.' })),
})
// Pi may coerce strings to booleans and numbers to strings before execute.
// Validate the request first, keeping legacy inputs out of the published schema.
const acceptedSubmit = T.Object({
  ...params.properties,
  tasks: opt(T.Array(T.Object({ ...edits.properties, baseHash: opt(s()), details: opt(T.Object(categories)) }))),
})
const acceptedRead = T.Object({ ...readParams.properties, taskId: opt(id) })
function checked<S extends TSchema>(schema: S, args: unknown): Static<S> {
  if (!Check(schema, args)) {
    const [issue] = Errors(schema, args)
    throw Error('Invalid argument ' + issue.instancePath + ' ' + issue.message)
  }
  return args
}
const prepareSubmit = (args: unknown) => checked(acceptedSubmit, args)
const prepareRead = (args: unknown) => checked(acceptedRead, args)
export const writable = (p?: Plan) => p?.status === 'planning' || p?.status === 'ready'
export const locked = (p?: Plan) => !!p && ['planning', 'ready', 'handoff', 'saved'].includes(p.status)

const preview = (line: string) => line.length <= 144 ? line : line.slice(0, 143).replace(/[\uD800-\uDBFF]$/, '') + '…'
function receipt(ctx: ExtensionContext, before: Plan, after: Plan, input: Submission) {
  const changes: string[] = []
  let omitted = 0
  const add = (line: string) => {
    if (changes.length >= 8) omitted++
    else changes.push(preview(line))
  }
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
  for (const { id } of input.decisions ?? []) {
    const old = before.decisions.find(d => d.id === id)
    const next = after.decisions.find(d => d.id === id)
    if (differs(old, next)) add(next ? id + ': ' + next.text : 'Removed decision ' + id)
  }
  for (const key of ['acceptance', 'constraints', 'open'] as const) {
    if (!differs(before[key], after[key])) continue
    const added = after[key].filter(v => !before[key].includes(v))
    add(key + ' (' + after[key].length + ')' + (added.length ? ': ' + added.join(' | ') : ''))
  }
  for (const { id } of input.tasks ?? []) {
    const old = before.tasks.find(t => t.id === id)
    const next = after.tasks.find(t => t.id === id)
    if (!differs(old, next)) continue
    if (!next) add('Removed task ' + id)
    else if (!old) {
      const counts = next.detail?.counts
      const summary = counts && sections.filter(k => counts[k]).map(k => k + ' ' + counts[k]).join(', ')
      add('Added task ' + id + ': ' + next.title + (summary ? ' (' + summary + ')' : ''))
    } else {
      if (old.title !== next.title) add(id + ' title: ' + next.title)
      if (old.goal !== next.goal) add(id + ' goal: ' + (next.goal || '(cleared)'))
      if (differs(old.dependsOn, next.dependsOn)) add(id + ' dependsOn: ' + (next.dependsOn.join(', ') || '(none)'))
      if (next.detail && old.detail?.hash !== next.detail.hash) {
        // A full replacement can repair an unreadable snapshot. It need not load the previous document.
        let prev
        try { prev = old.detail && readDocument(ctx, old.detail) }
        catch { add('Replaced details for ' + id); continue }
        const doc = readDocument(ctx, next.detail)
        for (const key of sections) {
          const prior = prev?.[key] ?? []
          if (!differs(prior, doc[key])) continue
          const changed = doc[key].filter(v => differs(prior.find(x => x.id === v.id), v))
          add(id + ' ' + key + ' (' + doc[key].length + ')' +
            (changed.length ? ': ' + changed.map(v => v.id + ' ' + v.text).join(' | ') : ''))
        }
      }
    }
  }
  for (const key of ['title', 'goal', 'body', 'sections'] as const)
    if (input[key] !== undefined && differs(before[key], after[key])) add('Updated ' + key)
  return { changes, ...(omitted ? { omitted } : {}) }
}

function result(value: unknown, uiText: string) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    details: { uiText },
  }
}

function renderResult(
  res: { content: { type: string; text?: string }[]; details?: { uiText?: string } },
  _options: unknown,
  _theme: unknown,
  ctx: { isError?: boolean },
) {
  const message = res.content.find((c) => c.type === 'text')?.text ?? ''
  const text = ctx?.isError || !res.details?.uiText ? errorZh(message) : res.details.uiText
  return new Text(sanitizeText(text), 0, 0)
}

export function attachTools(
  pi: ExtensionAPI,
  current: (ctx: ExtensionContext) => Plan | undefined,
  put: (ctx: ExtensionContext, p: Plan) => void,
  access: Permissions,
) {
  pi.events?.on?.('pi:tool-info:zh', (event) => {
    const { reply } = (event ?? {}) as { reply?: unknown }
    if (typeof reply === 'function') reply({ plan_read: '查阅方案、任务详情和项目资料', plan_submit: '更新规划草案或提交审阅' })
  })
  pi.on('tool_call', (ev, ctx) => {
    const p = current(ctx)
    const name = ev.toolName
    function block(reason: string) {
      if (ctx.hasUI) ctx.ui.notify?.(errorZh(reason), 'warning')
      return { block: true as const, reason }
    }
    if ((name === 'plan_read' && (!p || p.status === 'archived')) || (name === 'plan_submit' && !writable(p)))
      return block('Tool unavailable in this phase')
    const input = ev.input as { path?: string; view?: string } | undefined
    if (
      name === 'plan_read' &&
      input?.view &&
      ['ls', 'grep', 'find'].includes(input.view) &&
      (!writable(p) || !access.investigation(input.view))
    )
      return block(input.view + ' denied during planning')
    if (!locked(p)) return
    if (!access.tool(name)) return block('Tool denied during planning')
    if (name === 'read' && access.denied(ctx, input?.path))
      return block('Skill access denied')
    if (name === 'grep') {
      const args = ev.input as { path?: string; glob?: string }
      try {
        const glob = access.grepGlob(ctx, args?.path || '.', args?.glob)
        if (glob) args.glob = glob
      } catch (e: any) {
        return block(e instanceof TypeError ? 'Invalid search path' : e.message)
      }
    }
  })
  // Either planning tool can be the only one retained by the host.
  const prepareLoadout = ({ declared }: ToolLoadout) => ({
    hiddenDeclarations: access.hidden(declared.map((tool) => tool.name)),
  })
  pi.registerTool({
    name: 'plan_submit',
    prepareLoadout,
    label: '提交规划草案',
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      'Save key decisions promptly. Keep draft for further discussion if requested. Otherwise proactively submit ready for review ' +
      'with title, goal, Markdown body or sections and no open questions. Tasks and acceptance optional. ' +
      'Use latest baseDraft for edits, required for existing details. Merge by id, remove to delete. Body and unkeyed arrays replace. Omit unrelated fields.',
    renderCall: (args) => new Text(args.status === 'ready' ? '提交方案审阅' : '更新规划草案', 0, 0),
    renderResult,
    parameters: params,
    prepareArguments: prepareSubmit,
    async execute(_id, raw, signal, _update, ctx) {
      if (signal?.aborted) throw Error('Cancelled')
      const p = current(ctx)
      if (!p) throw Error('No active plan')
      const input = prepareSubmit(raw) as Submission
      const next = submit(ctx, p, input)
      const confirmation = receipt(ctx, p, next, input)
      put(ctx, next)
      const affected = affectedSections(p, next)
      const summary = next.status === 'ready' ? '方案已送审，请打开 /plan review 审阅' : '草案已更新'
      return result({
        ...confirmation,
        affectedSections: affected.slice(0, 8).map(ch => ({ ...ch, reason: preview(ch.reason) })),
        ...(affected.length > 8 ? { omittedSections: affected.length - 8 } : {}),
        status: next.status,
        baseDraft: next.draftId,
        revision: next.revision,
        open: next.open.length,
        tasks: next.tasks.length,
        message: next.status === 'ready' ? 'Awaiting user review via /plan review.' : 'Draft saved.',
      }, [summary, '任务 ' + next.tasks.length + ' · 未决 ' + next.open.length,
        ...affected.slice(0, 8).map((ch) => ch.id + ' 引用的决策已变更')].join('\n'))
    },
  })
  pi.registerTool({
    name: 'plan_read',
    prepareLoadout,
    label: '查阅方案',
    exposure: 'model-only',
    description:
      'Read index (default), plan, or section/decision/task by id. Task accepts section. ls/grep/find require planning permission.',
    renderCall: () => new Text('查阅方案', 0, 0),
    renderResult,
    parameters: readParams,
    prepareArguments: prepareRead,
    async execute(callId, args, signal, _onUpdate, ctx) {
      const p = current(ctx)
      const legacy = prepareRead(args).taskId
      const view = args.view ?? 'index'
      if (!p || p.status === 'archived') throw Error('No active plan')
      const fields = view === 'task' ? ['id', 'taskId', 'section'] :
        view === 'section' || view === 'decision' ? ['id'] :
        view === 'ls' ? ['path'] : view === 'grep' || view === 'find' ? ['path', 'pattern'] : []
      checkFields(args, ['view', ...fields], 'plan_read ' + view)
      if (view === 'section') {
        const ch = chapters(p).find((entry) => entry.id === args.id)
        if (!ch) throw Error('Section not found')
        const decisions = chapterDecisions(p, ch)
        return result({ ...ch, decisions, baseDraft: p.draftId },
          ['章节 ' + ch.id, ch.title, ch.body, ...decisions.map((d) => d.id + ' ' + d.text)].filter(Boolean).join('\n'))
      }
      if (view === 'decision') {
        const d = p.decisions.find((entry) => entry.id === args.id)
        if (!d) throw Error('Decision not found')
        return result({ ...d, baseDraft: p.draftId }, '决策 ' + d.id + ' · ' + d.text + (d.source ? '\n来源 ' + d.source : ''))
      }
      if (view === 'task') {
        if (args.section !== undefined && !sections.includes(args.section as Section)) throw Error('Unknown detail section')
        if (legacy !== undefined && args.id !== undefined && legacy !== args.id) throw Error('Conflicting id and taskId')
        const t = p.tasks.find((t) => t.id === (args.id ?? legacy))
        if (!t) throw Error('Task details unavailable')
        const section = args.section as Section
        return result({
          id: t.id, title: t.title, baseDraft: p.draftId,
          ...(t.goal && { goal: t.goal }),
          ...(t.dependsOn.length && { dependsOn: t.dependsOn }),
          detailText: t.detail ? readModelDetail(ctx, t.detail, section) : '',
        }, t.detail ? readDetail(ctx, t.detail, section) : '无详细条目')
      }
      if (view === 'plan' || view === 'index') {
        const index = indexOfPlan(p)
        const summary = [p.title || '新计划', p.goal,
          ...p.tasks.map((t) => t.id + ' ' + t.title), ...p.open.map((text) => '待确认 ' + text)]
        if (view === 'index') return result(index, summary.join('\n'))
        const body = markdownBody(p)
        return result({ ...index, body, decisions: p.decisions }, [...summary, body].join('\n'))
      }
      if (!writable(p) || !['ls', 'grep', 'find'].includes(view)) throw Error('Investigation unavailable')
      if (!access.investigation(view)) throw Error(view + ' denied during planning')
      const path = args.path || '.'
      if (view === 'ls') {
        const text = (await createLsTool(ctx.cwd).execute(callId, { path, limit: 100 }, signal)).content
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n')
        return result(text, '目录 · ' + path + '\n' + text)
      }
      const pattern = plain(args.pattern, 600)
      const tool = view === 'find' ? createFindTool(ctx.cwd) : createGrepTool(ctx.cwd)
      const extra = view === 'grep' ? { glob: access.grepGlob(ctx, path) } : {}
      const text = (await tool.execute(callId, { path, pattern, limit: 60, ...extra }, signal)).content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('\n')
      return result(text, (view === 'find' ? '查找文件' : '搜索内容') + ' · ' + path + '\n' + text)
    },
  })
}
