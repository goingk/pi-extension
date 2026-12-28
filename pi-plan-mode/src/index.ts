import type {
  ExtensionAPI,
  ExtensionContext as Ctx,
  ExtensionCommandContext as Cmd,
} from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import {
  loadState,
  readDetail,
  copyDetails,
  registerCopyHooks,
  storeDir,
  publish,
} from './common/storage.ts'
import { type Plan, PLAN, begin, history, revise, markdownBody, toMarkdown, check } from './model.ts'
import { permissions, type Permissions } from './permissions.ts'
import { publishGroups, registerSource, workRef } from './work-refs.ts'
import { errorZh } from './zh.ts'
import { attachTools, locked, writable } from './tools.ts'
import { review, updatePanel, type ReviewAction } from './ui.ts'

const HISTORY = 'pw:mode:v1'
const sid = (c: Ctx) => c.sessionManager.getSessionId()
const cursor = (c: Ctx) => sid(c) + '/' + c.sessionManager.getLeafId()
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
const phase = {
  planning: '只读规划',
  ready: '等待审批',
  saved: '已批准 · 未启动',
  running: '执行中',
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
    clean(p.goal),
    ...(p.decisions.length || p.open.length || p.tasks.length
      ? ['决策 ' + p.decisions.length + ' · 未决 ' + p.open.length + ' · 工作项 ' + p.tasks.length]
      : []),
    ...p.open.map((x) => '? ' + clean(x)),
    ...p.tasks.map((t) => '· ' + t.id + '  ' + clean(t.title)),
    p.status === 'ready' ? '/plan review  审阅与批准' : '/plan  操作菜单',
  ])
}
// Bound the serialized message, including escaped user text. Never truncate a requirement.
const indexBudget = 2700
function shortIndex(p: Plan) {
  const globals = {
    planId: p.planId,
    revision: p.revision,
    goal: p.goal,
    constraints: p.constraints,
    acceptance: p.acceptance,
  }
  const tasks = p.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    goal: t.goal,
    dependsOn: t.dependsOn,
    ...(t.detail ? { counts: t.detail.counts } : {}),
    ref: workRef('plan:' + p.planId, t.id, t.workId),
  }))
  const needsBody = !tasks.length || tasks.some(t => !t.counts || !Object.values(t.counts).some(Boolean))
  const requirements = needsBody ? { body: markdownBody(p), decisions: p.decisions } :
    { next: 'Body and decisions omitted. Use plan_read({"view":"plan"}) when relevant.' }
  const full = JSON.stringify({ ...globals, tasks, ...requirements })
  if (full.length <= indexBudget) return full

  const independent = tasks.filter(t => !t.dependsOn.length)
  const overview = {
    taskCount: tasks.length,
    independentTaskCount: independent.length,
    next: (tasks.length ? 'Use plan_read({}) for the full index or plan_read({"view":"task","id":"..."}) for details. ' : '') +
      'Read missing requirements with plan_read({"view":"plan"}) before implementing. ' +
      'If plan_read is unavailable, pause and tell the user which requirements are missing.',
  }
  let summary = { ...globals, ...requirements, ...overview }
  if (JSON.stringify(summary).length > indexBudget) summary = { ...globals, ...overview }
  const compact = JSON.stringify(summary)
  if (compact.length > indexBudget) return JSON.stringify({ ...overview, title: p.title })
  if (!independent.length) return compact
  const preview = JSON.stringify({ ...summary, sampleIndependentTasks: independent.slice(0, 3) })
  return preview.length <= indexBudget ? preview : compact
}
const planningNote = 'Planning only. Investigate, discuss and draft a plan for review. Confirm key trade-offs and acceptance criteria when relevant. Delegate only read-only research. Do not implement until the user approves and starts the plan.'

