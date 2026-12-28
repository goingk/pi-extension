import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent'
import { permissions } from '../src/permissions.ts'
import { attachTools } from '../src/tools.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { visibleWidth } from '@earendil-works/pi-tui'
import { permissionRow, pickPermission } from '../src/ui-permissions.ts'

test('permission rows use registered metadata, sanitize controls and sort only the presentation', async () => {
  const row = (n, on, source, description) =>
    permissionRow({ n, on, base: false }, { sourceInfo: { source }, description }, true)
  const rows = [
    row('Agent', false, 'npm:@team/agents', 'Launch an agent'),
    row('todo_read', true, 'git\\github.com\\goingk\\pi-extension\\pi-todo-list', '读取清单'),
    row('read', true, 'builtin', 'Read \x1b[31mfiles\x1b[0m\nsafely'),
  ]
  const original = structuredClone(rows)
  let options
  const rpc = {
    mode: 'rpc',
    ui: {
      select: async (_, list) => {
        options = list
        return list[1]
      },
    },
  }
  assert.equal((await pickPermission(rpc, '工具', rows))?.n, 'read')
  assert.match(options[1], /✓ read.*Pi 内置.*Read files safely/)
  assert.match(options[2], /✓ todo_read.*pi-todo-list.*读取清单/)
  assert.match(options[3], /· Agent.*@team\/agents.*Launch an agent/)
  assert.deepEqual(rows, original)
  const skill = permissionRow(
    { n: 'zeta', on: true, base: true },
    {
      sourceInfo: {
        scope: 'project',
        source: 'local',
        baseDir: '/work/skills',
        path: '/work/skills/zeta/SKILL.md',
      },
      description: '项目技能',
    },
    true,
  )
  await pickPermission(rpc, '技能', [row('*', true), row('alpha', false), skill])
  assert.match(options[1], /✓ zeta.*项目 · zeta.*项目技能/)
  assert.match(options[2], /· alpha.*未提供说明/)
  assert.match(options[3], /默认允许/)
})

test('TUI follows the toggled item and paginates long names, descriptions and sources after resize', async () => {
  const id = 'workspace_helper_with_a_very_long_name_204'
  const rows = Array.from({ length: 15 }, (_, i) =>
    permissionRow({ n: 'search' + i, on: true, base: true }, undefined, true),
  )
  rows.push(
    permissionRow(
      { n: id, on: false, base: false },
      {
        sourceInfo: { source: 'npm:@owner/tools', path: '/work/src/index.ts' },
        description: '第一段\n' + '多行说明\n'.repeat(10) + '说明结尾\x1b[2J',
      },
      true,
    ),
  )
  const tui = { terminal: { rows: 40 }, requestRender() {} }
  let selected
  const ctx = {
    mode: 'tui',
    ui: {
      custom: async (factory) => {
        const component = factory(tui, { fg: (_, s) => s, bold: (s) => s }, {}, (r) => {
          selected = r
        })
        assert.match(component.render(100).join('\n'), /第一段/)
        tui.terminal.rows = 12
        const pages = []
        for (let i = 0; i < 13; i++) {
          const lines = component.render(28)
          assert.ok(lines.length <= 10)
          assert.ok(lines.every((line) => visibleWidth(line) <= 28))
          pages.push(lines.join(''))
          component.handleInput('\x1b[C')
        }
        const text = pages.join('')
        assert.match(text, /说明结尾/)
        assert.match(text, /\/work\/src\/index.ts/)
        assert.match(text, /@owner\/tools/)
        assert.match(text, /name_204/)
        assert.doesNotMatch(text, /\x1b\[2J/)
        component.handleInput('\x1b[D')
        component.handleInput(' ')
        return selected
      },
    },
  }
  assert.equal((await pickPermission(ctx, '权限', rows, id))?.n, id)
})

test('plan_read investigation requires both a host builtin and planning permission', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-plan-permissions-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = home
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(home, { recursive: true, force: true })
  })
  const views = ['ls', 'grep', 'find']
  const ctx = { cwd: home, hasUI: false }
  const settings = join(home, 'pi-plan-mode.json')
  for (const excludeTools of [undefined, views]) {
    const { session } = await createAgentSession({
      cwd: home, agentDir: home, sessionManager: SessionManager.inMemory(home), excludeTools,
    })
    t.after(() => session.dispose())
    const registered = session.getAllTools()
    const active = session.getActiveToolNames()
    let call, read
    const pi = {
      getCommands: () => [],
      getAllTools: () => registered,
      getActiveTools: () => active,
      on(name, handler) { if (name === 'tool_call') call = handler },
      registerTool(tool) { if (tool.name === 'plan_read') read = tool.execute },
    }
    const access = permissions(pi)
    attachTools(pi, () => ({ status: 'planning' }), () => {}, access)
    const invoke = (view) => read('probe', view === 'ls' ? { view } : { view, pattern: 'marker' }, undefined, undefined, ctx)
    const blocked = (view) => call({ toolName: 'plan_read', input: { view } }, ctx)?.block === true
    for (const value of [undefined, true, false]) {
      const tools = Object.fromEntries(views.map((name) => [name, value]))
      writeFileSync(settings, JSON.stringify({ tools }))
      access.refresh(ctx, true)
      for (const view of views) {
        assert.equal(active.includes(view), false)
        assert.equal(registered.some((tool) => tool.name === view), !excludeTools)
        const allowed = !excludeTools && value !== false
        assert.equal(blocked(view), !allowed)
        if (!allowed) await assert.rejects(invoke(view), /denied/i)
        else if (view === 'ls') assert.match((await invoke(view)).content[0].text, /pi-plan-mode.json/)
      }
    }
    // A stale active name, hidden entry or same-name extension cannot authorize a local builtin.
    writeFileSync(settings, JSON.stringify({ tools: { ls: true } }))
    access.refresh(ctx, true)
    pi.getActiveTools = () => ['ls']
    for (const entry of [undefined, { source: 'extension' }, { source: 'builtin', exposure: 'hidden' }]) {
      pi.getAllTools = () => entry ? [{ name: 'ls', sourceInfo: entry, exposure: entry.exposure }] : []
      assert.ok(blocked('ls'))
      await assert.rejects(invoke('ls'), /denied/i)
    }
  }
})

test('settings resolve optional summaries per opening and preserve metadata on conflicts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-plan-settings-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = home
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(home, { recursive: true, force: true })
  })
  let replies = [{ ask: '中文简介', bogus: 1 }]
  const pi = {
    getAllTools: () => [{ name: 'ask', description: 'Original', sourceInfo: { source: 'npm:pkg' } }],
    events: { emit(name, { reply }) {
      assert.equal(name, 'pi:tool-info:zh')
      replies.forEach(reply)
    } },
  }
  const access = permissions(pi)
  async function menu() {
    let row
    const answers = ['工具', '返回', '取消']
    await access.settings({ hasUI: true, mode: 'rpc', ui: { select: (_, options) => {
      if (options[0] === '返回') row = options.find((option) => option.includes('pkg'))
      return answers.shift()
    } } })
    return row
  }
  assert.match(await menu(), /pkg.*中文简介.*Original/)
  replies.push({ ask: '其他说明' })
  assert.doesNotMatch(await menu(), /中文简介|其他说明/)
  replies = [{ ask: '重载说明' }]
  assert.match(await menu(), /重载说明/)
  delete pi.events
  assert.match(await menu(), /pkg.*Original/)
})
