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
  replace: T.Optional(T.Array(T.Object({
    old: T.String({ minLength: 1, maxLength: MAX_BODY }),
    new: T.String({ maxLength: MAX_BODY }),
  }, strict), { minItems: 1, maxItems: 6 })),
  body: T.Optional(T.String({ minLength: 1, maxLength: MAX_BODY })),
  baseDraft: T.Optional(baseDraft),
  status,
}, { ...strict, minProperties: 1 })
const views = ['ls', 'grep', 'find'] as const
const readParams = T.Object({
  view: T.Optional(T.Enum([...views])),
  path: T.Optional(T.String()),
  pattern: T.Optional(T.String({ maxLength: 600 })),
}, strict)

function readDescription(allowed: readonly string[]) {
  const read = '{} reads plan and baseDraft.'
  if (!allowed.length) return read
  const search = allowed.filter(view => view !== 'ls').map(view => view === 'find' ? 'find (glob)' : 'grep (regex)')
  return read + ' Only investigate if needed (path defaults to cwd).' +
    (search.length ? ' Require pattern only for ' + search.join(' and ') + '.' : '')
}

// Project only the request schema. Execution always checks readParams and live permissions.
export function readDeclaration(plan: Plan | undefined, access: Permissions) {
  const allowed = writable(plan) ? views.filter(view => access.investigation(view)) : []
  const description = readDescription(allowed)
  if (!allowed.length) return { description, parameters: T.Object({}, strict) }
  const { path, pattern } = readParams.properties
  return {
    description,
    parameters: T.Object({ view: T.Optional(T.Enum(allowed)), path, ...(allowed.some(view => view !== 'ls') ? { pattern } : {}) }, strict),
  }
}

// Check raw JSON before Pi's argument coercion. Direct execution uses the same guards.
function checked<S extends TSchema>(schema: S, args: unknown): Static<S> {
  if (!Check(schema, args)) {
    const [issue] = Errors(schema, args)
    throw Error('Invalid argument ' + issue.instancePath + ' ' + issue.message)
  }
  return args
}
const patternHelp = {
  ls: 'Omit pattern for ls. Use plan_read({"view":"ls","path":"."})',
  find: 'Supply a glob pattern. Try plan_read({"view":"find","pattern":"*.ts"})',
  grep: 'Supply a regex pattern. Try plan_read({"view":"grep","pattern":"TODO"})',
}
function prepareRead(args: unknown) {
  const { view, pattern } = (args ?? {}) as { view?: unknown; pattern?: unknown }
  if ((view === 'ls' || view === 'find' || view === 'grep') && pattern !== undefined &&
      (typeof pattern !== 'string' || pattern.length > 600))
    throw Error(patternHelp[view])
  return checked(readParams, args)
}
const prepareWrite = (args: unknown) => checked(writeParams, args)

type Display = { uiText: string; source?: 'body' | 'output' }

function result(value: unknown, uiText: string, source?: Display['source']) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    details: { uiText, source },
  }
}

// Keep the full payload in content only. Older sessions store the entire display in uiText.
function renderResult(
  res: { content: { type: string; text?: string }[]; details?: Display },
  { expanded }: { expanded: boolean },
  _theme: unknown,
  ctx: { isError?: boolean },
) {
  const message = res.content.find((c) => c.type === 'text')?.text ?? ''
  const display = res.details
  if (ctx?.isError || !display) return new Text(sanitizeText(errorZh(message)), 0, 0)
  let text = display.uiText
  if (display.source === 'output') text += '\n' + message
  if (display.source === 'body') {
    try {
      text = JSON.parse(message).body || '尚未写入方案'
    } catch {
      text = '无法显示正文，请用 /plan show 查看当前方案'
    }
  }
  text = sanitizeText(text)
  if (!expanded && display.source) {
    const preview = text.slice(0, 600).split('\n', 8).join('\n').replace(/[\uD800-\uDBFF]$/, '')
    if (preview.length < text.length) text = preview + '\n… 展开查看完整结果'
  }
  return new Text(text, 0, 0)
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
        (name === 'plan_write' && !writable(p)))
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
      message: ready ? 'Await /plan review.' : 'Saved.',
    }, (ready ? '方案已送审' : '草案已更新') + ' · ' + next.title)
  }

  pi.registerTool({
    name: 'plan_write',
    label: '写入方案',
    prepareLoadout,
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      'Full Markdown body or replace (unique, nonoverlapping exact text, omit body). ' +
      'Use latest baseDraft after first write. For review include status=ready in the same call. Omit edits if unchanged.',
    parameters: writeParams,
    prepareArguments: prepareWrite,
    renderCall: (args) => new Text(args.status === 'ready' ? '提交方案审阅' : '写入方案草稿', 0, 0),
    renderResult,
    async execute(_id, args, signal, _update, ctx) {
      return save(ctx, prepareWrite(args), signal)
    },
  })
  pi.registerTool({
    name: 'plan_read',
    label: '查阅方案',
    prepareLoadout,
    exposure: 'model-only',
    description: readDescription(views),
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
        return result({ body: p.body, status: p.status, baseDraft: p.draftId }, '方案正文', 'body')
      }
      if (!writable(p) || !access.investigation(view)) throw Error(view + ' denied during planning')
      const path = root || '.'
      if (view === 'ls') {
        if (pattern?.trim()) throw Error(patternHelp.ls)
        const text = (await createLsTool(ctx.cwd).execute(callId, { path, limit: 100 }, signal)).content
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n')
        return result(text, '目录 · ' + path, 'output')
      }
      if (!pattern?.trim()) throw Error(patternHelp[view])
      const tool = view === 'find' ? createFindTool(ctx.cwd) : createGrepTool(ctx.cwd)
      const extra = view === 'grep' ? { glob: access.grepGlob(ctx, path) } : {}
      const text = (await tool.execute(callId, { path, pattern, limit: 60, ...extra }, signal)).content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('\n')
      return result(text, (view === 'find' ? '查找文件' : '搜索内容') + ' · ' + path, 'output')
    },
  })
}