function contextNote(c: Ctx, p: Plan | undefined) {
  const message = c.sessionManager
    .buildSessionProjection()
    .messages.slice()
    .reverse()
    .find((m: any) => m.role === 'custom' && m.customType === HISTORY) as any
  const token =
    !p || p.status === 'archived'
      ? 'off'
      : [p.planId, writable(p) ? 'planning' : p.status, p.revision, p.approvalId].join(':')
  if (message?.details?.token === token || (!message && token === 'off')) return
  let content = 'Planning ended. Do not auto-resume prior work.'
  if (p && p.status !== 'archived') {
    if (p.status === 'running')
      content =
        'Approved plan started. Get reapproval before changing goals, constraints or acceptance criteria.\n' +
        shortIndex(p)
    else if (writable(p)) content = planningNote
    else content = 'Approved and saved. Await user start before implementing or delegating.'
  }
  return { customType: HISTORY, display: false, details: { token }, content }
}

export default function planMode(pi: ExtensionAPI) {
  let busy = false
  const actionType = 'pw:plan:action'
  pi.registerMessageRenderer?.<{ label: string }>(actionType, (message) => new Text(message.details?.label ?? '规划操作', 0, 0))
  function request(content: string, label: string) {
    if (!pi.registerMessageRenderer) return pi.sendUserMessage(content)
    pi.sendMessage({ customType: actionType, content, display: true, details: { label } }, { triggerTurn: true })
  }
  const access = permissions(pi)
  registerSource(pi, 'plan')
  registerCopyHooks(pi, errorZh)
  function refresh(c: Ctx, p?: Plan) {
    access.refresh(c, locked(p), !!p && p.status !== 'archived', writable(p))
  }
  function publishApproved(c: Ctx, p: Plan | undefined, save = false) {
    const active = p?.approved && p.approvalId && p.status !== 'archived'
    if (!active && !save) return
    const groups = active ? [{
      group: 'plan:' + p.planId,
      items: p.tasks.map((task) => ({
        ...task,
        globalGoal: p.goal,
        constraints: [...p.constraints, ...p.acceptance.map((item) => 'Global acceptance: ' + item)],
        acceptanceCount: p.acceptance.length,
        revision: p.revision,
      })),
    }] : []
    publishGroups(pi, c, groups, save ? { key: PLAN, value: p } : undefined)
  }
  function put(c: Ctx, p: Plan) {
    p.owner = sid(c)
    publishApproved(c, p, true)
    refresh(c, p)
    panel(c, p, access)
  }
  const restore = (_: unknown, c: Ctx) => {
    const p = current(c)
    publishApproved(c, p)
    refresh(c, p)
    panel(c, p, access)
  }
  pi.on('session_start', restore)
  pi.on('session_tree', restore)
  pi.on('session_shutdown', (_e, c) => {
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
    const note = contextNote(c, p)
    if (note) return { message: note }
  })
  pi.on('session_compact', (_e, c) => {
    const p = current(c)
    refresh(c, p)
    const note = contextNote(c, p)
    if (note) pi.sendMessage(note, { triggerTurn: false })
  })
  attachTools(pi, current, put, access)
  function inspect(p: Plan, c: Ctx, readOnly = false) {
    return review(
      c,
      {
        ...p,
        title: p.title || '新计划',
        decisions: p.decisions.map((d) => (d.source ? { ...d, text: d.text + '\n来源 ' + d.source } : d)),
        body: [
          markdownBody(p),
          ...(p.constraints.length ? ['\n全局约束', ...p.constraints] : []),
          ...(p.open.length ? ['\n待确认', ...p.open] : []),
        ].join('\n'),
      },
      (taskId) => {
        const d = p.tasks.find((t) => t.id === taskId)?.detail
        if (!d) return '无详细条目'
        try {
          return readDetail(c, d)
        } catch (e: any) {
          return errorZh(e.message)
        }
      },
      readOnly,
    )
  }
  const verify = (c: Ctx, stamp: string) => {
    if (cursor(c) !== stamp || !c.isIdle()) throw Error('会话或方案在审阅期间已变化，请重新打开 /plan review')
  }
  async function exportPlan(c: Ctx, p: Plan, file: string) {
    const path = resolve(c.cwd, file.trim().replace(/^"(.*)"$/, '$1') || 'PLAN.md')
    writeFileSync(path, toMarkdown(c, p, true), { encoding: 'utf8', flag: 'wx' })
    notify(c, '已导出方案和任务详情到 ' + path)
  }
  async function launch(c: Cmd, p: Plan, fresh: boolean) {
    if (!p.approved || !p.approvalId) throw Error('当前方案尚未批准')
    if (p.status === 'running') {
      notify(c, '此版本已经开始执行')
      return
    }
    check(c, p)
    if (fresh) {
      const from = sid(c),
        ticket = randomUUID()
      const ret = await c.newSession({
        parentSession: c.sessionManager.getSessionFile(),
        async setup(sm) {
          const to = sm.getSessionId()
          copyDetails(p, from, to)
          const target: Plan = {
            ...p,
            owner: to,
            status: 'handoff',
            handoff: ticket,
            previous: undefined,
          }
          // Pi may not persist custom entries until the first user message.
          publish(
            storeDir(to),
            'handoff.json',
            JSON.stringify({ source: from, target: to, approval: p.approvalId, ticket }),
          )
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
    request('Start approved plan v' + p.revision + '.', '开始执行已批准的方案 v' + p.revision)
  }
  async function accept(c: Cmd, p: Plan, action: ReviewAction, stamp: string) {
    if (action === 'back') return
    verify(c, stamp)
    if (action === 'export') return exportPlan(c, p, '')
    if (action === 'revise') {
      put(c, revise(p))
      notify(c, '继续讨论，原获批版本保持有效')
      return
    }
    if (!c.hasUI || !['ready', 'saved', 'handoff'].includes(p.status))
      throw Error('请先完成方案并在交互界面审阅')
    check(c, p)
    if (!p.approved) {
      p = { ...p, approvalId: randomUUID(), approved: true, status: 'saved' }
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
      if (!c.isIdle()) await c.waitForIdle()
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
        if (p?.status === 'ready') choices['统一审阅与批准'] = 'review'
        if (p?.status === 'saved' || p?.status === 'handoff') {
          choices['在当前会话执行'] = 'implement'
          choices['在新会话执行'] = 'fresh'
        }
        if (p && p.status !== 'archived') {
          choices['查看方案与详情'] = 'show'
          if (p.status !== 'planning') choices['修订方案'] = 'revise'
          choices['导出到 PLAN.md'] = 'export'
          choices['结束当前计划并归档'] = 'exit'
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
        if (p) {
          const previous = p.previous
          const prior =
            op !== 'archive' && !p.approved && previous && history(c).find((h) => h.approvalId === previous)
          put(c, prior || { ...p, status: 'archived', handoff: undefined })
        }
        notify(c, '已退出本次规划，历史记录保留')
        return
      }
      if (op === 'help') {
        notify(
          c,
          '/plan <需求> · start · show · finalize · review · approve · implement · fresh · revise · export [文件] · history · settings · exit',
        )
        return
      }
      if (
        ![
          'receive',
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
      if (op === 'receive') {
        if (!arg || p.status !== 'handoff' || p.handoff !== arg || p.owner !== sid(c))
          throw Error('交接标记无效或已经使用')
        await launch(c, p, false)
        const file = join(storeDir(sid(c)), 'handoff.json')
        if (current(c)?.status === 'running' && existsSync(file)) unlinkSync(file)
        return
      }
      if (op === 'export') {
        await exportPlan(c, p, arg)
        return
      }
      if (op === 'finalize' && p.status === 'planning') {
        request('Submit for review if all questions are resolved. Otherwise list the gaps.', '检查未决问题并准备送审')
        return
      }
      if (op === 'revise') {
        put(c, revise(p))
        if (arg) pi.sendUserMessage(arg)
        else notify(c, '已进入修订模式')
        return
      }
      if (!c.hasUI) {
        notify(c, p.title + ' · ' + phase[p.status] + ' · ' + p.tasks.length + ' 项')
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
  pi.registerCommand('plan', { description: '规划、统一审阅、保存与执行 · /plan help', handler: command })
}
