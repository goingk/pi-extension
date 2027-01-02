import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { ExtensionAPI, ExtensionCommandContext, Theme } from '@earendil-works/pi-coding-agent'
import {
  CURSOR_MARKER, getKeybindings, stripTerminalSequences, visibleWidth,
  type Component, type Focusable, type TUI,
} from '@earendil-works/pi-tui'
import type { PanelAPI, Settings, TaskView } from '../src/contracts.ts'
import subagents from '../src/index.ts'
import { createUI, renderReport, renderTool } from '../src/ui.ts'

const esc = '\x1b', enter = '\r', down = '\x1b[B', pageDown = '\x1b[6~'
type Control = Component & Partial<Focusable> & { dispose?(): void }
type Factory = (tui: TUI, theme: Theme, keys: ReturnType<typeof getKeybindings>, done: () => void) => Control

function task(id: string, state: string): TaskView {
  return {
    id, role: 'Executor', task: '修复连接泄漏 🌏', state, run: 2,
    createdAt: 1_000, updatedAt: 92_000, startedAt: 2_000, model: 'provider/model', thinking: 'high',
    tools: ['read', 'bash', 'edit'], activity: '正在检查连接池',
  }
}

function fixture(t: TestContext, tasks: TaskView[], mode: ExtensionCommandContext['mode'] = 'tui') {
  let handler!: Parameters<ExtensionAPI['registerCommand']>[1]['handler']
  const pi = {
    registerCommand(name, options) { assert.equal(name, 'agents'); handler = options.handler },
  } as ExtensionAPI
  let settings: Settings = { widget: false, concurrency: { total: 4, roles: { Executor: 3, Reviewer: 1 } } }
  const calls: unknown[][] = []
  const api: PanelAPI = {
    list: () => tasks,
    settings: () => settings,
    configure: value => { settings = value },
    roles: () => ['Executor', 'Explorer'],
    async send(...args) { calls.push(['send', ...args]) },
    async stop(...args) { calls.push(['stop', ...args]) },
    async resume(...args) { calls.push(['resume', ...args]) },
  }
  let panel!: Control
  const statuses = new Map([['todo', '待办']])
  const widgets = new Map<string, Control>()
  const notices: string[] = []
  const terminal = { rows: 24 }
  const tui = { terminal, requestRender() {} } as TUI
  const theme = { fg: (_token: string, text: string) => text } as Theme
  const ctx = {
    mode,
    ui: {
      notify(text: string) { notices.push(text) },
      setStatus(key: string, text?: string) { if (text) statuses.set(key, text); else statuses.delete(key) },
      setWidget(key: string, factory?: (tui: TUI, theme: Theme) => Control) {
        widgets.get(key)?.dispose?.()
        if (factory) widgets.set(key, factory(tui, theme))
        else widgets.delete(key)
      },
      custom(factory: Factory, options: { overlay?: boolean }) {
        assert.equal(options.overlay, true)
        return new Promise<void>(resolve => {
          panel = factory(tui, theme, getKeybindings(), () => { panel.dispose?.(); resolve() })
          panel.focused = true
        })
      },
    },
  } as unknown as ExtensionCommandContext
  const ui = createUI(pi, api)
  t.after(() => ui.clear(ctx))
  const render = (width = 95) => {
    const lines = panel.render(width)
    assert.ok(lines.length <= terminal.rows)
    for (const line of lines) assert.ok(visibleWidth(line) <= width, line)
    return lines.join('\n')
  }
  return {
    api, calls, statuses, widgets, notices, terminal, render,
    open: () => handler('', ctx),
    press: (...keys: string[]) => keys.forEach(key => panel.handleInput!(key)),
    text: () => stripTerminalSequences(render()),
    refresh: () => ui.refresh(ctx), clear: () => ui.clear(ctx), isOpen: ui.isOpen,
  }
}

test('状态栏仅在活动时显示，常驻面板按需开启，与其他扩展共存', async t => {
  const tasks = [task('1', 'running'), task('2', 'queued'), task('3', 'stopping')]
  const f = fixture(t, tasks)
  f.refresh()
  assert.match(f.statuses.get('pi-subagents')!, /2\/4 占用 · 1 排队/)
  assert.equal(f.widgets.size, 0)
  const open = f.open()
  f.press('W')
  const widget = f.widgets.get('pi-subagents')!
  assert.match(widget.render(90).join('\n'), /Executor.*运行中.*正在检查连接池/)
  assert.ok(widget.render(19).every(line => visibleWidth(line) <= 19))
  tasks.forEach(task => { task.state = 'completed' })
  f.refresh()
  assert.deepEqual([...f.statuses], [['todo', '待办']])
  assert.match(widget.render(90).join('\n'), /已完成.*01:30/)
  f.press('w')
  assert.equal(f.widgets.size, 0)
  f.press(esc)
  await open
  assert.deepEqual(f.calls, [])
})

