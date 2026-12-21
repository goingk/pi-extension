import type { ExtensionAPI, ExtensionContext as Ctx } from '@earendil-works/pi-coding-agent'
import { Type as T } from 'typebox'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import {
  agentHome,
  changedSections,
  detailPath,
  digest,
  loadState,
  plain,
  saveState,
  readDocument,
  publish,
  storeDir,
  type TaskSpec,
  type DetailIndex,
} from './common/storage.ts'

type Work = TaskSpec & { status: string; agentId?: string; scopeRevision?: number }
type Job = {
  task: Work
  listId: string
  goal: string
  constraints: string[]
  parents: Work[]
  blockedReason?: string
  waiting?: boolean
}
type Bridge = {
  get(ctx: Ctx, id: string): Job | undefined
  bind(ctx: Ctx, id: string, agentId: string): unknown
  report(ctx: Ctx, id: string, agentId: string, ok: boolean, summary: string): unknown
}
type Ticket = {
  session: string
  listId: string
  id: string
  agent: string
  revision: string
  indexes: Record<string, DetailIndex | undefined>
  scope: string
  anchor?: string
}
const indexes = (j: Job) => Object.fromEntries([j.task, ...j.parents].map((t) => [t.id, t.detail]))
const ticketKey = (id: string) => 'pw:delegation:' + id
const sid = (ctx: Ctx) => ctx.sessionManager.getSessionId()
const scope = (job: Job) =>
  [
    '# 任务范围',
    job.goal,
    ...job.constraints,
    ...[...job.parents, job.task].map((t) => [t.id, t.title, t.goal].filter(Boolean).join(' · ')),
  ].join('\n\n')
const version = (job: Job) =>
  digest(
    JSON.stringify([
      job.listId,
      job.goal,
      job.constraints,
      ...[job.task, ...job.parents].map((t) => [
        t.id,
        t.title,
        t.goal,
        t.detail?.hash,
        t.dependsOn,
        t.scopeRevision,
      ]),
    ]),
  ).slice(0, 16)
