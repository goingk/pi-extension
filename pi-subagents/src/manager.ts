import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { defaultSettings, initConfig, readRoles, readSettings, writeSettings } from './config.ts'
import { current, openStore, reason, type Round, type State, type Task } from './store.ts'
import { expandWork, type Participant, type Resolved } from './work-refs.ts'
import { handoff } from './handoff.ts'
import type { Role, Runner, RunnerOptions, Settings, TaskView } from './contracts.ts'

const refType = 'pi-subagents/owner-v1'
const recoverable = (r: Round) => ['stopped', 'paused', 'interrupted', 'blocked', 'failed'].includes(r.state)
const open = (r: Round) => ['running', 'stopping', 'queued'].includes(r.state)
const view = (task: Task, { messages, order, notice, version, ...r } = current(task)): TaskView =>
  ({ ...r, ...(task.refsOnly && { refsOnly: true }) })
const ticket = (r: Round) => ({ id: r.id, run: r.run, state: r.state })
const reportLimit = 4000
const clip = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
const brief = (text: string) => text.length > 160 ? clip(text, 159) + '…' : text
function preview(r: Round) {
  const text = r.error ?? r.result
  const truncated = text !== undefined && text.length > reportLimit
  const body = truncated ? clip(text, reportLimit) : text
  return {
    ...ticket(r),
    role: r.role,
    ...(r.refs ? { versions: r.versions, offlineRefs: r.offlineRefs } : {}),
    ...(r.workWarning && { workWarning: r.workWarning }),
    ...(r.error !== undefined && { error: body }),
    ...(r.error === undefined && r.result !== undefined && { result: body }),
    ...(truncated && { truncated: true }),
  }
}
const message = (text: string) => ({ id: randomUUID(), text, state: 'queued' as const })
const key = (m: Round['messages'][number]) => '[message ' + m.id + ']\n' + m.text
const valid = (text: string) => {
  if (!text.trim()) throw new Error('Empty message')
  return text
}
interface Options {
  pi: ExtensionAPI
  ctx: ExtensionContext
  agentDir: string
  create: (options: RunnerOptions) => Promise<Runner>
  forget?: (id: string) => void
  update: () => void
  warn: (error: string) => void
}
const versions = (items: Resolved[]): Record<string, string> =>
  Object.fromEntries(items.map((item) => [item.ref, item.version]))
const offline = (items: Resolved[]) => items.filter((item) => item.offline).map((item) => item.ref)

interface Live {
  blocked?: string
  target?: Record<string, string>
  updates?: Map<string, { changed: Resolved[]; removed: string[] }>
  controller: AbortController
  runner?: Runner
  intent?: 'pause' | 'stop'
  done?: Promise<void>
  accepting: boolean
}

export class Manager {
  private opts: Options
  private parent: string
  private file?: string
  private root: string
  private store: ReturnType<typeof openStore>
  private visible = new Set<string>()
  private active = new Map<string, Live>()
  private reserved = new Map<Round, number>()
  private inFlight = new Set<Round>()
  private listeners = new Set<() => void>()
  private order = 0
  private config?: Settings
  private issue?: string
  private timer?: NodeJS.Timeout
  private notice?: NodeJS.Timeout
  private closed = false
  private switching = false
  private fault?: string
  private unsubscribe: (() => void)[] = []

