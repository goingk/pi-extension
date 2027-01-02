import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderers, MessageRenderer } from '@earendil-works/pi-coding-agent'
import {
  Input, Text, Key, matchesKey, replaceControlCharacters, stripTerminalSequences,
  truncateToWidth, wrapTextWithAnsi, type TUI,
} from '@earendil-works/pi-tui'
import { localize } from './zh.ts'
import type { PanelAPI, Settings, TaskView } from './contracts.ts'

const key = 'pi-subagents'
const labels: Record<string, string> = {
  queued: '排队中', running: '运行中', stopping: '停止中', stopped: '已停止', completed: '已完成',
  failed: '失败', paused: '已暂停', interrupted: '已中断', blocked: '受阻',
}
const occupied = (task: TaskView) => task.state === 'running' || task.state === 'stopping'
const active = (task: TaskView) => occupied(task) || task.state === 'queued'
const plain = (text: string) => replaceControlCharacters(stripTerminalSequences(text))
const cell = (text: string, width: number) => truncateToWidth(text, width, '…', true)
const shortId = (id: string, length = 8) => '#' + plain(id).slice(0, length)

function summary(tasks: TaskView[], settings: Settings) {
  const running = tasks.filter(occupied).length
  const waiting = tasks.filter(task => task.state === 'queued').length
  return `子任务  ${running}/${settings.concurrency.total} 占用` + (waiting ? ` · ${waiting} 排队` : '')
}