function fileInfo(c: Ctx, t: Work) {
  if (!t.detail) return { id: t.id }
  readDocument(c, t.detail)
  return { id: t.id, version: t.detail.revision, counts: t.detail.counts, path: detailPath(c, t.detail) }
}
export function taskPrompt(c: Ctx, j: Job, review: boolean) {
  return [
    review ? '只读审查本任务及验证证据。' : '仅执行本任务。遵循项目规则。不要扩展已批准的目标。',
    '以下为本次任务的范围。详情可按需用 read 读取。不要输出整份详情。报告中注明本次依据的版本标识。',
    JSON.stringify({
      version: version(j),
      globalGoal: j.goal,
      globalConstraints: j.constraints,
      task: { ...fileInfo(c, j.task), title: j.task.title, goal: j.task.goal },
      parentIndexes: j.parents.map((t) => fileInfo(c, t)),
    }),
  ].join('\n')
}
function rpc(pi: ExtensionAPI, cmd: string, payload: object = {}, timeout = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID(),
      channel = 'subagents:rpc:' + cmd
    const off = pi.events.on(channel + ':reply:' + requestId, (reply: any) => {
      clearTimeout(timer)
      off()
      if (reply?.success) resolve(reply.data)
      else reject(Error(reply?.error || '委派失败'))
    })
    const timer = setTimeout(() => {
      off()
      reject(Error('pi-subagents 未响应。请检查 /agents 中的状态后再试。'))
    }, timeout)
    pi.events.emit(channel, { ...payload, requestId })
  })
}
const models = {
  WorkflowReviewer: 'openai-codex/gpt-6.2-sol',
  WorkflowExecutor: 'opencode-go/deepseek-v4.1-flash',
}
function ensureRole(name: string) {
  let role = ''
  try {
    role = readFileSync(join(agentHome(), 'agents', name + '.md'), 'utf8')
  } catch {}
  if (!/^prompt_mode:\s*replace\s*$/m.test(role) || !/^inherit_context:\s*false\s*$/m.test(role))
    throw Error('未找到独立上下文角色 ' + name + '，请核对 Pi 用户目录 agents')
}
export function registerDelegation(pi: ExtensionAPI, bridge: Bridge) {
  let current: Ctx | undefined,
    closed = false
  const tracked = new Map<string, Ticket>()
  const warn = (text: string) => current?.hasUI && current.ui.notify(text, 'warning')
  function valid(c: Ctx, t: Ticket) {
    if (t.session !== sid(c) || (t.anchor && !c.sessionManager.getBranch().some((e) => e.id === t.anchor)))
      return
    const saved = loadState<Ticket>(c, ticketKey(t.agent)),
      job = bridge.get(c, t.id)
    if (saved?.agent === t.agent && job?.listId === t.listId && job.task.agentId === t.agent) return job
  }
  function finish(agent: any) {
    const c = current
    if (!c || closed || !agent?.id || agent.parentAgentId || agent.workflowId) return
    const ticket = tracked.get(agent.id)
    if (!ticket) return
    tracked.delete(agent.id)
    const job = valid(c, ticket)
    if (!job) return
    const latest = version(job)
    const ok = agent.status === 'completed' && ticket.revision === latest
    const changed = latest !== ticket.revision
    const summary = changed
      ? '约束已更新，原执行结果需按当前版本复验。'
      : '任务返回 ' + agent.status + ' · 版本 ' + latest + '。请检查执行结果并独立验收。'
    bridge.report(c, ticket.id, ticket.agent, ok, summary)
  }
  pi.on('session_start', (_e, c) => {
    current = c
    closed = false
  })
  pi.on('session_tree', (ev, c) => {
    current = c
    // Moving back above an active branch must not rebind the same agent in another branch.
    if (ev.oldLeafId)
      for (const ticket of tracked.values()) {
        const branch = c.sessionManager.getBranch(ev.oldLeafId)
        if (
          branch.some((e) => e.type === 'custom' && e.customType === ticketKey(ticket.agent)) &&
          (!ticket.anchor || branch.some((e) => e.id === ticket.anchor))
        )
          ticket.anchor = ev.oldLeafId
      }
  })
  pi.on('session_shutdown', () => {
    closed = true
    tracked.clear()
    current = undefined
  })
  pi.events.on('subagents:completed', finish)
  pi.events.on('subagents:failed', finish)
  pi.events.on('pw:todo:changed', async (ev: any) => {
    const c = ev.ctx as Ctx
    for (const ticket of tracked.values()) {
      if (ev.listId && ev.listId !== ticket.listId) continue
      if (
        ticket.id !== ev.task.id ||
        ticket.session !== sid(c) ||
        (ticket.anchor && !c.sessionManager.getBranch().some((e) => e.id === ticket.anchor))
      )
        continue
      const job = valid(c, ticket)
      if (!job || job.task.status === 'cancelled') {
        if (loadState<Ticket>(c, ticketKey(ticket.agent))) {
          try {
            await rpc(pi, 'stop', { agentId: ticket.agent }, 8000)
          } catch {
            warn('原任务已取消，请核实执行者状态')
          }
          tracked.delete(ticket.agent)
        }
        continue
      }
      try {
        const change = (t: Work) => {
          const old = ticket.indexes[t.id]
          return { ...fileInfo(c, t), previous: old?.revision, changed: changedSections(c, old, t.detail) }
        }
        const snapshot = scope(job),
          hash = digest(snapshot)
        let scopePath: string | undefined
        if (ticket.scope !== hash) {
          const dir = storeDir(sid(c))
          publish(dir, hash + '.md', snapshot)
          scopePath = join(dir, hash + '.md')
        }
        const message =
          (job.waiting ? '前置任务需要复验，请暂停依赖它的工作并报告阻塞。' : '') +
          '目标版本已更新，旧结果需复验。若有 scopePath 请读取最新目标和全局要求。按需读取详情并报告所依据的版本标识。' +
          JSON.stringify({
            version: version(job),
            task: change(job.task),
            parents: job.parents.map(change),
            scopePath,
          })
        await rpc(pi, 'steer', { agentId: ticket.agent, message })
        if (valid(c, ticket) && version(valid(c, ticket)!) === version(job)) {
          ticket.indexes = indexes(job)
          ticket.scope = hash
        }
        // A queued message is not evidence that the new requirements were processed.
      } catch {
        warn('任务 ' + ticket.id + ' 更新通知未确认，保留待复验状态')
      }
    }
  })
  pi.registerTool({
    name: 'todo_delegate',
    label: '委派待办',
    exposure: 'model-only',
    executionMode: 'sequential',
    description:
      '通过 pi-subagents 将一个可执行任务委派给独立 Executor 或 Reviewer。只交接摘要、全局要求和本任务详情入口。等待报告后另行验收。',
    parameters: T.Object({
      id: T.String(),
      role: T.Optional(T.Union([T.Literal('executor'), T.Literal('reviewer')])),
    }),
    async execute(_id, args, signal, _update, c) {
      current = c
      const id = plain(args.id, 160),
        isReview = args.role === 'reviewer',
        type = isReview ? 'WorkflowReviewer' : 'WorkflowExecutor'
      let locked = false
      pi.events.emit('pw:plan:lock', {
        block: () => {
          locked = true
        },
      })
      if (locked) throw Error('规划中不能启动执行者')
      ensureRole(type)
      const job = bridge.get(c, id)
      if (
        !job ||
        job.blockedReason ||
        job.task.agentId ||
        ['blocked', 'completed', 'cancelled'].includes(job.task.status)
      )
        throw Error(job?.blockedReason || '该任务不可委派，请查看依赖、状态或已有执行者')
      const stamp = c.sessionManager.getLeafId()
      const prompt = taskPrompt(c, job, isReview)
      const { agents } = await rpc(pi, 'list')
      const live = agents.filter((a: any) => ['running', 'queued', 'starting'].includes(a.status))
      if (live.filter((a: any) => a.type === type || a.type === type.slice(8)).length >= (isReview ? 1 : 3))
        throw Error('执行者并发数已达上限')
      if (closed || c.sessionManager.getLeafId() !== stamp || signal?.aborted)
        throw Error('任务已变化或委派已取消')
      const { id: agent } = await rpc(
        pi,
        'spawn',
        {
          type,
          prompt,
          options: {
            description: id + ' · ' + job.task.title,
            inheritContext: false,
            isolated: true,
            isBackground: true,
            model: models[type],
            thinkingLevel: isReview ? 'high' : 'max',
          },
        },
        15000,
      )
      try {
        if (
          !agent ||
          closed ||
          signal?.aborted ||
          !bridge.get(c, id) ||
          version(bridge.get(c, id)!) !== version(job)
        )
          throw Error('委派期间目标已变化')
        const ticket = {
          session: sid(c),
          listId: job.listId,
          id,
          agent,
          revision: version(job),
          indexes: indexes(job),
          scope: digest(scope(job)),
        }
        bridge.bind(c, id, agent)
        saveState(pi, c, ticketKey(agent), ticket)
        tracked.set(agent, ticket)
      } catch (e) {
        if (agent) await rpc(pi, 'stop', { agentId: agent }, 8000).catch(() => {})
        throw e
      }
      // A very short run may have finished before the spawn reply.
      const info = await rpc(pi, 'get', { agentId: agent })
        .then((data) => data?.agent)
        .catch(() => undefined)
      if (info?.id && ['completed', 'error', 'stopped', 'aborted'].includes(info.status)) finish(info)
      return {
        content: [
          {
            type: 'text',
            text: '已委派 ' + id + ' · ' + type + ' · ' + agent + '。等待报告，验收通过后再标记完成。',
          },
        ],
        details: { id, agentId: agent, type },
      }
    },
  })
  return (ctx: Ctx, agentId: string) => {
    const saved = loadState<Ticket>(ctx, ticketKey(agentId))
    if (!saved) return false
    const trackedTicket = tracked.get(agentId)
    return !trackedTicket || !valid(ctx, trackedTicket)
  }
}
