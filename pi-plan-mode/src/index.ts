import type {
  ExtensionAPI,
  ExtensionContext as Ctx,
  ExtensionCommandContext as Cmd,
} from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { loadState, saveState } from './common/storage.ts'
import { type Plan, PLAN, begin, history, revise, updateDraft, checkBody, locked, writable } from './model.ts'
import { permissions, type Permissions } from './permissions.ts'
import { errorZh } from './zh.ts'
import { attachTools, readDeclaration } from './tools.ts'
import { review, updatePanel, type ReviewAction } from './ui.ts'

const HISTORY = 'pw:mode:v2'
const sid = (c: Ctx) => c.sessionManager.getSessionId()
const cursor = (c: Ctx) => sid(c) + '/' + c.sessionManager.getLeafId()
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
const phase = {
  planning: '只读规划',
  ready: '等待审批',
  saved: '已批准 · 未启动',
  running: '已请求执行',
  archived: '已归档',
  handoff: '等待交接',
}
function current(c: Ctx) {
  const p = loadState<Plan>(c, PLAN)
  if (p && p.owner !== sid(c)) {
    p.owner = sid(c)
    p.handoff = undefined
    if (p.status === 'handoff') p.status = 'saved'
  }
  return p
}
function notify(ctx: Ctx, text: string, level: 'info' | 'warning' | 'error' = 'info') {
  if (ctx.hasUI) ctx.ui.notify(text, level)
  else if (ctx.mode === 'print') process.stderr.write(clean(text) + '\n')
}
function panel(ctx: Ctx, p: Plan | undefined, access: Permissions) {
  const label = p?.status === 'planning' && access.extended() ? '规划 · 自定义工具' : p ? phase[p.status] : ''
  if (!ctx.hasUI) return
  ctx.ui.setStatus('pw-plan', locked(p) ? '◆ ' + label : undefined)
  if (ctx.mode !== 'tui') return
  if (!p || !locked(p)) {
    updatePanel(ctx, 'plan', [])
    return
  }
  updatePanel(ctx, 'plan', [
    label,
    clean(p.title || '新计划'),
    p.status === 'ready' ? '/plan review  审阅与批准' : '/plan  操作菜单',
  ])
}
const digest = (body: string) => createHash('sha256').update(body, 'utf16le').digest('hex')
const startAction = 'Start approved plan.'
const guard = 'Get reapproval before changing goals, constraints or acceptance criteria.\n'
const started = 'Implement the approved plan. ' + guard
const restored = 'Previously started plan. Do not restart it. ' + guard
const reread = ' Read the current draft with plan_read({}) before revising.'
const reuse = 'Use the last full plan_write body. If missing or incomplete, call plan_read({}). If unavailable, pause and notify the user.'

// Persist a self-contained fallback. A partial document could silently omit a constraint.
function launchNote(body: string | undefined, launching: boolean) {
  const prefix = launching ? started : restored
  if (body && body.length <= 2700) return prefix + body
  const read = launching ? 'Read the full plan via plan_read({}) before implementing.'
    : 'Before further work, read the full plan with plan_read({}).'
  return prefix + read + ' If unavailable, pause and notify the user.'
}
const planningNote = 'Planning only. Discuss and draft a plan for review. Confirm key trade-offs and acceptance criteria as needed. Skip file searches for self-contained requests. Delegate only read-only research. Implementation tools may be hidden until launch. Do not implement until the user approves and starts the plan.'

function contextNote(c: Ctx, p: Plan | undefined, launching = false) {
  const message = c.sessionManager.buildSessionProjection().messages
    .findLast((m: any) => m.role === 'custom' && m.customType === HISTORY) as any
  const token =
    !p || p.status === 'archived'
      ? 'off'
      : [p.planId, writable(p) ? 'planning' : p.status, p.revision, p.approvalId, p.manualDraft].join(':') +
        (writable(p) && p.revisionDraft ? ':' + p.revisionDraft : '')
  if (message?.details?.token === token || (!message && token === 'off')) return
  let revisionDraft: string | undefined
  let content = 'Planning ended. Do not auto-resume prior work.'
  if (p && p.status !== 'archived') {
    if (p.status === 'running') content = launchNote(p.body, launching)
    else if (writable(p)) {
      content = planningNote
      if (p.manualDraft === p.draftId)
        content += ' The user edited the plan. Call plan_read({}) first and preserve edits.'
      else if (p.body && p.draftId === p.revisionDraft) {
        revisionDraft = p.draftId
        content += reread
      }
    }
    else content = 'Approved and saved. Await user start before implementing or delegating.'
  }
  const bodyHash = p && (revisionDraft || (launching && p.status === 'running' && p.body.length > reuse.length))
    ? digest(p.body) : undefined
  return { customType: HISTORY, display: false, details: { token, bodyHash, revisionDraft }, content }
}