function elapsed(task: TaskView) {
  const end = active(task) ? Date.now() : task.endedAt ?? task.updatedAt
  const seconds = Math.max(0, Math.floor((end - (task.startedAt ?? task.createdAt)) / 1000))
  const pad = (n: number) => String(n).padStart(2, '0')
  const hours = Math.floor(seconds / 3600)
  return (hours ? `${hours}:` : '') + `${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
}

function row(task: TaskView, width: number, theme: Theme, widget = false) {
  const tone = task.state === 'failed' || task.state === 'blocked' ? 'error'
    : task.state === 'completed' ? 'success' : occupied(task) ? 'accent' : 'muted'
  const state = theme.fg(tone, cell(labels[task.state] ?? plain(task.state), 6))
  const narrow = width < 45
  const role = cell(plain(task.role), narrow ? 7 : 12)
  const text = widget ? task.activity ? localize(task.activity) : task.task : task.task
  const id = shortId(task.id, narrow ? 4 : 8)
  const columns = width < 29 ? `${id} ${state}` : `${id} ${role} ${state} ${elapsed(task)}`
  return truncateToWidth(`${columns} ${plain(text)}`, width, '…')
}

function details(task: TaskView) {
  const shell = task.tools?.some(name => name === 'bash' || name === 'powershell')
  const files = task.tools?.filter(name => name === 'edit' || name === 'write')
  const lines = [
    `ID    ${task.id}`,
    `任务  ${task.task}`,
    `活动  ${task.activity ? localize(task.activity) : '—'}`,
    `模型  ${task.model || '待确定'}  ·  思考  ${task.thinking || '待确定'}`,
    ...(task.tools ? [
      `Shell  ${shell ? '允许（可写文件）' : '未授权'}  ·  内置写入  ${files?.join('、') || '未授权'}`,
      `工具  ${task.tools.join('、') || '无'}${task.refsOnly ? '（仅限已派发的工作引用）' : ''}`,
    ] : ['工具权限  待确定']),
    ...(task.error ? [`错误  ${localize(task.error)}`] : []),
    ...(task.workWarning ? [localize(task.workWarning)] : []),
    '结果', task.result || '暂无结果',
  ]
  return lines.join('\n')
}

type Action = { kind: 'send' | 'stop' | 'resume'; task: TaskView } | { kind: 'limit'; role?: string }

export function createUI(pi: ExtensionAPI, api: PanelAPI) {
  let tasks: TaskView[] = []
  let settings: Settings
  let widget: TUI | undefined
  let panel: { tui: TUI; close(): void } | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let status: string | undefined

  function redraw() {
    const tui = panel?.tui ?? widget
    tui?.requestRender()
    if (tui && status) {
      timer ??= setInterval(() => (panel?.tui ?? widget)?.requestRender(), 1000).unref()
    } else {
      clearInterval(timer)
      timer = undefined
    }
  }

  function refresh(ctx: ExtensionContext) {
    if (ctx.mode !== 'tui') return
    tasks = api.list()
    settings = api.settings()
    const next = tasks.some(active) ? summary(tasks, settings) : undefined
    if (status !== next) ctx.ui.setStatus(key, next)
    status = next
    if (!settings.widget && widget) ctx.ui.setWidget(key, undefined)
    if (settings.widget && !widget) {
      ctx.ui.setWidget(key, (tui, theme) => {
        widget = tui
        return {
          render(width) {
            const limit = Math.max(1, Math.min(5, Math.floor(tui.terminal.rows / 4)))
            const ordered = [...tasks].sort((a, b) => Number(active(b)) - Number(active(a)) || b.updatedAt - a.updatedAt)
            const title = tasks.length ? `子任务  ${tasks.length} 项` : '暂无子任务'
            return [
              theme.fg('muted', truncateToWidth(`${title}  ·  /agents`, width, '…')),
              ...ordered.slice(0, limit).map(task => row(task, width, theme, true)),
            ]
          },
          invalidate() {},
          dispose() { widget = undefined; redraw() },
        }
      })
    }
    redraw()
  }

  function clear(ctx: ExtensionContext) {
    panel?.close()
    status = undefined
    tasks = []
    if (ctx.mode === 'tui') {
      ctx.ui.setStatus(key, undefined)
      ctx.ui.setWidget(key, undefined)
    }
    widget = undefined
    redraw()
  }

  pi.registerCommand('agents', {
    description: '查看和管理子任务、并发上限及常驻面板',
    async handler(_args, ctx) {
      if (ctx.mode !== 'tui') {
        ctx.ui.notify(`${summary(api.list(), api.settings())}。请在终端界面使用 /agents 管理。`, 'info')
        return
      }
      if (panel) return
      refresh(ctx)
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        let view: 'list' | 'detail' | 'limits' = 'list'
        let selected = tasks[0]?.id
        let roles: (string | undefined)[] = []
        let roleIndex = 0
        let offset = 0
        let maxOffset = 0
        let pageSize = 1
        let cached: { text: string; width: number; lines: string[] } | undefined
        let action: Action | undefined
        let input = new Input()
        let busy = false
        let notice = ''
        let focused = false
        let closed = false

        function close() {
          if (closed) return
          closed = true
          panel = undefined
          done()
          redraw()
        }
        panel = { tui, close }
        redraw()

        function edit(next: Action) {
          action = next
          input = new Input()
          input.focused = focused
          input.onSubmit = () => void submit(next)
        }

        function saveLimit(role: string | undefined, value: string) {
          const { total, roles } = settings.concurrency
          if ((!role || value) && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
            throw new Error('上限须为正整数')
          }
          const limits = role && value ? { ...roles, [role]: Number(value) } : { ...roles }
          if (role && !value) delete limits[role]
          api.configure({ ...settings, concurrency: { total: role ? total : Number(value), roles: limits } })
        }

        async function submit(next: Action) {
          if (busy) return
          busy = true
          notice = ''
          const message = input.getValue().trim()
          try {
            if (next.kind === 'limit') saveLimit(next.role, message)
            else if (next.kind === 'stop') await api.stop(next.task.id)
            else if (next.kind === 'resume') await api.resume(next.task.id, message || undefined)
            else {
              if (!message) throw new Error('请输入补充指令')
              await api.send(next.task.id, message)
            }
            if (closed) return
            action = undefined
            notice = theme.fg('success', next.kind === 'limit' ? '并发设置已保存' : `${shortId(next.task.id)} 已提交`)
            refresh(ctx)
          } catch (error) {
            notice = theme.fg('error', plain(localize(String(error))))
          } finally {
            busy = false
            if (!closed) tui.requestRender()
          }
        }

        function handle(data: string) {
          notice = ''
          if (matchesKey(data, Key.escape) || keys.matches(data, 'tui.select.cancel')) {
            if (action) action = undefined
            else if (view !== 'list') view = 'list'
            else close()
            return
          }
          if (busy) return
          const enter = keys.matches(data, 'tui.select.confirm')
          if (action) {
            if (action.kind !== 'stop') input.handleInput(data)
            else if (enter) void submit(action)
            return
          }
          const index = Math.max(0, tasks.findIndex(task => task.id === selected))
          const task = tasks[index]
          const delta = keys.matches(data, 'tui.select.up') ? -1 : keys.matches(data, 'tui.select.down') ? 1
            : keys.matches(data, 'tui.select.pageUp') ? -pageSize : keys.matches(data, 'tui.select.pageDown') ? pageSize : 0
          if (view === 'limits') {
            roleIndex = Math.max(0, Math.min(roles.length - 1, roleIndex + delta))
            if (enter) edit({ kind: 'limit', role: roles[roleIndex] })
            return
          }
          const letter = (key: 'w' | 'c' | 'm' | 's' | 'r') => matchesKey(data, key) || matchesKey(data, Key.shift(key))
          if (view === 'list' && letter('w')) {
            api.configure({ ...settings, widget: !settings.widget })
            refresh(ctx)
          } else if (view === 'list' && letter('c')) {
            roles = [undefined, ...new Set([...api.roles(), ...Object.keys(settings.concurrency.roles)])]
            roleIndex = 0
            view = 'limits'
          } else if (task) {
            if (letter('m')) edit({ kind: 'send', task })
            else if (letter('s')) edit({ kind: 'stop', task })
            else if (letter('r')) edit({ kind: 'resume', task })
            else if (view === 'detail') offset = Math.max(0, Math.min(maxOffset, offset + delta))
            else if (enter) { view = 'detail'; offset = 0 }
            else selected = tasks[Math.max(0, Math.min(tasks.length - 1, index + delta))].id
          }
        }

        function render(width: number) {
          const rows = Math.max(1, tui.terminal.rows - 2)
          const framed = width >= 30 && rows >= 8
          const cols = Math.max(1, width - (framed ? 4 : 0))
          const height = Math.min(30, rows - (framed ? 2 : 0))
          const index = Math.max(0, tasks.findIndex(task => task.id === selected))
          const task = tasks[index]
          selected = task?.id
          let title = summary(tasks, settings)
          let help = 'Enter 详情   M 补充指令   S 停止   R 恢复   Esc 返回'
          let lines: string[] = []
          let cursor = index
          if (action) {
            if (action.kind === 'limit') {
              title = `${action.role || '总并发'}上限`
              help = 'Enter 保存   Esc 取消' + (action.role ? '   留空移除该角色上限' : '')
            } else {
              const name = { send: '补充指令', stop: '确认停止', resume: '恢复任务' }[action.kind]
              title = `${name}  ${shortId(action.task.id)}  ${plain(action.task.role)}`
              lines.push(plain(action.task.task))
              help = 'Enter 确认   Esc 取消' + (action.kind === 'resume' ? '   可填写补充指令' : '')
            }
            if (action.kind !== 'stop') lines.push(...input.render(cols))
            cursor = lines.length - 1
          } else if (view === 'limits') {
            title = '并发设置  ·  当前占用 / 上限'
            help = '↑↓ 选择   Enter 修改   Esc 返回'
            cursor = roleIndex
            lines = roles.map(role => {
              const count = tasks.filter(task => occupied(task) && (!role || task.role === role)).length
              const { total, roles } = settings.concurrency
              const limit = role ? Object.hasOwn(roles, role) ? roles[role] : '共享总名额' : total
              return `${plain(role || '总计')}  ${count} / ${limit}`
            })
          } else if (view === 'detail' && task) {
            title = `${shortId(task.id)}  ${plain(task.role)}  ${labels[task.state]}  ${elapsed(task)}  第 ${task.run} 轮`
            help = '↑↓ 滚动   PgUp/PgDn 翻页   M 补充   S 停止   R 恢复   Esc 返回'
            const text = details(task)
            if (cached?.text !== text || cached.width !== cols) {
              cached = { text, width: cols, lines: wrapTextWithAnsi(text.split(/\r?\n/).map(plain).join('\n'), cols) }
            }
            lines = cached.lines
          } else {
            help = (tasks.length ? '↑↓ 选择   ' + help : 'Esc 返回') + `   C 并发设置   W 常驻面板 ${settings.widget ? '开' : '关'}`
            lines = tasks.length ? tasks.map(task => row(task, Math.max(1, cols - 2), theme)) : ['暂无子任务']
          }
          const hints = wrapTextWithAnsi(help, cols).slice(0, Math.max(1, height - 4))
          if (notice || busy) hints.unshift(busy ? '正在提交…' : notice)
          pageSize = Math.max(1, height - hints.length - 1)
          maxOffset = Math.max(0, lines.length - pageSize)
          const scrolling = !action && view === 'detail'
          const start = Math.min(maxOffset, scrolling ? offset : Math.max(0, cursor - Math.floor(pageSize / 2)))
          const selectable = !action && !scrolling && lines.length
          const body = lines.slice(start, start + pageSize).map((line, i) => !selectable ? line
            : start + i === cursor ? theme.fg('accent', '› ') + line : '  ' + line)
          if (maxOffset) title += `  ${start + 1}–${start + body.length}/${lines.length}`
          const output = [theme.fg('accent', title), ...body, ...hints.map(hint => theme.fg('muted', hint))]
            .slice(0, height).map(line => cell(line, cols))
          if (!framed) return output
          const border = (text: string) => theme.fg('border', text)
          const rule = '─'.repeat(width - 2)
          return [border(`╭${rule}╮`), ...output.map(line => `${border('│')} ${line} ${border('│')}`), border(`╰${rule}╯`)]
        }

        return {
          get focused() { return focused },
          set focused(value: boolean) { focused = value; input.focused = value },
          render,
          invalidate() { cached = undefined; input.invalidate() },
          handleInput(data) {
            try { handle(data) } catch (error) { notice = theme.fg('error', plain(localize(String(error)))) }
            if (!closed) tui.requestRender()
          },
          dispose: close,
        }
      }, { overlay: true, overlayOptions: { width: '94%', maxHeight: '100%' } })
    },
  })
  return { refresh, clear, isOpen: () => !!panel }
}

export const toolInfo: Record<string, string> = {
  spawn_agent: '按角色派发子任务',
  list_agents: '查看角色、子任务和完整报告',
  followup_agent: '补充指令或续接已完成的子任务',
  wait_agent: '等待子任务并领取报告',
  stop_agent: '停止子任务',
  resume_agent: '恢复子任务',
}

const fields: Record<string, string> = {
  wait: '等待报告', waitUnavailable: '已派发，未能同步领取报告', queuePaused: '队列暂停，请检查配置',
  id: '任务 ID', ids: '任务 ID', role: '角色', task: '任务', run: '轮次', state: '状态',
  message: '指令', messageId: '消息 ID', delivery: '投递状态', messages: '消息',
  mode: '等待方式', timeout: '超时（毫秒）', timedOut: '已超时', cancelled: '已取消',
  results: '已结束', waiting: '等待中', result: '结果', report: '报告', truncated: '报告已截断（上限 4000 字符）',
  persistent: '持久化', roles: '角色', tasks: '子任务', errors: '错误', error: '错误',
  name: '名称', description: '简介', tools: '工具', model: '模型', thinking: '思考等级',
  concurrency: '并发上限', total: '总计', activity: '活动', version: '角色版本',
  refs: '工作引用', refsOnly: '仅限工作引用', offlineRefs: '离线引用', versions: '引用版本', workWarning: '修订提醒',
  createdAt: '创建时间', updatedAt: '更新时间', startedAt: '开始时间', endedAt: '结束时间',
}
const values: Record<string, string> = {
  ...labels, sent: '已发送', delivered: '已送达', unused: '未使用', any: '任一', all: '全部',
}

function format(value: unknown, key = ''): string {
  if (Array.isArray(value)) return value.map(item => format(item, key === 'roles' ? '' : key)).join('、') || '无'
  if (value && typeof value === 'object') {
    if (key === 'roles' || key === 'versions') return JSON.stringify(value)
    return Object.entries(value).map(([field, item]) =>
      (fields[field] ?? field) + ' ' + format(item, field)).join(' · ')
  }
  if (typeof value === 'boolean') return value ? '是' : '否'
  const text = String(value)
  if (['state', 'delivery', 'mode'].includes(key)) return values[text] ?? text
  if (['error', 'errors', 'activity', 'workWarning'].includes(key)) return localize(text)
  return text
}

function terminal(text: string) {
  return new Text(text.split(/\r?\n/).map(plain).join('\n'), 0, 0)
}

export function renderTool(name: string): ToolRenderers {
  return {
    renderCall(args) {
      return terminal(toolInfo[name] + '  ' + format(args ?? {}))
    },
    renderResult(result, options, _theme, context) {
      const raw = result.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n')
      if (context?.isError || (result as { isError?: boolean }).isError) return terminal('错误  ' + localize(raw))
      const text = result.details == null ? localize(raw) : format(result.details)
      return terminal(options.expanded || text.length <= 600 ? text : text.slice(0, 600) + '…（展开查看）')
    },
  }
}

export const renderReport: MessageRenderer = message => {
  if (typeof message.content !== 'string') return
  try {
    const rows = JSON.parse(message.content.slice(message.content.indexOf('\n') + 1))
    if (!Array.isArray(rows)) return
    return terminal('子任务报告\n' + rows.map(({ report, ...row }) =>
      format(row) + '\n' + (row.state === 'completed' ? report : localize(report))).join('\n'))
  } catch {
    return
  }
}
