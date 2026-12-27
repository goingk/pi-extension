import { Type as T } from 'typebox'
import type { ExtensionAPI, ExtensionContext, ToolLoadout } from '@earendil-works/pi-coding-agent'
import { createGrepTool, createLsTool, createFindTool } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { sanitizeText } from './ui-text.ts'
import { errorZh } from './zh.ts'
import { readModelDetail, readDetail, type Section, plain } from './common/storage.ts'
import {
  type Plan,
  type Submission,
  submit,
  indexOfPlan,
  chapters,
  chapterDecisions,
  markdownBody,
  affectedSections,
} from './model.ts'

import type { Permissions } from './permissions.ts'

const opt = T.Optional,
  s = T.String,
  lines = () => T.Array(s()),
  id = s({ minLength: 1, maxLength: 160 })
const item = T.Object({
  id: opt(id),
  text: opt(s()),
  ref: opt(s({ description: 'Live decision ID, e.g. D1. Use instead of text.' })),
})
const items = () => opt(T.Array(T.Union([s(), item])))
const section = T.Union([T.Literal('constraints'), T.Literal('suggestions'), T.Literal('acceptance')])
const edits = T.Object({
  id,
  remove: opt(T.Boolean()),
  title: opt(s()),
  goal: opt(s()),
  dependsOn: opt(T.Array(id, { description: 'Prerequisite task IDs. No cycles.' })),
  baseHash: opt(s({ description: 'Current task detail hash.' })),
  details: opt(T.Object({ constraints: items(), suggestions: items(), acceptance: items() }, {
    description: 'Create or replace all details. Each item is a string or has text or ref.',
  })),
  detailPatch: opt(
    T.Array(
      T.Object({
        ...item.properties,
        op: T.Union(['add', 'replace', 'remove', 'move'].map((k) => T.Literal(k))),
        section,
        to: opt(section),
      }, { description: 'Existing details only. Add/replace needs text or ref. Except add, supply item id. Move needs to.' }),
    ),
  ),
})
const params = T.Object({
  status: T.Union([T.Literal('draft'), T.Literal('ready')]),
  baseDraft: opt(s({ description: 'Current draft ID. Stale versions reject the batch. Re-read before retrying.' })),
  title: opt(s()),
  goal: opt(s()),
  body: opt(s({ description: 'Replace all sections with Markdown. Omit sections.' })),
  sections: opt(
    T.Array(T.Object({ id, title: opt(s()), body: opt(s()), refs: opt(lines()), remove: opt(T.Boolean()) }), {
      description: 'S1 etc. Supply title, Markdown body or decision IDs in refs. List all surviving IDs to reorder.',
    }),
  ),
  constraints: opt(lines()),
  acceptance: opt(lines()),
  open: opt(lines()),
  decisions: opt(
    T.Array(T.Object({
      id,
      text: opt(s({ maxLength: 4000, description: 'Preserve internal spacing and line breaks.' })),
      source: opt(s()),
      ref: opt(id),
      remove: opt(T.Boolean()),
    }), {
      description: 'D1 etc. Set standalone text or link another decision via ref. Optional source records provenance.',
    }),
  ),
  tasks: opt(T.Array(edits, {
    description: 'New tasks need a title. Use details or detailPatch. Changing existing details requires baseDraft or baseHash.',
  })),
})
const readParams = T.Object({
  view: opt(
    T.Union([
      T.Literal('index'),
      T.Literal('plan'),
      T.Literal('task'),
      T.Literal('section'),
      T.Literal('decision'),
      T.Literal('ls'),
      T.Literal('grep'),
      T.Literal('find'),
    ]),
  ),
  id: opt(id),
  taskId: opt(id),
  section: opt(section),
  path: opt(s({ description: 'Investigation root. Defaults to cwd.' })),
  pattern: opt(s({ description: 'Required glob for find or regex for grep.' })),
})
export const writable = (p?: Plan) => p?.status === 'planning' || p?.status === 'ready'
export const locked = (p?: Plan) => !!p && ['planning', 'ready', 'handoff', 'saved'].includes(p.status)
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
      'Save key decisions promptly. Keep draft if the user wants further discussion. Otherwise proactively submit ready when the plan is actionable. ' +
      'ready requests review only and requires title, goal, body or sections, tasks, global and per-task acceptance, open: []. ' +
      'Merge decisions, sections and tasks by id. Omit to keep, remove to delete. Other arrays replace.',
    renderCall: (args) => new Text(args.status === 'ready' ? '提交方案审阅' : '更新规划草案', 0, 0),
    renderResult,
    parameters: params,
    async execute(_id, raw, signal, _update, ctx) {
      if (signal?.aborted) throw Error('Cancelled')
      const p = current(ctx)
      if (!p) throw Error('No active plan')
      const next = submit(ctx, p, raw as Submission)
      put(ctx, next)
      const affected = affectedSections(p, next)
      const summary = next.status === 'ready' ? '方案已送审，请打开 /plan review 审阅' : '草案已更新'
      return result({
        affectedSections: affected,
        status: next.status,
        baseDraft: next.draftId,
        revision: next.revision,
        open: next.open.length,
        tasks: next.tasks.length,
        message: next.status === 'ready' ? 'Awaiting user review via /plan review.' : 'Draft saved.',
      }, [summary, '任务 ' + next.tasks.length + ' · 未决 ' + next.open.length,
        ...affected.map((ch) => ch.id + ' 引用的决策已变更')].join('\n'))
    },
  })
  pi.registerTool({
    name: 'plan_read',
    prepareLoadout,
    label: '查阅方案',
    exposure: 'model-only',
    description:
      'Read index with baseDraft (default), full plan, section or decision by id, or task by taskId with optional detail section. During planning, ls, grep and find require permission.',
    renderCall: () => new Text('查阅方案', 0, 0),
    renderResult,
    parameters: readParams,
    async execute(callId, args, signal, _onUpdate, ctx) {
      const p = current(ctx)
      const view = args.view ?? 'index'
      if (!p || p.status === 'archived') throw Error('No active plan')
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
        const t = p.tasks.find((t) => t.id === args.taskId)
        if (!t?.detail) throw Error('Task details unavailable')
        const section = args.section as Section
        return result(readModelDetail(ctx, t.detail, section), readDetail(ctx, t.detail, section))
      }
      if (view === 'plan' || view === 'index') {
        const index = indexOfPlan(p)
        const summary = ['方案 v' + p.revision + ' · ' + (p.title || '新计划'), p.goal,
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