export default function planMode(pi: ExtensionAPI) {
  let busy = false
  let pendingLaunch: string | undefined
  let queuedPhase: string | undefined
  // On the tested Go endpoint a new tool set invalidates the cached prompt
  // prefix. Keep ordinary actions stable only for an approved implementation.
  let implementing: string | undefined
  pi.events?.on?.('pi:stable-tools', event => {
    const req = event as { sessionId?: string; provider?: string; model?: string; enable?: () => void } | undefined
    if (implementing && req?.sessionId === implementing && req.provider === 'opencode-go' &&
        req.model === 'deepseek-v4.1-flash' && typeof req.enable === 'function') req.enable()
  })
  const actionType = 'pw:plan:action:v2'
  // Pi sends custom messages to the model even when display is false. Retired
  // planning and launch instructions must not run in a newly unrestricted session.
  pi.on('context', ({ messages }, ctx) => {
    const filtered = messages.filter((m, i) => {
      if (m.role !== 'custom') return true
      if (m.customType === 'pw:mode:v1' || m.customType === 'pw:plan:action') return false
      // The UI action triggers a turn. Omit it only when the full launch instruction follows.
      if (m.customType !== actionType || m.content !== startAction) return true
      const next = messages[i + 1]
      return !(next?.role === 'custom' && next.customType === HISTORY &&
        typeof next.content === 'string' && next.content.startsWith(started))
    })
    // An overflow retry can skip before_agent_start and run before Pi flushes
    // the queued note. Only bridge that gap in the actual session projection.
    if (queuedPhase) {
      const p = current(ctx)
      const note = contextNote(ctx, p)
      if (note?.details.token !== queuedPhase) queuedPhase = undefined
      else if (!filtered.some(m => m.role === 'custom' && m.customType === HISTORY &&
        (m.details as { token?: string } | undefined)?.token === queuedPhase)) {
        const content = p?.status === 'running' ? launchNote(undefined, false) : note.content
        filtered.push({ role: 'custom', customType: HISTORY, content, display: false, timestamp: Date.now() })
        return { messages: filtered }
      }
    }
    if (filtered.length !== messages.length) return { messages: filtered }
  })
  pi.on('context_with_system', ({ messages }, ctx) => {
    // Recheck the actual visible transcript after compaction or a branch switch.
    // Only reuse a successful, complete write identical to this approval.
    let last: { id: string; body: string; saved: boolean } | undefined
    let projected: typeof messages | undefined
    let read: ReturnType<typeof readDeclaration> | undefined
    for (const [i, m] of messages.entries()) {
      if (m.role === 'system' && m.toolsAdded?.some(t => t.name === 'plan_read')) {
        const declaration = read ??= readDeclaration(current(ctx), access)
        projected ??= messages.slice()
        projected[i] = { ...m, toolsAdded: m.toolsAdded.map(t => t.name === 'plan_read' ? { ...t, ...declaration } : t) }
      } else if (m.role === 'assistant') {
        for (const part of m.content) {
          if (part.type !== 'toolCall' || part.name !== 'plan_write') continue
          // A body echoed alongside replace is the input snapshot, never a full write.
          if (part.arguments?.replace !== undefined) last = undefined
          else if (typeof part.arguments?.body === 'string')
            last = { id: part.id, body: part.arguments.body, saved: false }
        }
      } else if (m.role === 'toolResult' && m.toolName === 'plan_write' && last?.id === m.toolCallId) {
        last.saved = !m.isError
      } else if (m.role === 'custom' && m.customType === HISTORY && last?.saved) {
        // Use the receipt captured at this point in history, never a later draft id.
        const details = m.details as { bodyHash?: string; revisionDraft?: string } | undefined
        if (!details?.bodyHash || digest(last.body) !== details.bodyHash) continue
        if (m.content === planningNote + reread && details.revisionDraft) {
          const content = planningNote + ' Revise the last full plan_write body with baseDraft ' +
            JSON.stringify(details.revisionDraft) + '.'
          projected ??= messages.slice()
          projected[i] = { ...m, content }
        } else if (m.content === launchNote(last.body, true)) {
          projected ??= messages.slice()
          projected[i] = { ...m, content: started + reuse }
        }
      }
    }
    if (projected) return { messages: projected }
  })
  pi.registerMessageRenderer?.<{ label: string }>(actionType, (message) => new Text(message.details?.label ?? '规划操作', 0, 0))
  function request(content: string, label: string) {
    if (!pi.registerMessageRenderer) return pi.sendUserMessage(content)
    pi.sendMessage({ customType: actionType, content, display: true, details: { label } }, { triggerTurn: true })
  }
  const access = permissions(pi)
  function refresh(c: Ctx, p?: Plan) {
    implementing = p?.status === 'running' && p.approved ? sid(c) : undefined
    access.refresh(c, locked(p), !!p && p.status !== 'archived', writable(p))
  }
  function refreshView(c: Ctx, p?: Plan) {
    refresh(c, p)
    try {
      panel(c, p, access)
    } catch {
      // An unavailable terminal widget must not turn a committed write into a failed call.
    }
  }
  function put(c: Ctx, p: Plan) {
    pendingLaunch = undefined
    p.owner = sid(c)
    saveState(pi, c, PLAN, p)
    refreshView(c, p)
  }
  const restore = (_: unknown, c: Ctx) => {
    queuedPhase = undefined
    refreshView(c, current(c))
  }
  pi.on('session_start', restore)
  pi.on('session_tree', restore)
  pi.on('session_shutdown', (_e, c) => {
    implementing = undefined
    queuedPhase = undefined
    pendingLaunch = undefined
    if (c.mode === 'tui') updatePanel(c, 'plan', [])
  })
  pi.on('input', (e, c) => {
    if (!e.text.startsWith('/skill:')) return
    const p = current(c)
    if (!locked(p)) return
    refresh(c, p)
    const name = e.text.slice(7).split(' ', 1)[0]
    if (!access.skill(name)) {
      notify(c, '规划期间未允许技能 ' + name + '，可在 /plan settings 调整', 'warning')
      return { action: 'handled' }
    }
  })
  pi.on('before_agent_start', (e, c) => {
    const p = current(c)
    refresh(c, p)
    if (locked(p) && e.systemPromptOptions) {
      const options = e.systemPromptOptions
      access.filterSkills(c, options.skills)
      options.skills = options.skills.filter((s) => access.skill(s.name))
    }
    const launching = !!pendingLaunch && pendingLaunch === p?.approvalId
    pendingLaunch = undefined
    const queued = queuedPhase
    queuedPhase = undefined
    const note = contextNote(c, p, launching)
    if (note && (launching || note.details.token !== queued)) return { message: note }
  })
  pi.on('session_compact', (_e, c) => {
    const p = current(c)
    refresh(c, p)
    // Pi can compact during prompt preparation. Non-triggering messages then
    // queue until that hook finishes and aren't in the session projection yet.
    queuedPhase = undefined
    if (p?.status === 'running' && pendingLaunch && pendingLaunch === p.approvalId) return
    const note = contextNote(c, p)
    if (note) {
      pi.sendMessage(note, { triggerTurn: false })
      queuedPhase = note.details.token
    }
  })
  attachTools(pi, current, put, access)
  function inspect(p: Plan, c: Ctx, readOnly = false) {
    return review(c, { title: p.title || '新计划', revision: p.revision, body: p.body, approved: p.approved }, readOnly)
  }
  const verify = (c: Ctx, stamp: string) => {
    if (cursor(c) !== stamp || !c.isIdle()) throw Error('会话或方案在审阅期间已变化，请重新打开 /plan review')
  }
  async function exportPlan(c: Ctx, p: Plan, file: string) {
    const path = resolve(c.cwd, file.trim().replace(/^"(.*)"$/, '$1') || 'PLAN.md')
    checkBody(p.body)
    writeFileSync(path, p.body, { encoding: 'utf8', flag: 'wx' })
    notify(c, '已导出方案到 ' + path)
  }
  async function launch(c: Cmd, p: Plan, fresh: boolean) {
    if (!p.approved || !p.approvalId) throw Error('当前方案尚未批准')
    if (p.status === 'running') {
      notify(c, '此版本已经开始执行')
      return
    }
    checkBody(p.body)
    if (fresh) {
      const ticket = randomUUID()
      const ret = await c.newSession({
        parentSession: c.sessionManager.getSessionFile(),
        async setup(sm) {
          const to = sm.getSessionId()
          const target: Plan = {
            ...p,
            owner: to,
            status: 'handoff',
            handoff: ticket,
            previous: undefined,
          }
          sm.appendCustomEntry(PLAN, { pw: 1, owner: to, value: target })
        },
        async withSession(next) {
          await next.sendUserMessage('/plan receive ' + ticket, { expandPromptTemplates: true })
        },
      })
      if (ret.cancelled) notify(c, '已取消进入新会话，方案仍然可用')
      return
    }
    put(c, { ...p, owner: sid(c), status: 'running', handoff: undefined })
    pendingLaunch = p.approvalId
    try {
      request(startAction, '开始执行已批准的方案 · 批准稿 #' + p.revision)
    } catch {
      put(c, { ...p, status: 'saved', handoff: undefined })
      throw Error('未能发送启动请求。方案已保存，请重新启动。')
    }
  }
  async function accept(c: Cmd, p: Plan, action: ReviewAction, stamp: string) {
    if (action === 'back') return
    verify(c, stamp)
    if (action === 'export') return exportPlan(c, p, '')
    if (action === 'revise') {
      put(c, revise(p))
      notify(c, '已返回草稿，可继续修改')
      return
    }
    if (!c.hasUI || !['ready', 'saved', 'handoff'].includes(p.status))
      throw Error('请先完成方案并在交互界面审阅')
    checkBody(p.body)
    if (!p.approved) {
      p = { ...p, approvalId: randomUUID(), approved: true, status: 'saved', previous: undefined }
      put(c, p)
    }
    if (action === 'save') {
      notify(c, '方案已批准并保存，等待用户启动。/plan implement 在当前会话执行，/plan fresh 在新会话执行。')
      return
    }
    return launch(c, p, action === 'fresh')
  }
  async function command(input: string, c: Cmd) {
    if (busy) {
      notify(c, '前一次规划操作尚未结束', 'warning')
      return
    }
    busy = true
    try {
      if (!c.isIdle()) {
        // A direct approval must apply to the document visible when the user
        // invoked the command, never to a later edit made during a streamed turn.
        if (/^(approve|save)(?:\s|$)/.test(input.trim())) {
          notify(c, '本轮仍在进行，结束后请用 /plan review 审阅最新方案。', 'warning')
          return
        }
        await c.waitForIdle()
      }
      let p = current(c)
      let raw = input.trim(),
        stamp = cursor(c)
      if (!raw && (!p || p.status === 'archived')) raw = 'start'
      if (!raw) {
        if (!c.hasUI) {
          notify(c, '/plan start · /plan show · /plan review · /plan exit')
          return
        }
        const choices: Record<string, string> = {}
        if (p?.status === 'planning') choices['请求定稿'] = 'finalize'
        if (p?.status === 'ready') choices['审阅与批准'] = 'review'
        if (p?.status === 'saved' || p?.status === 'handoff') {
          choices['在当前会话执行'] = 'implement'
          choices['在新会话执行'] = 'fresh'
        }
        if (p && p.status !== 'archived') {
          choices['查看方案'] = 'show'
          if (p.status !== 'handoff') choices['手动编辑 Markdown'] = 'edit'
          if (p.status !== 'planning') choices['修订方案'] = 'revise'
          choices['导出到 PLAN.md'] = 'export'
          if (!p.approved && p.previous) choices['取消修订并恢复原批准版本'] = 'exit'
          choices['结束当前计划并归档'] = 'archive'
        }
        choices['历史批准版本'] = 'history'
        choices['规划工具与技能权限'] = 'settings'
        const picked = await c.ui.select('规划模式', Object.keys(choices))
        if (!picked) return
        verify(c, stamp)
        raw = choices[picked]
      }
      const i = raw.indexOf(' '),
        op = i < 0 ? raw : raw.slice(0, i),
        arg = i < 0 ? '' : raw.slice(i + 1).trim()
      if (op === 'settings') {
        await access.settings(c)
        restore(undefined, c)
        return
      }
      if (op === 'discussion') {
        notify(c, '已移除讨论模式。/plan settings 可配置工具和技能。', 'warning')
        return
      }
      if (op === 'history') {
        const list = history(c)
        const names = list.map((h, i) => i + 1 + '. ' + h.title + '  v' + h.revision)
        if (!c.hasUI || !names.length) {
          notify(c, names.join('\n') || '暂无批准记录')
          return
        }
        const pick = await c.ui.select('历史方案 · 仅浏览', names)
        if (pick) {
          const h = list[names.indexOf(pick)]
          if ((await inspect(h, c, true)) === 'export') await exportPlan(c, h, '')
        }
        return
      }
      if (['off', 'exit', 'archive'].includes(op)) {
        if (p && p.status !== 'archived') {
          const previous = op !== 'archive' && !p.approved && p.previous
          const prior = previous && history(c).find(h => h.approvalId === previous)
          if (prior) {
            // Restoring a document must never resurrect a handoff ticket from another session.
            put(c, { ...prior, status: prior.status === 'running' ? 'running' : 'saved', handoff: undefined })
            notify(c, '已取消修订并恢复原批准版本')
            return
          }
          put(c, { ...p, status: 'archived', handoff: undefined, previous: undefined })
        }
        notify(c, '已退出本次规划，历史记录保留')
        return
      }
      if (op === 'help') {
        notify(
          c,
          '/plan <需求> · start · edit · show · finalize · review · approve · implement · fresh · revise · export [文件] · history · settings · exit',
        )
        return
      }
      if (
        ![
          'receive',
          'edit',
          'show',
          'review',
          'finalize',
          'approve',
          'save',
          'implement',
          'fresh',
          'revise',
          'export',
        ].includes(op)
      ) {
        if (!p || p.status === 'archived' || op === 'new' || (op === 'start' && p.status === 'running'))
          p = begin(c)
        else if (p.approved) {
          notify(c, '已有批准的方案。/plan revise 修订，/plan new <需求> 新建。', 'warning')
          return
        } else if (p.status === 'ready') p = revise(p)
        put(c, p)
        const prompt = op === 'start' || op === 'new' ? arg : raw
        if (prompt) pi.sendUserMessage(prompt)
        else notify(c, '已进入规划。输入需求，或用 /plan 选择操作。')
        return
      }
      if (!p || p.status === 'archived') throw Error('没有活动方案。用 /plan <需求> 开始')
      if (op === 'edit') {
        if (!c.hasUI || !c.ui.editor) throw Error('请在支持编辑器的交互会话中使用 /plan edit')
        if (p.status === 'handoff') throw Error('方案正在移交，暂时无法编辑')
        const body = await c.ui.editor('编辑方案 Markdown · 保存后待审阅', p.body)
        if (body === undefined || body === p.body) return
        verify(c, stamp)
        const draft = p.approved ? revise(p) : p
        const next = updateDraft(draft, { body, baseDraft: draft.draftId, status: 'ready' })
        put(c, { ...next, manualDraft: next.draftId })
        notify(c, '手动修改已保存，使用 /plan review 审阅或 /plan approve 批准。')
        return
      }
      if (op === 'receive') {
        if (!arg || p.status !== 'handoff' || p.handoff !== arg || p.owner !== sid(c))
          throw Error('交接标记无效或已经使用')
        return await launch(c, p, false)
      }
      if (op === 'export') {
        await exportPlan(c, p, arg)
        return
      }
      if (op === 'finalize' && p.status === 'planning') {
        request('List open questions or submit for review. Omit body if unchanged.', '检查未决问题并准备送审')
        return
      }
      if (op === 'revise') {
        put(c, revise(p))
        if (arg) pi.sendUserMessage(arg)
        else notify(c, '已进入修订模式')
        return
      }
      if (!c.hasUI) {
        notify(c, (p.title || '新计划') + ' · ' + phase[p.status])
        return
      }
      if (op === 'show' || p.status === 'planning' || p.status === 'running') {
        if ((await inspect(p, c, true)) === 'export') await exportPlan(c, p, '')
        return
      }
      if (!p.approved && ['implement', 'fresh'].includes(op)) {
        notify(c, '请先用 /plan review 审阅并批准方案，或用 /plan approve 明确批准并保存。', 'warning')
        return
      }
      const action: ReviewAction =
        op === 'implement'
          ? 'execute'
          : op === 'fresh'
            ? 'fresh'
            : ['approve', 'save'].includes(op)
              ? 'save'
              : await inspect(p, c)
      await accept(c, p, action, stamp)
    } catch (e: any) {
      notify(c, e.code === 'EEXIST' ? '目标文件已存在，请指定新路径。' : errorZh(String(e.message || e)), 'error')
    } finally {
      busy = false
    }
  }
  pi.registerCommand('plan', { description: '规划、审阅、保存与执行 · /plan help', handler: command })
}
