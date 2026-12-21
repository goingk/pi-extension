import type {
  ExtensionAPI,
  ExtensionContext as Ctx,
  ExtensionCommandContext as Cmd,
} from '@earendil-works/pi-coding-agent'
import { writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import {
  type Approved,
  saveState,
  loadState,
  readDetail,
  copyDetails,
  registerCopyHooks,
  storeDir,
  publish,
} from './common/storage.ts'
import { type Plan, PLAN, begin, history, revise, toApproved, toMarkdown, check } from './model.ts'
import { attachTools, locked, questionnaire } from './tools.ts'
import { review, updatePanel, type ReviewAction } from './ui.ts'

const PREF = 'pw:interaction:v1',
  HISTORY = 'pw:mode:v1'
const sid = (c: Ctx) => c.sessionManager.getSessionId()
const cursor = (c: Ctx) => sid(c) + '/' + c.sessionManager.getLeafId()
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
const discussion = (c: Ctx) => loadState<boolean>(c, PREF) ?? false
const phase = {
  planning: '只读规划',
  ready: '等待审批',
  saved: '已批准 · 未启动',
  running: '执行中',
  archived: '已归档',
  handoff: '等待交接',
}
type Receiver = { version: number; importPlan: (ctx: Ctx, p: Approved) => { listId: string } }
function getReceiver(pi: ExtensionAPI) {
  const receivers: Receiver[] = []
  pi.events.emit('pw:todo:probe', { accept: (r: Receiver) => receivers.push(r) })
  if (receivers.length > 1) throw Error('有多个待办接收者，请检查重复安装')
  const r = receivers[0] as Receiver | undefined
  if (r && (r.version !== 1 || typeof r.importPlan !== 'function'))
    throw Error('待办暂不可用或版本不兼容，批准记录已保留')
  return r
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
function panel(ctx: Ctx, p = current(ctx)) {
  if (!ctx.hasUI) return
  ctx.ui.setStatus(
    'pw-plan',
    locked(p) ? '◆ ' + phase[p!.status] + (discussion(ctx) ? ' · 讨论' : '') : undefined,
  )
  if (ctx.mode !== 'tui') return
  if (!p || !locked(p)) {
    updatePanel(ctx, 'plan', [])
    return
  }
  updatePanel(ctx, 'plan', [
    '方案 v' + p.revision + ' · ' + phase[p.status],
    clean(p.title),
    clean(p.goal),
    '决策 ' + p.decisions.length + ' · 未决 ' + p.open.length + ' · 工作项 ' + p.tasks.length,
    ...p.open.map((x) => '? ' + clean(x)),
    ...p.tasks.map((t) => '· ' + t.id + '  ' + clean(t.title)),
    p.status === 'ready' ? '/plan review  审阅与批准' : '/plan  操作菜单',
  ])
}
function shortIndex(p: Plan) {
  return JSON.stringify({
    planId: p.planId,
    revision: p.revision,
    title: p.title,
    goal: p.goal,
    constraints: p.constraints,
    tasks: p.tasks.slice(0, 30).map((t) => [t.id, t.title, t.detail?.counts]),
  })
}
function contextNote(pi: ExtensionAPI, c: Ctx, p: Plan | undefined) {
  const mode = !c.hasUI || discussion(c) || !questionnaire(pi) ? 'text' : 'form'
  const message = c.sessionManager
    .buildSessionProjection()
    .messages.slice()
    .reverse()
    .find((m: any) => m.role === 'custom' && m.customType === HISTORY) as any
  const token = !p || p.status === 'archived' ? 'off' : [p.planId, p.status, p.revision, mode].join(':')
  if (message?.details?.token === token || (!message && token === 'off')) return
  let content = '本次规划模式已结束。按当前用户要求继续，不要自动恢复旧任务。'
  if (p && p.status !== 'archived') {
    if (p.status === 'running')
      content =
        '已获用户批准执行，解除本次只读规划限制。按当前版本执行；仅可在原任务内部自主细分。修改顶层目标、约束、验收需重新审批。' +
        (p.direct
          ? '按 plan_read 索引推进。'
          : '通过 todo_read 获取进度，todo_update 跟踪，按需用 todo_delegate 独立委派。') +
        ' 详情只在需要时读取。' +
        shortIndex(p)
    else if (p.status === 'saved' || p.status === 'handoff')
      content = '方案已批准并保存，尚未开始执行。请等待用户通过 /plan implement 或 /plan fresh 启动。'
    else
      content = [
        '当前为只读规划。先调查仓库和现有约束，使用 read 或 plan_read 的 ls/find/grep，不要执行代码、修改项目或委派实现。',
        mode === 'form'
          ? '只在有关键取舍时用 ask_user_question 合并询问 1 至 3 个问题。取消和未回答不算同意。'
          : '用简短的普通文字讨论关键问题，不调用问卷。',
        '通过 plan_read 查询草案。用 plan_submit 按编号维护草案。全局约束只放共用边界，每个任务的具体约束、建议、验收分别放在 details.constraints/suggestions/acceptance，至少一项验收。引用 D1 或 Q<toolCallId>#1，增量改动使用 detailPatch 和 baseDraft。不要重复抄写到 body。',
        '方案必须包含目标、技术方案、工作项、依赖和可验证的结果。未决问题写入 open，解决后用 open:[] 清空。定稿仅调用 plan_submit(status=ready)，让用户 /plan review 统一审批。模型不能自行批准或开始执行。',
        '当前 ' + phase[p.status] + '。' + (p.tasks.length ? shortIndex(p) : ''),
      ].join('\n')
  }
  return { customType: HISTORY, display: false, details: { token }, content }
}

export default function planMode(pi: ExtensionAPI) {
  let active: Ctx | undefined,
    busy = false
  registerCopyHooks(pi)
  function put(c: Ctx, p: Plan) {
    p.owner = sid(c)
    saveState(pi, c, PLAN, p)
    panel(c, p)
  }
  const restore = (_: unknown, c: Ctx) => {
    active = c
    panel(c)
  }
  pi.on('session_start', restore)
  pi.on('session_tree', restore)
  pi.on('session_shutdown', (_e, c) => {
    active = undefined
    if (c.mode === 'tui') updatePanel(c, 'plan', [])
  })
  pi.events.on('pw:plan:lock', (data: any) => {
    if (active && locked(current(active))) data.block()
  })
  pi.on('before_agent_start', (_e, c) => {
    active = c
    const note = contextNote(pi, c, current(c))
    if (note) return { message: note }
  })
  pi.on('session_compact', (_e, c) => {
    const note = contextNote(pi, c, current(c))
    if (note) pi.sendMessage(note, { triggerTurn: false })
  })
  attachTools(pi, current, put, discussion)
  function toggle(c: Ctx) {
    const value = !discussion(c)
    saveState(pi, c, PREF, value)
    panel(c)
    notify(c, value ? '自由讨论已开启' : '优先使用问卷，问卷不可用时使用文字')
  }
  pi.registerShortcut('ctrl+shift+s', {
    description: '切换规划问卷与自由讨论',
    handler: async (c) => {
      if (locked(current(c))) toggle(c)
    },
  })
  function inspect(p: Plan, c: Ctx, readOnly = false) {
    return review(
      c,
      {
        ...p,
        body: [
          p.body,
          ...(p.constraints.length ? ['\n全局约束', ...p.constraints] : []),
          ...(p.open.length ? ['\n待确认', ...p.open] : []),
        ].join('\n'),
      },
      (id) => {
        const d = p.tasks.find((t) => t.id === id)?.detail
        if (!d) return '无详细条目'
        try {
          return readDetail(c, d)
        } catch (e: any) {
          return e.message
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
  async function launch(c: Cmd, p: Plan, fresh: boolean, syncOnly = false) {
    if (!p.approved || !p.approvalId) throw Error('当前方案尚未批准')
    if (p.status === 'running' && !syncOnly) {
      notify(c, '此版本已经开始执行，可用 /todo 查看进度')
      return
    }
    check(c, p)
    const stamp = cursor(c)
    const receiver = getReceiver(pi)
    let direct = !!p.direct
    if (!receiver && !direct) {
      if (
        !c.hasUI ||
        !(await c.ui.confirm('暂未连接 ToDo-List', '保留详情与方案，直接执行本次计划？取消将保留批准状态。'))
      )
        return
      direct = true
    }
    verify(c, stamp)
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
            direct,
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
    if (!direct) {
      if (!receiver) throw Error('未连接待办插件')
      const receipt = receiver.importPlan(c, toApproved(p))
      if (!receipt?.listId) throw Error('未收到待办导入回执，保留批准状态。请重试 /plan implement')
    }
    put(c, { ...p, owner: sid(c), status: 'running', handoff: undefined, direct })
    if (syncOnly) {
      notify(c, '已应用批准的修订并同步受影响任务')
      return
    }
    pi.sendUserMessage(
      '开始执行已批准的方案「' + p.title + '」v' + p.revision + '。按当前分支的索引推进，按需查阅任务详情。',
    )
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
    const prior = p.previous && history(c).find((h) => h.approvalId === p.previous)
    if (!p.approved) {
      p = { ...p, approvalId: randomUUID(), approved: true, status: 'saved' }
      put(c, p)
    }
    if (action === 'save') {
      if (prior && prior.status === 'running') return launch(c, p, false, true)
      notify(c, '方案已保存。/plan implement 在当前会话执行，/plan fresh 在新会话执行。')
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
      active = c
      let p = current(c)
      let raw = input.trim(),
        stamp = cursor(c)
      if (!raw) {
        if (!c.hasUI) {
          notify(c, '/plan start · /plan show · /plan review · /plan exit')
          return
        }
        const choices: Record<string, string> = {}
        if (!p || p.status === 'archived') choices['进入只读规划'] = 'start'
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
        choices[discussion(c) ? '切换为问卷' : '切换为自由讨论'] = 'settings'
        const picked = await c.ui.select('规划模式', Object.keys(choices))
        if (!picked) return
        verify(c, stamp)
        raw = choices[picked]
      }
      const i = raw.indexOf(' '),
        op = i < 0 ? raw : raw.slice(0, i),
        arg = i < 0 ? '' : raw.slice(i + 1).trim()
      if (op === 'settings' || op === 'discussion') {
        toggle(c)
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
        else notify(c, '已进入只读规划。输入需求，或用 /plan 选择操作。')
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
        pi.sendUserMessage(
          '请检查未决事项，补齐任务草案、依赖和验收。若没有未决问题，调用 plan_submit 提交 ready，等待我审阅。',
        )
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
        notify(c, '请先用 /plan review 审阅并批准方案与任务，或用 /plan approve 明确批准并保存。', 'warning')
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
      notify(c, e.code === 'EEXIST' ? '目标文件已存在，请指定新路径。' : String(e.message || e), 'error')
    } finally {
      busy = false
    }
  }
  pi.registerCommand('plan', { description: '只读规划、统一审阅、保存与执行 · /plan help', handler: command })
  pi.events.on('pw:plan:implement', (data: any) => {
    if (data?.ctx?.waitForIdle) {
      data.handled = true
      const p = current(data.ctx)
      if (!p?.approved || p.status === 'archived') {
        notify(data.ctx, '请先在 /plan review 中批准方案', 'warning')
        return
      }
      data.result = command('implement', data.ctx)
    }
  })
}
