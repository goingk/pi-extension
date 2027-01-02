import { getCurrentTools } from '@earendil-works/pi-ai'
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
const id = Type.String({ minLength: 1 })
const message = Type.String({ minLength: 1 })
const strict = { additionalProperties: false }

// Rebuild from the visible transcript on every request. After compaction the
// remaining copy of a report must stand on its own, regardless of delivery order.
function reportProjection() {
  const seen = new Set<string>()
  const work = new Set<string>()
  return (text: string, automatic: boolean) => {
    const start = automatic ? text.indexOf('\n') + 1 : 0
    try {
      const data = JSON.parse(text.slice(start))
      const rows = automatic ? data : data.results ?? [data]
      if (!Array.isArray(rows)) return text
      let changed = false
      for (const row of rows) {
        const field = automatic ? 'report' : row.error !== undefined ? 'error' : 'result'
        const body = row[field]
        if (!row.id || !row.run || typeof body !== 'string') continue
        const key = JSON.stringify([row.id, row.run, row.state, row.truncated, body])
        // Versions can dwarf a short result. Only reuse a complete visible
        // match, including offline sources. Keep new warnings on the row.
        if (row.versions) {
          const snapshot = JSON.stringify([key, row.versions, row.offlineRefs])
          if (work.has(snapshot)) {
            delete row.versions
            delete row.offlineRefs
            row[field] = '[Same report and work versions as above for this id/run]'
            changed = true
            continue
          }
          work.add(snapshot)
        }
        if (body.length > 64 && seen.has(key)) {
          row[field] = '[Same report as above for this id/run]'
          changed = true
        } else if (body.length > 64) seen.add(key)
      }
      return changed ? text.slice(0, start) + JSON.stringify(data) : text
    } catch {
      return text
    }
  }
}

