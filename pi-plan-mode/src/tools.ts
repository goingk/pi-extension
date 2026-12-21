import { Type as T } from 'typebox'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { createGrepTool, createLsTool, createFindTool } from '@earendil-works/pi-coding-agent'
import { readDetail, type Section, plain } from './common/storage.ts'
import { type Plan, type Submission, submit, indexOfPlan, history, answers } from './model.ts'

const opt = T.Optional,
  s = T.String,
  lines = () => T.Array(s()),
  id = s({ minLength: 1, maxLength: 160 })
const item = T.Object({
  id: opt(id),
  text: opt(s()),
  ref: opt(s({ description: 'D1 或 Q<toolCallId>#1，自动跟随' })),
})
const items = () => opt(T.Array(T.Union([s(), item])))
const section = T.Union([T.Literal('constraints'), T.Literal('suggestions'), T.Literal('acceptance')])
const edits = T.Object({
  id,
  remove: opt(T.Boolean()),
  title: opt(s()),
  goal: opt(s()),
  dependsOn: opt(lines()),
  baseHash: opt(s()),
  details: opt(T.Object({ constraints: items(), suggestions: items(), acceptance: items() })),
  detailPatch: opt(
    T.Array(
      T.Object({
        ...item.properties,
        op: T.Union(['add', 'replace', 'remove', 'move'].map((k) => T.Literal(k))),
        section,
        to: opt(section),
      }),
    ),
  ),
})
const params = T.Object({
  status: T.Union([T.Literal('draft'), T.Literal('ready')]),
  baseDraft: opt(s()),
  title: opt(s()),
  goal: opt(s()),
  body: opt(s()),
  constraints: opt(lines()),
  acceptance: opt(lines()),
  open: opt(lines()),
  decisions: opt(T.Array(T.Object({ id, text: opt(s()), ref: opt(id), remove: opt(T.Boolean()) }))),
  tasks: opt(T.Array(edits)),
})
const readParams = T.Object({
  view: opt(
    T.Union([
      T.Literal('index'),
      T.Literal('plan'),
      T.Literal('task'),
      T.Literal('history'),
      T.Literal('questions'),
      T.Literal('ls'),
      T.Literal('grep'),
      T.Literal('find'),
    ]),
  ),
  taskId: opt(id),
  section: opt(section),
  path: opt(s()),
  pattern: opt(s()),
})
export const locked = (p?: Plan) => !!p && ['planning', 'ready', 'handoff', 'saved'].includes(p.status)
export const questionnaire = (pi: ExtensionAPI) => pi.getActiveTools().includes('ask_user_question')
export function result(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    details: {},
  }
}

export function attachTools(
  pi: ExtensionAPI,
  current: (ctx: ExtensionContext) => Plan | undefined,
  put: (ctx: ExtensionContext, p: Plan) => void,
  discussion: (ctx: ExtensionContext) => boolean,
) {
  pi.on('tool_call', (ev, ctx) => {
    const p = current(ctx)
    if (!locked(p)) return
    const name = ev.toolName
    if (!ev.parentToolCallId) {
      if (name === 'plan_read' || name === 'plan_submit') return
      if (
        ['read', 'grep', 'find', 'ls'].includes(name) &&
        pi.getAllTools().some((t) => t.name === name && t.sourceInfo.source === 'builtin')
      )
        return
      if (name === 'ask_user_question' && !discussion(ctx) && questionnaire(pi) && p?.status !== 'handoff')
        return
    }
    return { block: true, reason: '规划模式只允许只读调查、方案草拟和已启用的提问。请由用户选择执行或退出。' }
  })
  pi.registerTool({
    name: 'plan_submit',
    label: '提交规划草案',
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      '仅 /plan 规划阶段。按 id 合并任务、决策，未提供的字段保留。新任务填 details，修改条目使用 baseDraft 或 baseHash + detailPatch。每项需要验收细节。ready 仅送用户审批，不执行。',
    parameters: params,
    async execute(_id, raw, signal, _update, ctx) {
      if (signal?.aborted) throw Error('已取消')
      const p = current(ctx)
      if (!p) throw Error('尚未进入规划')
      const next = submit(ctx, p, raw as Submission)
      put(ctx, next)
      return result({
        status: next.status,
        baseDraft: next.draftId,
        revision: next.revision,
        open: next.open.length,
        tasks: next.tasks.length,
        message:
          next.status === 'ready'
            ? '方案与任务已就绪。请提示用户打开 /plan review，等待批准。'
            : '草案已更新。',
      })
    },
  })
  pi.registerTool({
    name: 'plan_read',
    label: '查阅方案',
    exposure: 'model-only',
    description:
      '默认读取分支方案索引。plan 查看正文，task + taskId 主动读取详情，可选 section。questions 列出回答引用编号。规划时 ls/grep/find 可只读调查。',
    parameters: readParams,
    async execute(callId, args, signal, _onUpdate, ctx) {
      const p = current(ctx)
      const view = args.view ?? 'index'
      if (view === 'history')
        return result(history(ctx).map((a) => ({ title: a.title, revision: a.revision, planId: a.planId })))
      if (!p || p.status === 'archived') throw Error('当前没有活动方案')
      if (view === 'questions') return result(Object.keys(answers(ctx)))
      if (view === 'task') {
        const t = p.tasks.find((t) => t.id === args.taskId)
        if (!t?.detail) throw Error('该任务没有可用的详情')
        return result(readDetail(ctx, t.detail, args.section as Section))
      }
      if (view === 'plan') return result({ ...indexOfPlan(p), body: p.body, decisions: p.decisions })
      if (view === 'index') return result(indexOfPlan(p))
      if (!locked(p)) throw Error('项目调查仅在规划阶段可用')
      const path = args.path || '.'
      if (view === 'ls')
        return result(
          (await createLsTool(ctx.cwd).execute(callId, { path, limit: 100 }, signal)).content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join('\n'),
        )
      const pattern = plain(args.pattern, 600)
      const tool = view === 'find' ? createFindTool(ctx.cwd) : createGrepTool(ctx.cwd)
      return result(
        (await tool.execute(callId, { path, pattern, limit: 60 }, signal)).content
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n'),
      )
    },
  })
}
