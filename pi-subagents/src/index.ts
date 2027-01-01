import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { matchesKey, Key } from '@earendil-works/pi-tui'
import { Type } from 'typebox'
import { registerSource } from './work-refs.ts'
import { Manager } from './manager.ts'
import { createRunner, forgetSession } from './runner.ts'
import { localize } from './zh.ts'
import { createUI, renderTool, renderReport, toolInfo } from './ui.ts'
import { reason } from './store.ts'

function output<T>(details: T) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details }
}
const id = Type.String({ minLength: 1, description: 'Subtask ID.' })
const message = Type.String({ minLength: 1, description: 'Follow-up instructions.' })
const strict = { additionalProperties: false }

export default function subagents(pi: ExtensionAPI) {
  registerSource(pi, '')
  let manager: Manager | undefined
  let error = 'Subagent manager not started'
  let unsubscribe: (() => void) | undefined
  let explicit = false
  let candidate: AbortSignal | undefined
  const get = () => {
    if (!manager) throw new Error(error)
    return manager
  }
  const ui = createUI(pi, {
    list: () => get().list(),
    roles: () => get().roles(),
    settings: () => get().settings(),
    configure: (s) => get().configure(s),
    send: (id, text) => get().send(id, text),
    stop: (id) => get().stop(id),
    resume: (id, text) => get().resume(id, text),
  })
  function notify(ctx: ExtensionContext, text: string) {
    if (ctx.hasUI) ctx.ui.notify('pi-subagents · ' + localize(text), 'warning')
    else console.error('pi-subagents · ' + localize(text))
  }
  pi.on('session_start', async (_, ctx) => {
    try {
      const instance: Manager = new Manager({
        pi,
        ctx,
        agentDir: getAgentDir(),
        create: createRunner,
        forget: forgetSession,
        update: () => {
          if (manager === instance && ctx.mode === 'tui') ui.refresh(ctx)
        },
        warn: (text) => notify(ctx, text),
      })
      manager = instance
      if (ctx.mode === 'tui') {
        if (!ctx.sessionManager.getSessionFile()) notify(ctx, '临时会话中的任务只保留到本次会话结束')
        unsubscribe = ctx.ui.onTerminalInput((data): undefined => {
          // Raw input precedes the TUI dispatch. Require the same run to actually abort.
          if (ui.isOpen() || !matchesKey(data, Key.escape) || !ctx.signal || ctx.signal.aborted) return
          const signal = ctx.signal
          candidate = signal
          const confirm = () => {
            if (candidate === signal && manager === instance) explicit = true
          }
          signal.addEventListener('abort', confirm, { once: true })
          setTimeout(() => {
            signal.removeEventListener('abort', confirm)
            if (candidate === signal) candidate = undefined
          }, 150).unref()
        })
      }
    } catch (e) {
      error = reason(e)
      notify(ctx, error)
    }
  })
  pi.on('agent_before_settle', async (event, ctx) => {
    if (manager?.once && event.outcome === 'completed' && !event.continue)
      return await manager.boundary(ctx.signal)
  })
  pi.on('agent_settled', (event) => {
    if (event.aborted && explicit) manager?.stopAll()
    explicit = false
    candidate = undefined
  })
  pi.on('session_tree', async () => {
    await manager?.tree()
  })
  pi.on('session_shutdown', async (_, ctx) => {
    const old = manager
    manager = undefined
    unsubscribe?.()
    unsubscribe = undefined
    explicit = false
    candidate = undefined
    if (ctx.mode === 'tui') ui.clear(ctx)
    await old?.close()
  })
  const descriptions = new Map<string, string>()
  const register: ExtensionAPI['registerTool'] = (tool) => {
    descriptions.set(tool.name, tool.description)
    pi.registerTool({ ...tool, ...renderTool(tool.name) })
  }
  pi.events?.on?.('pi:tool-info:zh', (event: any) => {
    if (typeof event?.reply !== 'function') return
    const tools = pi.getAllTools?.()
    const entries = Object.entries(toolInfo).filter(([name]) => {
      const matches = tools?.filter(tool => tool.name === name)
      return !tools?.length || (matches?.length === 1 && matches[0].description === descriptions.get(name))
    })
    event.reply(Object.fromEntries(entries))
  })
  // Project only existing declarations. Do not enable tools excluded by the host or Plan.
  // Recompute on each model request, including continuations after a subtask fails.
  pi.on('context_with_system', ({ messages }) => {
    if (!manager) return
    const showResume = manager.hasRecoverable()
    const roles = manager.roleChoices()
    const role = roles.length ? Type.Enum(roles.map(r => r.name), {
      description: roles.map(r => r.name + ': ' + r.description).join('\n'),
    }) : undefined
    return { messages: messages.map(m => {
      if (m.role !== 'system' || (!m.toolsAdded && !m.toolsRemoved)) return m
      const { toolsAdded, toolsRemoved, ...rest } = m
      const keep = (t: { name: string }) => showResume || t.name !== 'resume_agent'
      const added = toolsAdded?.filter(keep).map(t => {
        if (t.name !== 'spawn_agent' || !role || !('properties' in t.parameters) ||
            !t.parameters.properties || typeof t.parameters.properties !== 'object') return t
        return { ...t, parameters: { ...t.parameters, properties: { ...t.parameters.properties, role } } }
      })
      const removed = toolsRemoved?.filter(keep)
      return { ...rest, ...(added?.length && { toolsAdded: added }), ...(removed?.length && { toolsRemoved: removed }) }
    }) }
  })
  pi.registerMessageRenderer?.('pi-subagents/result', renderReport)
  register({
    name: 'spawn_agent',
    label: '派发子任务',
    description: 'Start a role asynchronously. It shares the working directory but has no parent history. Returns id and run. Reports arrive automatically.',
    parameters: Type.Object(
      {
        role: Type.String({ minLength: 1, description: 'Exact configured role name.' }),
        task: Type.String({ minLength: 1, description: 'Self-contained task, context and expected result.' }),
        refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'Work references copied unchanged for versioned handoff.' })),
      },
      strict,
    ),
    async execute(_, p) {
      return output(get().spawn(p.role, p.task, p.refs))
    },
  })
  register({
    name: 'list_agents',
    label: '查看子任务',
    description:
      'List role and task summaries with limits, or get a full report by id and optional run.',
    parameters: Type.Object(
      { id: Type.Optional(id), run: Type.Optional(Type.Integer({ minimum: 1, description: 'Run number for id. Defaults to latest.' })) },
      strict,
    ),
    async execute(_, p) {
      return output(get().inspect(p.id, p.run))
    },
  })
  register({
    name: 'followup_agent',
    label: '补充子任务',
    description:
      'Add instructions to a queued or running task, or continue a completed task with its history. Queued does not mean processed.',
    parameters: Type.Object({ id, message }, strict),
    async execute(_, p) {
      return output(await get().send(p.id, p.message))
    },
  })
  register({
    name: 'wait_agent',
    label: '等待子任务',
    description:
      'Wait for current runs. Reports over 4000 characters are truncated. Cancelling the wait leaves tasks running.',
    parameters: Type.Object(
      {
        ids: Type.Array(id, { minItems: 1, description: 'Subtasks to wait for.' }),
        mode: Type.Optional(Type.Union([Type.Literal('any'), Type.Literal('all')], { description: 'Return after any (default) or all finish.' })),
        timeout: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647, description: 'Wait limit in milliseconds. Omit for no limit.' })),
      },
      strict,
    ),
    async execute(_, p, signal) {
      return output(await get().wait(p.ids, p.mode, p.timeout, signal))
    },
  })
  register({
    name: 'stop_agent',
    label: '停止子任务',
    description: 'Stop until explicitly resumed.',
    parameters: Type.Object({ id }, strict),
    async execute(_, p) {
      return output(await get().stop(p.id))
    },
  })
  register({
    name: 'resume_agent',
    label: '恢复子任务',
    description:
      'Recover a stopped, paused, interrupted, blocked or failed task only. Check blockers and prior effects first.',
    parameters: Type.Object({ id, message: Type.Optional(message) }, strict),
    async execute(_, p) {
      return output(await get().resume(p.id, p.message))
    },
  })
}