export default function subagents(pi: ExtensionAPI) {
  registerSource(pi, '')
  let manager: Manager | undefined
  let error = 'Subagent manager not started'
  let unsubscribe: (() => void) | undefined
  let explicit = false
  let candidate: AbortSignal | undefined
  let loadout: { hiddenTools: string[] } | undefined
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
    loadout = undefined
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
  // Pi updates hiddenTools after before_agent_start and filters declarations after projection.
  pi.on('before_agent_start', event => { loadout = event.systemPromptOptions })
  // Project only existing declarations. Do not enable tools excluded by the host or Plan.
  // Recompute on each model request, including continuations after a subtask fails.
  pi.on('context_with_system', ({ messages }, ctx) => {
    if (!manager) return
    const controls = manager.controls()
    // Omit the dispatch hint and keep the ordinary controls in place across
    // dispatch and completion. Pi still applies exclusions and Plan permissions.
    if (ctx.model && !loadout?.hiddenTools.includes('spawn_agent') &&
        getCurrentTools(messages).some(t => t.name === 'spawn_agent')) {
      pi.events?.emit?.('pi:stable-tools', {
        sessionId: ctx.sessionManager.getSessionId(), provider: ctx.model.provider, model: ctx.model.id,
        enable: () => {
          for (const name of ['wait_agent', 'followup_agent', 'stop_agent']) controls.set(name, true)
        },
      })
    }
    const canWait = !loadout?.hiddenTools.includes('wait_agent') &&
      getCurrentTools(messages).some(t => t.name === 'wait_agent')
    const hintWait = controls.get('wait_agent') === false && canWait
    const project = reportProjection()
    const roles = manager.roleChoices()
    const role = roles.length ? Type.Enum(roles.map(r => r.name), {
      description: roles.map(r => r.name + ': ' + r.description).join('\n'),
    }) : undefined
    return { messages: messages.map(m => {
      if (m.role === 'custom' && m.customType === 'pi-subagents/result' && typeof m.content === 'string')
        return { ...m, content: project(m.content, true) }
      if (m.role === 'toolResult' && (m.toolName === 'wait_agent' || m.toolName === 'spawn_agent') && !m.isError &&
          m.content.length === 1 && m.content[0].type === 'text') {
        const part = m.content[0]
        return { ...m, content: [{ ...part, text: project(part.text, false) }] }
      }
      if (m.role !== 'system' || (!m.toolsAdded && !m.toolsRemoved)) return m
      const { toolsAdded, toolsRemoved, ...rest } = m
      const keep = (t: { name: string }) => controls.get(t.name) !== false
      const added = toolsAdded?.filter(keep).map(t => {
        if (t.name !== 'spawn_agent') return t
        if (hintWait) t = { ...t, description: t.description + ' wait_agent available after dispatch.' }
        if (!('properties' in t.parameters) ||
            !t.parameters.properties || typeof t.parameters.properties !== 'object') return t
        const properties: Record<string, unknown> = { ...t.parameters.properties }
        if (role) properties.role = role
        if (!canWait) delete properties.wait
        return { ...t, parameters: { ...t.parameters, properties } }
      })
      const removed = toolsRemoved?.filter(keep)
      return { ...rest, ...(added?.length && { toolsAdded: added }), ...(removed?.length && { toolsRemoved: removed }) }
    }) }
  })
  pi.registerMessageRenderer?.('pi-subagents/result', renderReport)
  register({
    name: 'spawn_agent',
    label: '派发子任务',
    description: 'Delegate (shared cwd, no parent history). Async by default with automatic reports.',
    parameters: Type.Object(
      {
        role: Type.String({ minLength: 1, description: 'Exact configured role name.' }),
        task: Type.String({ minLength: 1, description: 'Include scope, criteria missing from refs and expected result.' }),
        refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'Copy work refs verbatim.' })),
        refsOnly: Type.Optional(Type.Boolean({ description: 'Assigned records only. Requires refs and role read.' })),
        wait: Type.Optional(Type.Boolean({ description: 'Get the report here if needed next.' })),
      },
      strict,
    ),
    async execute(_, p, signal, _onUpdate, ctx) {
      const ticket = get().spawn(p.role, p.task, p.refs, p.refsOnly)
      if (!p.wait) return output(ticket)
      // Dispatch has committed. A blocked or cancelled wait must not cause a
      // second dispatch. Honor the host's wait policy and filtered report.
      const fallback = () => output({ ...ticket, waitUnavailable: true })
      if (ticket.queuePaused || !ctx?.executeTool || loadout?.hiddenTools.includes('wait_agent') || signal?.aborted)
        return fallback()
      try {
        const { result, isError } = await ctx.executeTool('wait_agent', { ids: [ticket.id], timeout: 120000 }, { signal })
        if (isError || !result?.content.length) return fallback()
        // Only flatten the ordinary single-report envelope. A policy hook
        // may redact the whole report or attach extra warnings. The wait
        // already consumed it, so forward those visible blocks verbatim.
        const [part] = result.content
        if (result.content.length === 1 && part.type === 'text') {
          let data
          try { data = JSON.parse(part.text) } catch { /* Plain-text policy response. */ }
          const row = data?.results?.[0]
          if (data?.cancelled === true && Object.keys(data).length === 4) return fallback()
          const pending = data?.waiting?.[0]
          if (data?.timedOut === true && pending?.id === ticket.id && pending.run === ticket.run &&
              data.waiting.length === 1 && data.results?.length === 0 && Object.keys(data).length === 4)
            return output({ ...pending, persistent: ticket.persistent, timedOut: true })
          if (row?.id === ticket.id && row.run === ticket.run && row.state &&
              data.results.length === 1 && data.waiting?.length === 0 && data.timedOut === false &&
              data.cancelled === false && Object.keys(data).length === 4)
            return output({ ...row, persistent: ticket.persistent })
        }
        const receipt = output({ id: ticket.id, run: ticket.run, persistent: ticket.persistent, waitResponse: 'attached' })
        return { content: [...receipt.content, ...result.content], details: undefined }
      } catch {
        return fallback()
      }
    },
  })
  register({
    name: 'list_agents',
    label: '查看子任务',
    description:
      'List roles, limits and tasks. Pass id for full report.',
    parameters: Type.Object(
      { id: Type.Optional(id), run: Type.Optional(Type.Integer({ minimum: 1, description: 'Requires id. Default latest.' })) },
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
      'Message queued/running tasks or continue completed ones with history. Queued means pending.',
    parameters: Type.Object({ id, message }, strict),
    async execute(_, p) {
      return output(await get().send(p.id, p.message))
    },
  })
  register({
    name: 'wait_agent',
    label: '等待子任务',
    description:
      'Wait for current runs (4000 chars/report). Cancellation leaves tasks running.',
    parameters: Type.Object(
      {
        ids: Type.Array(id, { minItems: 1 }),
        mode: Type.Optional(Type.Enum(['any', 'all'] as const, { description: 'Default any.' })),
        timeout: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647, description: 'Milliseconds. Default unlimited.' })),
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