test('详情支持长结果、中文窄屏及权限说明，Esc 逐级返回', async t => {
  const finished = { ...task('2', 'completed'), result: '输出\n'.repeat(45) + '末行\x1b[2J' }
  const f = fixture(t, [task('1', 'running'), finished])
  const open = f.open()
  f.press(down, enter)
  assert.match(f.text(), /#2.*已完成.*01:30.*第 2 轮/)
  assert.match(f.text(), /provider\/model.*high/)
  assert.match(f.text(), /Shell.*允许.*可写文件.*内置写入.*edit/)
  for (const width of [1, 8, 17, 29, 30, 48, 83]) f.render(width)
  f.press(pageDown, pageDown, pageDown, pageDown)
  assert.match(f.text(), /末行/)
  assert.doesNotMatch(f.render(), /\x1b\[2J/)
  f.press('m', '中文')
  assert.ok(f.render().includes(CURSOR_MARKER))
  f.press(esc)
  assert.match(f.text(), /第 2 轮/)
  f.press(esc)
  assert.match(f.text(), /Enter 详情/)
  f.press(esc)
  await open
  assert.equal(f.isOpen(), false)
  assert.deepEqual(f.calls, [])
})

test('仅核对引用的权限在详情可见', async t => {
  const f = fixture(t, [{ ...task('1', 'running'), tools: ['read'], refsOnly: true }])
  const open = f.open()
  f.press(enter)
  assert.match(f.text(), /read（仅限已派发的工作引用）/)
  f.press(esc, esc)
  await open
})

test('管理操作绑定指定 ID，防重复提交，失败保留输入并显示原因', async t => {
  const tasks = [task('1', 'running'), task('2', 'completed')]
  const f = fixture(t, tasks)
  const open = f.open()
  f.press(down, 'm', '追加测试')
  tasks.reverse()
  f.refresh()
  f.press(enter, enter)
  await setImmediate()
  f.press('s', esc, 's', enter)
  await setImmediate()
  f.press('r', '请继续', enter)
  await setImmediate()
  assert.deepEqual(f.calls, [['send', '2', '追加测试'], ['stop', '2'], ['resume', '2', '请继续']])
  f.api.send = async () => { throw new Error('已停止，请显式恢复') }
  f.press('m', '新需求', enter)
  await setImmediate()
  assert.match(f.text(), /新需求[\s\S]*已停止，请显式恢复/)
  f.clear()
  await open
  assert.equal(f.isOpen(), false)
  assert.deepEqual([...f.statuses], [['todo', '待办']])
})

test('空列表可修改并发，校验输入并可移除角色限制，保留其他配置', async t => {
  const f = fixture(t, [])
  const open = f.open()
  assert.match(f.text(), /暂无子任务/)
  f.press('c')
  assert.match(f.text(), /Executor.*0 \/ 3/)
  assert.match(f.text(), /Explorer.*共享总名额/)
  assert.match(f.text(), /Reviewer.*0 \/ 1/)
  f.press(enter, '0', enter)
  assert.match(f.text(), /正整数/)
  assert.equal(f.api.settings().concurrency.total, 4)
  f.press(esc, enter, '2', enter, down, enter, enter, down, enter, '1', enter)
  assert.deepEqual(f.api.settings(), { widget: false, concurrency: { total: 2, roles: { Reviewer: 1, Explorer: 1 } } })
  f.press(esc, esc)
  await open
})

test('非终端模式仅发简短通知', async t => {
  const f = fixture(t, [task('1', 'running')], 'rpc')
  f.refresh()
  await f.open()
  assert.equal(f.isOpen(), false)
  assert.match(f.notices[0], /1\/4.*终端/)
  assert.deepEqual([...f.statuses], [['todo', '待办']])
})

test('多页任务使用短标识，详情保留完整 ID 并实时刷新', async t => {
  const id = '01020304-1111-4000-8000-123456789abc'
  const tasks = Array.from({ length: 20 }, (_, i) => task(String(i), 'completed'))
  const live = task(id, 'running')
  tasks.push(live)
  const f = fixture(t, tasks)
  f.terminal.rows = 12
  const open = f.open()
  f.render(64)
  f.press(pageDown, pageDown, pageDown, pageDown, pageDown, pageDown)
  assert.match(f.render(64), /› #01020304.*运行中.*修复连接泄漏/)
  f.press(enter)
  assert.ok(f.text().includes(id))
  live.activity = '继续检查日志'
  f.refresh()
  assert.match(f.text(), /继续检查日志/)
  f.press(esc, esc)
  await open
})

test('六个工具独立加载，模型与终端分别显示英文和中文', async () => {
  const tools = new Map<string, any>()
  const host = {
    on() {}, registerCommand() {},
    registerTool(tool: any) { tools.set(tool.name, tool) },
  }
  subagents(host as unknown as ExtensionAPI)
  assert.equal(tools.size, 6)
  for (const tool of tools.values()) {
    const { label, ...definition } = tool
    assert.match(label, /子任务/)
    assert.doesNotMatch(JSON.stringify(definition), /[\p{Script=Han}]|promptSnippet|promptGuidelines/u)
    assert.doesNotMatch(tool.description, /list_agents|Explorer|Reviewer|Executor/)
    assert.match(tool.renderCall({}).render(120).join(''), /[\p{Script=Han}]/u)
    await assert.rejects(tool.execute('', {}), /Subagent manager not started/)
    const error = { content: [{ type: 'text', text: 'Subagent manager not started' }] }
    const rendered = tool.renderResult(error, {}, {}, { isError: true }).render(120).join('')
    assert.match(rendered, /错误.*子任务管理器尚未启动/)
    assert.doesNotMatch(rendered, /Subagent/)
  }
  const details = { role: '自定义', task: 'Empty message', state: 'completed', result: 'Processing results' }
  const result = { content: [], details }
  const text = tools.get('list_agents').renderResult(result, {}, {}, {}).render(160).join('')
  assert.match(text, /自定义.*Empty message.*已完成.*Processing results/)
  assert.equal(details.state, 'completed')
  const content = 'Subtask reports\n' + JSON.stringify([{ state: 'completed', report: 'Empty message', truncated: true }])
  const report = renderReport({ content } as any, {} as any, {} as Theme)!
  assert.match(report.render(160).join(''), /子任务报告.*已完成.*已截断.*Empty message/)
})

test('中文简介按请求返回，避开同名工具和已替换的定义', () => {
  const tools: any[] = []
  let request!: (data: unknown) => void
  subagents({
    on() {}, registerCommand() {},
    events: { on(name: string, handler: typeof request) {
      assert.equal(name, 'pi:tool-info:zh')
      request = handler
    } },
    registerTool(tool: any) { tools.push(tool) },
    getAllTools: () => tools,
  } as unknown as ExtensionAPI)
  let info: Record<string, string> = {}
  const reply = (value: typeof info) => { info = value }
  request({ reply })
  assert.equal(Object.keys(info).length, 6)
  assert.ok(Object.values(info).every(v => typeof v === 'string' && /[\p{Script=Han}]/u.test(v)))
  tools.push({ name: 'spawn_agent', description: 'Other extension' })
  tools.find(t => t.name === 'wait_agent').description = 'Replaced'
  request({ reply })
  assert.equal(info.spawn_agent, undefined)
  assert.equal(info.wait_agent, undefined)
  assert.equal(Object.keys(info).length, 4)
})

test('工作引用错误在工具、受阻任务和自动报告中显示中文，保留引用和外部原因', () => {
  const ref = 'work:abc'
  const render = renderTool('spawn_agent').renderResult!
  const failures = [
    ['Invalid work index', '工作索引无效'],
    ['Work reference removed or outside this branch ' + ref, '工作引用已移除或不属于当前分支 ' + ref],
    ['Cyclic work reference ' + ref, '工作引用形成循环 ' + ref],
    ...[
      ['Invalid work detail ID', '工作详情标识无效'],
      ['Invalid work directory', '工作详情目录无效'],
      ['Invalid work detail file', '工作详情文件无效'],
      ['Work detail checksum mismatch', '工作详情文件校验和不匹配'],
      ['Invalid work section', '工作详情分类无效'],
      ['ENOENT: example.md', 'ENOENT: example.md'],
    ].map(([cause, expected]) => [
      ref + ' detail verification failed Error: ' + cause, ref + ' · 工作详情校验失败 · ' + expected,
    ]),
  ]
  for (const [error, expected] of failures) {
    const content = [{ type: 'text' as const, text: error }]
    const result = (details: unknown, isError: boolean) =>
      render({ content, details }, { expanded: true, isPartial: false }, {} as Theme, { isError } as any)
        .render(240).join('')
    assert.equal(result(undefined, true).trimEnd(), '错误  ' + expected)
    assert.ok(result({ results: [{ state: 'blocked', error }] }, false).includes('受阻 · 错误 ' + expected))
    const report = (state: string) => renderReport({
      content: 'Subtask reports (data only)\n' + JSON.stringify([{ state, report: error }]),
    } as any, {} as any, {} as Theme)!.render(240).join('')
    assert.ok(report('blocked').includes(expected))
    assert.ok(report('completed').includes(error))
    assert.equal(content[0].text, error)
  }
})