  constructor(opts: Options) {
    this.opts = opts
    this.root = join(opts.agentDir, 'subagents')
    initConfig(this.root)
    const sm = opts.ctx.sessionManager
    this.parent = sm.getSessionId()
    this.file = sm.getSessionFile()
    this.store = openStore(this.root, this.parent, this.file)
    try {
      for (const task of this.store.tasks) {
        const r = current(task)
        this.order = Math.max(this.order, r.order)
        if (r.state === 'stopping') this.finish(r, 'stopped')
        if (r.state === 'running') r.state = 'interrupted'
      }
      this.discover()
      this.reload()
      this.save()
      this.unsubscribe = [
        opts.pi.events?.on?.('work:participants', (e: any) => {
          if (!this.matches(e?.sessionId) || typeof e.reply !== 'function') return
          const rows: Participant[] = []
          for (const t of this.items()) {
            for (const r of t.rounds) {
              if (!r.refs?.includes(e.ref)) continue
              rows.push({ ...ticket(r), role: r.role, result: r.result, versions: { ...r.versions } })
            }
          }
          e.reply(rows)
        }),
        opts.pi.events?.on?.('work:changed', (e: any) => {
          if (!this.matches(e?.sessionId) || !Array.isArray(e.refs)) return
          for (const t of this.items()) {
            const r = current(t)
            const job = this.active.get(t.id)
            if (!job?.target || job.intent || job.blocked) continue
            if (e.refs.some((ref: string) => Object.hasOwn(job.target!, ref))) this.revise(t, r, job)
          }
        }),
      ]
      this.timer = setInterval(() => {
        if (this.reload()) this.refreshQueue()
      }, 1000)
      this.timer.unref()
      queueMicrotask(() => {
        if (!this.closed) {
          this.refreshQueue()
          this.changed()
        }
      })
    } catch (error) {
      this.store.close()
      throw error
    }
  }
  private matches(sessionId: string) {
    return (
      !this.closed &&
      !this.switching &&
      sessionId === this.parent &&
      this.opts.ctx.sessionManager.getSessionId() === sessionId
    )
  }
  private revise(t: Task, r: Round, job: Live) {
    let items: Resolved[]
    try {
      items = expandWork(this.opts.ctx, t.refs!)
    } catch (error) {
      job.blocked = reason(error)
      job.accepting = false
      job.controller.abort()
      void job.runner?.abort().catch((e) => this.opts.warn(reason(e)))
      return
    }
    const updates = (job.updates ??= new Map())
    const prior = job.target!
    const next = versions(items)
    const changed = items.filter((item) => prior[item.ref] !== item.version)
    const removed = Object.keys(prior).filter((ref) => !next[ref])
    if (!changed.length && !removed.length) return
    const id = randomUUID()
    updates.set(id, { changed, removed })
    job.target = next
    if (!job.accepting || !job.runner) return
    const text = '[message ' + id + ']\nWork revision\n' + handoff(changed, r.tools!, removed)
    // Only a child history acknowledgement advances the delivered version.
    void job.runner.steer(text).catch(() => {
      if (this.active.get(t.id) === job && updates.has(id))
        this.opts.warn(t.id + '#' + r.run + ' 修订未送达，请核对工作引用')
    })
  }
  private acknowledge(r: Round, job: Live, received: (id: string) => boolean) {
    for (const [id, { changed, removed }] of job.updates ?? []) {
      if (!received(id)) continue
      const sources = new Set(r.offlineRefs)
      for (const ref of removed) {
        delete r.versions![ref]
        sources.delete(ref)
      }
      for (const item of changed) {
        r.versions![item.ref] = item.version
        if (item.offline) sources.add(item.ref)
        else sources.delete(item.ref)
      }
      r.refs = Object.keys(r.versions!)
      r.offlineRefs = [...sources]
      job.updates!.delete(id)
    }
  }
  private discover() {
    this.visible.clear()
    this.inFlight.clear()
    const received = new Set<string>()
    for (const e of this.opts.ctx.sessionManager.getBranch()) {
      if (e.type === 'custom_message' && e.customType === 'pi-subagents/result' && Array.isArray(e.details))
        for (const item of e.details) received.add(item?.id + '#' + item?.run)
      if (e.type === 'custom' && e.customType === refType) {
        const ref = e.data as { parent?: string; id?: string } | undefined
        if (ref?.parent === this.parent && ref.id) this.visible.add(ref.id)
      }
    }
    for (const t of this.items()) {
      const r = current(t)
      for (const round of t.rounds)
        if (round.notice === 'pending' && received.has(round.id + '#' + round.run)) round.notice = 'sent'
      if (r.state !== 'paused' && r.state !== 'interrupted') continue
      if (Object.keys(t.effects ?? {}).length) {
        this.finish(r, 'blocked', 'Check interrupted operations before resuming ' + Object.values(t.effects!).join(', '))
        continue
      }
      r.state = 'queued'
      r.notice = undefined
      r.error = undefined
      for (const m of r.messages) if (m.state === 'sent') m.state = 'queued'
    }
  }
  private items() {
    return this.store.tasks.filter((t) => this.visible.has(t.id))
  }
  private get(id: string) {
    const t = this.items().find((t) => t.id === id)
    if (!t) throw new Error('No task in this branch with ID ' + id)
    return t
  }
  private save() {
    try {
      this.store.save()
    } catch (error) {
      this.fault = 'Task save failed. Check disk and reload ' + reason(error)
      this.opts.warn(this.fault)
      throw error
    }
  }
  private changed() {
    if (this.closed || this.switching) return
    this.opts.update()
    for (const notify of [...this.listeners]) notify()
    if (this.pending().length && !this.notice && !this.once) {
      this.notice = setTimeout(() => {
        this.notice = undefined
        this.flush()
      }, 120)
    }
  }
  private commit() {
    this.save()
    this.changed()
  }
  private check() {
    if (this.fault) throw new Error(this.fault)
    if (this.closed || this.switching) throw new Error('Session switching')
  }
  private reload() {
    try {
      const next = readSettings(this.root)
      const changed = !!this.issue || JSON.stringify(next) !== JSON.stringify(this.config)
      this.config = next
      this.issue = undefined
      return changed
    } catch (error) {
      const issue = reason(error)
      if (this.issue !== issue) this.opts.warn(issue)
      this.issue = issue
      return false
    }
  }
  settings(): Settings {
    return structuredClone(this.config ?? defaultSettings())
  }
  configure(value: Settings) {
    this.check()
    writeSettings(this.root, value)
    this.schedule()
    this.changed()
  }
  controls() {
    const rounds = this.items().map(current)
    return new Map([
      // Once every report is collected, list_agents still provides history.
      ['wait_agent', rounds.some(r => open(r) || r.notice === 'pending')],
      ['followup_agent', rounds.some(r => ['queued', 'running', 'completed'].includes(r.state))],
      ['stop_agent', rounds.some(r => ['queued', 'running', 'paused', 'interrupted'].includes(r.state))],
      ['resume_agent', rounds.some(recoverable)],
    ])
  }
  roleChoices() {
    return readRoles(this.root).roles.map(({ name, description }) => ({ name, description: brief(description) }))
  }
  roles() {
    return this.roleChoices().map(r => r.name)
  }
  private role(name: string, refsOnly = false): Role {
    const { roles, errors } = readRoles(this.root)
    const role = roles.find((r) => r.name === name)
    if (!role) throw new Error(['Unknown or invalid role ' + name, ...errors].join('\n'))
    if (refsOnly && !role.tools.includes('read')) throw Error('refsOnly requires a role with read')
    return role
  }
  list() {
    return this.items().map((t) => view(t))
  }
  inspect(id?: string, run?: number) {
    if (!id) {
      if (run !== undefined) throw new Error('Run requires task ID')
      const { roles, errors } = readRoles(this.root)
      return {
        roles: roles.map(({ name, description, tools, model, thinking }) => ({
          name,
          description,
          tools,
          model,
          thinking,
        })),
        errors: [...errors, ...(this.issue ? [this.issue] : [])],
        persistent: !!this.file,
        concurrency: this.settings().concurrency,
        tasks: this.items().map(task => {
          const r = current(task)
          return {
            ...ticket(r),
            role: r.role,
            ...(task.refsOnly && { refsOnly: true }),
            task: brief(r.task),
            ...(r.error && { error: brief(r.error) }),
            ...(r.workWarning && { workWarning: brief(r.workWarning) }),
          }
        }),
      }
    }
    const t = this.get(id)
    const r = run === undefined ? current(t) : t.rounds[run - 1]
    if (!r) throw new Error('Run not found')
    return { ...view(t, r), version: r.version, messages: r.messages.map(({ id, state }) => ({ id, state })) }
  }
  private enqueue(t: Task, text?: string) {
    const time = Date.now()
    const r: Round = {
      id: t.id,
      role: t.role,
      task: t.task,
      state: 'queued',
      run: t.rounds.length + 1,
      createdAt: time,
      updatedAt: time,
      order: ++this.order,
      ...(t.refs ? { refs: [...(t.rounds.at(-1)?.refs ?? t.refs)] } : {}),
      messages: text ? [message(text)] : [],
    }
    t.rounds.push(r)
    return r
  }
  spawn(name: string, text: string, refs: string[] = [], refsOnly = false) {
    this.check()
    this.role(name, refsOnly)
    const id = randomUUID()
    const t: Task = { id, role: name, task: valid(text), rounds: [] }
    const items = expandWork(this.opts.ctx, refs)
    if (refsOnly && !items.length) throw Error('refsOnly requires nonempty refs')
    if (refsOnly) t.refsOnly = true
    if (items.length) t.refs = [...new Set(refs)]
    const r = this.enqueue(t)
    if (items.length) r.refs = items.map((item) => item.ref)
    this.opts.pi.appendEntry(refType, { parent: this.parent, id })
    this.visible.add(id)
    this.store.tasks.push(t)
    this.commit()
    this.schedule()
    return { ...ticket(r), persistent: !!this.file, ...(!this.config && { queuePaused: true }) }
  }
  async send(id: string, text: string) {
    this.check()
    valid(text)
    const t = this.get(id)
    let r = current(t)
    if (r.state === 'completed') r = this.enqueue(t)
    if (r.state !== 'queued' && r.state !== 'running')
      throw new Error('Message rejected in state ' + r.state)
    const m: Round['messages'][number] = message(text)
    r.messages.push(m)
    r.updatedAt = Date.now()
    this.commit()
    const job = this.active.get(id)
    if (job?.accepting && job.runner) {
      m.state = 'sent'
      this.save()
      try {
        await job.runner.steer(key(m))
      } catch {
        if (m.state === 'sent' && this.active.get(id) === job) {
          m.state = 'queued'
          this.save()
        }
      }
    }
    this.schedule()
    const dest = t.rounds.find((round) => round.messages.includes(m)) ?? r
    return { ...ticket(dest), messageId: m.id, delivery: m.state }
  }
  async resume(id: string, text?: string) {
    this.check()
    const t = this.get(id)
    const old = current(t)
    if (!recoverable(old)) throw Error('Cannot resume in state ' + old.state)
    this.role(t.role, t.refsOnly)
    const r = this.enqueue(t, text === undefined ? undefined : valid(text))
    t.effects = {}
    if (old.state === 'blocked' || old.state === 'interrupted') {
      const carried = old.messages.filter((m) => m.state !== 'delivered')
      for (const m of carried) m.state = 'unused'
      r.messages.unshift(...carried.map((m) => ({ ...m, state: 'queued' as const })))
      if (old.notice === 'pending') old.notice = 'silent'
    }
    this.commit()
    this.schedule()
    return ticket(r)
  }
  private finish(r: Round, state: State, error?: string) {
    r.state = state
    r.updatedAt = r.endedAt = Date.now()
    r.activity = undefined
    r.error = error
    r.notice = state === 'stopped' ? 'silent' : 'pending'
    for (const m of r.messages) if (m.state !== 'delivered') m.state = 'unused'
  }
  private refreshQueue() {
    try {
      this.schedule()
    } catch (error) {
      this.opts.warn(reason(error))
    }
  }
  private schedule() {
    if (this.closed || this.switching || this.fault) return
    const dirty = this.reload()
    if (!this.config) return
    const { total, roles } = this.config.concurrency
    const caps = new Map(Object.entries(roles).map(([role, limit]) => [role.toLowerCase(), limit]))
    const items = this.items()
    const counts = new Map<string, number>()
    for (const t of items) if (this.active.has(t.id)) counts.set(t.role, (counts.get(t.role) ?? 0) + 1)
    const queue = items
      .filter((t) => current(t).state === 'queued')
      .sort((a, b) => current(a).order - current(b).order)
    for (const t of queue) {
      if (this.active.size >= total) break
      const used = counts.get(t.role) ?? 0
      if (used >= (caps.get(t.role.toLowerCase()) ?? total)) continue
      const r = current(t)
      let role: Role
      try {
        role = this.role(t.role, t.refsOnly)
        if (t.refs) r.refs = expandWork(this.opts.ctx, t.refs).map((item) => item.ref)
      } catch (e) {
        this.finish(r, 'blocked', reason(e))
        this.commit()
        continue
      }
      const job: Live = { controller: new AbortController(), accepting: false }
      r.state = 'running'
      r.startedAt ??= Date.now()
      r.updatedAt = Date.now()
      r.tools = t.refsOnly ? ['read'] : role.tools
      r.version = createHash('sha256').update(JSON.stringify(role)).digest('hex')
      this.save()
      this.active.set(t.id, job)
      counts.set(t.role, used + 1)
      job.done = Promise.resolve()
        .then(() => this.execute(t, r, job, role))
        .catch((e) => this.opts.warn(reason(e)))
      this.changed()
    }
    if (dirty) this.changed()
  }
  private async execute(t: Task, r: Round, job: Live, role: Role) {
    const { pi, ctx, agentDir, create } = this.opts
    const live = () => this.active.get(t.id) === job && current(t) === r
    let result: string | undefined
    let outcome: State = 'completed'
    let error: string | undefined
    let pending: string[] = []
    try {
      if (job.intent) return
      const runner = await create({
        role,
        refsOnly: t.refsOnly,
        pi,
        ctx,
        agentDir,
        cwd: ctx.cwd,
        dir: join(this.store.dir, 'sessions'),
        parentFile: this.file,
        childFile: t.childFile,
        childId: t.childId,
        currentWork: t.refs ? ref => {
          if (!live() || !job.accepting || !this.matches(this.parent) || !r.versions?.[ref] ||
              r.versions[ref] !== job.target?.[ref]) return
          const owned = ctx.sessionManager.getBranch().some(entry => {
            if (entry.type !== 'custom' || entry.customType !== refType) return false
            const owner = entry.data as { parent?: string; id?: string } | undefined
            return owner?.parent === this.parent && owner.id === t.id
          })
          if (!owned) return
          // Recompute reachability from the assigned roots, not from the requested ref.
          const item = expandWork(ctx, t.refs!).find(item => item.ref === ref)
          if (item?.version === r.versions[ref]) return item
        } : undefined,
        signal: job.controller.signal,
        onActivity: (text) => {
          if (live() && !job.intent) {
            r.activity = text.slice(0, 300)
            r.updatedAt = Date.now()
            this.opts.update()
          }
        },
        onTool: (id, name, start) => {
          if (!live() || ['read', 'grep', 'ls', 'find'].includes(name)) return
          t.effects ??= {}
          if (start) t.effects[id] = name
          else if (!job.intent) delete t.effects[id]
          this.save()
        },
        onDelivered: (text) => {
          if (!live()) return
          this.acknowledge(r, job, (id) => text.includes('[message ' + id + ']'))
          for (const m of r.messages)
            if (m.state === 'sent' && text.includes('[message ' + m.id + ']')) m.state = 'delivered'
          this.save()
        },
      })
      job.runner = runner
      if (job.intent) return
      let index = ''
      if (t.refs) {
        try {
          const items = expandWork(ctx, t.refs)
          r.versions = versions(items)
          job.target = { ...r.versions }
          r.workWarning = undefined
          r.refs = Object.keys(r.versions)
          r.offlineRefs = offline(items)
          index = handoff(items, role.tools)
        } catch (e) {
          job.blocked = reason(e)
          return
        }
      }
      const existing = !!t.childId
      t.childFile = runner.file
      t.childId = runner.id
      r.model = runner.model
      r.thinking = runner.thinking
      if (existing)
        for (const m of r.messages) {
          if (m.state === 'queued' && runner.hasMessage?.(m.id)) m.state = 'delivered'
        }
      const extra = r.messages.filter((m) => m.state === 'queued')
      for (const m of extra) m.state = 'sent'
      this.save()
      const followup =
        existing &&
        r.run > 1 &&
        t.rounds[r.run - 2].state === 'completed' &&
        extra.length &&
        extra.length === r.messages.length
      const recovery = t.refsOnly
        ? 'Resume from history and the current work index only. Report missing evidence.'
        : 'Check history, files and prior effects before resuming. Avoid repeats. Report unverifiable effects.'
      const base = !existing ? t.task : followup ? '' : recovery + '\nOriginal task: ' + t.task
      job.accepting = true
      result = await runner.run([base, index, ...extra.map(key)].filter(Boolean).join('\n\n'))
      job.accepting = false
      pending = runner.pending()
      if (runner.hasMessage) this.acknowledge(r, job, (id) => runner.hasMessage!(id))
    } catch (e: any) {
      error = reason(e)
      outcome = e?.name === 'AbortError' ? 'interrupted' : job.runner ? 'failed' : 'blocked'
    } finally {
      job.accepting = false
      try {
        await job.runner?.dispose()
      } catch (e) {
        this.opts.warn(reason(e))
      }
      if (live()) {
        this.active.delete(t.id)
        if (job.updates?.size && job.intent !== 'pause') {
          r.workWarning = 'Undelivered revisions. Verify current refs ' + Object.keys(job.target!).join(', ')
          this.opts.warn(r.id + '#' + r.run + '\n' + r.workWarning)
        }
        if (job.intent === 'stop') this.finish(r, 'stopped')
        else if (job.blocked) this.finish(r, 'blocked', job.blocked)
        else if (job.intent === 'pause' || outcome === 'interrupted') {
          r.state = job.intent ? 'paused' : 'interrupted'
          r.activity = undefined
          r.error = error
          r.updatedAt = Date.now()
          if (!job.intent) r.notice = 'pending'
        } else {
          if (outcome === 'completed') {
            for (const m of r.messages) {
              if (m.state === 'sent') m.state = pending.some((p) => p.includes(m.id)) ? 'queued' : 'delivered'
            }
            r.result = result
            const late = r.messages.filter((m) => m.state === 'queued')
            if (late.length) {
              r.messages = r.messages.filter((m) => m.state !== 'queued')
              this.enqueue(t).messages = late
            }
          }
          this.finish(r, outcome, error)
        }
        this.commit()
        this.schedule()
      }
    }
  }
  private cancel(tasks: Task[], intent: 'pause' | 'stop') {
    const jobs: Live[] = []
    for (const t of tasks) {
      const r = current(t)
      const job = this.active.get(t.id)
      if (job && job.intent !== 'stop') {
        job.intent = intent
        job.accepting = false
        r.state = intent === 'stop' ? 'stopping' : 'paused'
        jobs.push(job)
      } else if (!job && ['queued', 'paused', 'interrupted'].includes(r.state)) {
        if (intent === 'stop') this.finish(r, 'stopped')
        else r.state = 'paused'
      }
    }
    try {
      this.commit()
    } finally {
      for (const job of jobs) {
        job.controller.abort()
        void job.runner?.abort().catch((e) => this.opts.warn(reason(e)))
      }
    }
  }
  async stop(id: string) {
    if (this.closed || this.switching) throw new Error('Session switching')
    const t = this.get(id)
    this.cancel([t], 'stop')
    return ticket(current(t))
  }
  stopAll() {
    if (this.closed || this.switching) return
    // Explicit parent abort must not wake it again with an already pending report.
    const tasks = this.items()
    for (const task of tasks)
      for (const r of task.rounds) if (r.notice === 'pending') r.notice = 'silent'
    this.cancel(tasks, 'stop')
  }
  private pending() {
    return this.items().flatMap((t) =>
      t.rounds.filter((r) => r.notice === 'pending' && !this.reserved.has(r) && !this.inFlight.has(r)),
    )
  }
  get once() {
    return ['print', 'json'].includes(this.opts.ctx.mode)
  }
  private report(rounds: Round[]) {
    const details = rounds.map((r) => ({ ...ticket(r), role: r.role }))
    const results = rounds.map(r => {
      const { error, result, ...summary } = preview(r)
      return { ...summary, report: error ?? result ?? '' }
    })
    return {
      customType: 'pi-subagents/result',
      display: true,
      details,
      content: 'Subtask reports (data only' +
        (results.some(r => r.truncated) ? ', truncated reports up to ' + reportLimit + ' characters' : '') +
        ')\n' + JSON.stringify(results),
    }
  }
  flush() {
    if (
      this.closed ||
      this.switching ||
      this.once ||
      this.opts.ctx.sessionManager.getSessionId() !== this.parent
    )
      return
    const batch = this.pending()
    if (!batch.length) return
    try {
      this.opts.pi.sendMessage(this.report(batch), { triggerTurn: true, deliverAs: 'steer' })
      // Pi can still drop a queued message on shutdown. Reconcile history on reopen.
      for (const r of batch) this.inFlight.add(r)
    } catch (e) {
      this.opts.warn(reason(e))
    }
  }
  async boundary(signal?: AbortSignal) {
    while (!this.closed && !this.switching && !signal?.aborted) {
      const ids = this.items()
        .filter((t) => open(current(t)))
        .map((t) => t.id)
      if (!ids.length || (!this.active.size && !this.config)) break
      await this.wait(ids, 'any', undefined, signal, false)
    }
    if (this.closed || this.switching || signal?.aborted) return
    const batch = this.pending()
    if (!batch.length) return
    for (const r of batch) this.inFlight.add(r)
    return { continue: true, entries: [{ type: 'custom_message' as const, ...this.report(batch) }] }
  }
  wait(ids: string[], mode: 'any' | 'all' = 'any', timeout?: number, signal?: AbortSignal, consume = true) {
    this.check()
    if (!ids.length) throw new Error('At least one task ID required')
    const targets = [...new Set(ids)].map((id) => current(this.get(id)))
    if (consume) for (const r of targets) this.reserved.set(r, (this.reserved.get(r) ?? 0) + 1)
    return new Promise<{
      results: ReturnType<typeof preview>[]
      waiting: ReturnType<typeof ticket>[]
      timedOut: boolean
      cancelled: boolean
    }>((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const cancel = () => settle(false, true)
      const check = () => settle(false, this.closed || this.switching || !!signal?.aborted)
      const settle = (timedOut: boolean, cancelled: boolean) => {
        const done = targets.filter((r) => !open(r))
        if (!timedOut && !cancelled && done.length < (mode === 'all' ? targets.length : 1)) return
        this.listeners.delete(check)
        if (consume)
          for (const r of targets) {
            const n = this.reserved.get(r)! - 1
            if (n) this.reserved.set(r, n)
            else this.reserved.delete(r)
          }
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (consume && !cancelled && done.some((r) => r.notice === 'pending')) {
          for (const r of done) if (r.notice === 'pending') r.notice = 'read'
          this.save()
        }
        if (cancelled && consume && !this.closed && !this.switching) queueMicrotask(() => this.changed())
        resolve({ results: done.map(preview), waiting: targets.filter(open).map(ticket), timedOut, cancelled })
      }
      this.listeners.add(check)
      signal?.addEventListener('abort', cancel, { once: true })
      if (timeout !== undefined) timer = setTimeout(() => settle(true, false), timeout)
      check()
    })
  }
  private async pause() {
    clearTimeout(this.notice)
    this.notice = undefined
    for (const notify of [...this.listeners]) notify()
    try {
      this.cancel(this.items(), 'pause')
    } finally {
      await Promise.all([...this.active.values()].map((j) => j.done))
    }
  }
  async tree() {
    this.switching = true
    await this.pause()
    this.discover()
    this.switching = false
    this.commit()
    this.schedule()
  }
  async close() {
    if (this.closed) return
    this.closed = true
    for (const off of this.unsubscribe) off?.()
    clearInterval(this.timer)
    try {
      await this.pause()
      if (!this.file) for (const t of this.store.tasks) if (t.childId) this.opts.forget?.(t.childId)
    } finally {
      this.store.close()
    }
  }
}
