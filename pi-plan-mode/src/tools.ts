import { Type as T, type Static, type TSchema } from 'typebox'
import { Check, Errors } from 'typebox/value'
import type { ExtensionAPI, ExtensionContext, ToolLoadout } from '@earendil-works/pi-coding-agent'
import { createGrepTool, createLsTool, createFindTool } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { sanitizeText } from './ui-text.ts'
import { errorZh } from './zh.ts'
import { locked, MAX_BODY, updateDraft, writable, type Plan } from './model.ts'
import type { Permissions } from './permissions.ts'

const strict = { additionalProperties: false }
const status = T.Optional(T.Enum(['draft', 'ready']))
const baseDraft = T.String({ minLength: 1 })
const writeParams = T.Object({
  body: T.Optional(T.String({ minLength: 1, maxLength: MAX_BODY })),
  baseDraft: T.Optional(baseDraft),
  status,
}, { ...strict, minProperties: 1 })
const editParams = T.Object({
  oldText: T.String({ minLength: 1 }),
  newText: T.String(),
  baseDraft,
  status,
}, strict)
const readParams = T.Object({
  view: T.Optional(T.Enum(['ls', 'grep', 'find'])),
  path: T.Optional(T.String({ description: 'Investigation root. Defaults to cwd.' })),
  pattern: T.Optional(T.String({ description: 'Required glob for find or regex for grep.', maxLength: 600 })),
}, strict)

// Check raw JSON before Pi's argument coercion. Direct execution uses the same guards.
function checked<S extends TSchema>(schema: S, args: unknown): Static<S> {
  if (!Check(schema, args)) {
    const [issue] = Errors(schema, args)
    throw Error('Invalid argument ' + issue.instancePath + ' ' + issue.message)
  }
  return args
}
const prepareRead = (args: unknown) => checked(readParams, args)
const prepareEdit = (args: unknown) => checked(editParams, args)
const prepareWrite = (args: unknown) => checked(writeParams, args)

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
    if (typeof reply === 'function') reply({
      plan_read: '查阅方案正文和项目资料',
      plan_write: '写入 Markdown 方案或提交审阅',
      plan_edit: '局部修改 Markdown 方案或提交审阅',
    })
  })
  pi.on('tool_call', (ev, ctx) => {
    const p = current(ctx)
    const name = ev.toolName
    function block(reason: string) {
      if (ctx.hasUI) ctx.ui.notify?.(errorZh(reason), 'warning')
      return { block: true as const, reason }
    }
    if ((name === 'plan_read' && (!p || p.status === 'archived')) ||
        ((name === 'plan_write' || name === 'plan_edit') && !writable(p)))
      return block('Tool unavailable in this phase')
    const input = ev.input as { path?: string; view?: string } | undefined
    if (name === 'plan_read' && input?.view && ['ls', 'grep', 'find'].includes(input.view) &&
        (!writable(p) || !access.investigation(input.view)))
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
  // Any planning tool might be the only one retained by the host.
  const prepareLoadout = ({ declared }: ToolLoadout) => ({
    hiddenDeclarations: access.hidden(declared.map((tool) => tool.name)),
  })

  function save(ctx: ExtensionContext, input: Parameters<typeof updateDraft>[1], signal?: AbortSignal) {
    if (signal?.aborted) throw Error('Cancelled')
    const p = current(ctx)
    if (!p) throw Error('No active plan')
    const next = updateDraft(p, input)
    put(ctx, next)
    const ready = next.status === 'ready'
    return result({
      status: next.status,
      baseDraft: next.draftId,
      message: ready ? 'Awaiting user review via /plan review.' : 'Draft saved.',
    }, (ready ? '方案已送审' : '草案已更新') + ' · ' + next.title)
  }

  pi.registerTool({
    name: 'plan_write',
    label: '写入方案',
    prepareLoadout,
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      'Write the full Markdown plan. Use the latest baseDraft after the first write. ' +
      'Default draft for discussion. Set status to ready for user review once questions are resolved. ' +
      'Omit body only to submit an existing draft unchanged.',
    parameters: writeParams,
    prepareArguments: prepareWrite,
    renderCall: (args) => new Text(args.status === 'ready' ? '提交方案审阅' : '写入方案草稿', 0, 0),
    renderResult,
    async execute(_id, args, signal, _update, ctx) {
      return save(ctx, prepareWrite(args), signal)
    },
  })
  pi.registerTool({
    name: 'plan_edit',
    label: '修改方案',
    prepareLoadout,
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      'Replace one unique, exact passage of the Markdown plan. Empty newText deletes it. ' +
      'Use baseDraft from the latest write, edit or read. Default draft, ready submits for user review.',
    parameters: editParams,
    prepareArguments: prepareEdit,
    renderCall: (args) => new Text(args.status === 'ready' ? '修改并提交方案审阅' : '局部修改方案', 0, 0),
    renderResult,
    async execute(_id, args, signal, _update, ctx) {
      return save(ctx, prepareEdit(args), signal)
    },
  })
  pi.registerTool({
    name: 'plan_read',
    label: '查阅方案',
    prepareLoadout,
    exposure: 'model-only',
    description: 'Use {} for the Markdown plan and baseDraft. Optional ls, grep and find views require planning permission.',
    parameters: readParams,
    prepareArguments: prepareRead,
    renderCall: () => new Text('查阅方案', 0, 0),
    renderResult,
    async execute(callId, raw, signal, _onUpdate, ctx) {
      const p = current(ctx)
      if (!p || p.status === 'archived') throw Error('No active plan')
      const { view, path: root, pattern } = prepareRead(raw)
      if (!view) {
        if (root !== undefined || pattern !== undefined) throw Error('Use {} to read the plan')
        return result({ body: p.body, status: p.status, baseDraft: p.draftId }, p.body || '尚未写入方案')
      }
      if (!writable(p) || !access.investigation(view)) throw Error(view + ' denied during planning')
      const path = root || '.'
      if (view === 'ls') {
        if (pattern !== undefined) throw Error('ls does not accept a pattern')
        const text = (await createLsTool(ctx.cwd).execute(callId, { path, limit: 100 }, signal)).content
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n')
        return result(text, '目录 · ' + path + '\n' + text)
      }
      if (!pattern?.trim()) throw Error('Supply a search pattern')
      const tool = view === 'find' ? createFindTool(ctx.cwd) : createGrepTool(ctx.cwd)
      const extra = view === 'grep' ? { glob: access.grepGlob(ctx, path) } : {}
      const text = (await tool.execute(callId, { path, pattern, limit: 60, ...extra }, signal)).content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('\n')
      return result(text, (view === 'find' ? '查找文件' : '搜索内容') + ' · ' + path + '\n' + text)
    },
  })
}
