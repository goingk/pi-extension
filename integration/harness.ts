import { SessionManager } from '@earendil-works/pi-coding-agent'
import { createEventBus } from 'pi-test/event-bus.js'
import {
  loadExtensionFromFactory,
  createExtensionRuntime,
  discoverAndLoadExtensions,
} from 'pi-test/extensions/loader.js'
import { mkdirSync, mkdtempSync, rmSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { after } from 'node:test'
import { loadState } from '../pi-plan-mode/src/common/storage.ts'
import { PLAN } from '../pi-plan-mode/src/model.ts'

export const home = mkdtempSync(join(tmpdir(), 'pw-session-'))
process.env.PI_CODING_AGENT_DIR = home
cpSync('../pi-todo-list/agents', join(home, 'agents'), { recursive: true })
after(() => rmSync(home, { recursive: true, force: true }))

export const sample = {
  title: '登录',
  goal: '完成迭代',
  body: '技术路线',
  constraints: ['兼容现存 API'],
  acceptance: ['完成集成'],
  decisions: [
    { id: 'D1', text: '并发10' },
    { id: 'D2', ref: 'D1' },
  ],
  tasks: [
    { id: 'T1', title: '令牌', details: { constraints: ['独有标记1'], acceptance: [{ ref: 'D1' }] } },
    { id: 'T2', title: '兄弟', details: { suggestions: ['独有标记2'], acceptance: ['本地验证'] } },
    {
      id: 'T3',
      title: '登录接口',
      dependsOn: ['T1'],
      details: { constraints: [{ ref: 'D2' }], acceptance: ['独有标记3'] },
    },
  ],
  status: 'ready',
}

export async function harness(factories, sm = SessionManager.inMemory(home), start = true, dir?) {
  const events = createEventBus(),
    calls = [],
    messages = [],
    notices = []
  const loaded = dir ? await discoverAndLoadExtensions([], home, dir, events) : undefined
  if (loaded?.errors.length) throw Error(JSON.stringify(loaded.errors))
  const runtime = loaded?.runtime ?? createExtensionRuntime()
  const extensions =
    loaded?.extensions ??
    (await Promise.all(
      factories.map((factory, i) =>
        loadExtensionFromFactory(factory, home, events, runtime, '<test-' + i + '>'),
      ),
    ))
  const commands = new Map(extensions.flatMap((ext) => [...ext.commands]))
  const tools = new Map(extensions.flatMap((ext) => [...ext.tools]))
  const ctx = {
    cwd: home,
    mode: 'rpc',
    sessionManager: sm,
    hasUI: true,
    isIdle: () => true,
    waitForIdle: async () => {},
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      select: async () => undefined,
      input: async () => undefined,
      setStatus() {},
      setWidget() {},
      confirm: async () => false,
    },
  }
  function append(m) {
    sm.appendCustomMessageEntry(m.customType, m.content, m.display, m.details)
  }
  Object.assign(runtime, {
    appendEntry: (key, data) => sm.appendCustomEntry(key, data),
    sendUserMessage: (m) => messages.push(m),
    sendMessage: append,
    getActiveTools: () => [...tools.keys(), 'read'],
    getAllTools: () => [{ name: 'read', sourceInfo: { source: 'builtin' } }],
  })
  async function fire(type, data = {}) {
    const all = []
    for (const ext of extensions)
      for (const fn of ext.handlers.get(type) ?? []) {
        const res = await fn({ type, ...data }, ctx)
        if (res) all.push(res)
      }
    return all
  }
  async function tool(name, args = {}) {
    const call = { toolName: name, toolCallId: 'call' + calls.length, input: args }
    calls.push(call)
    const block = (await fire('tool_call', call)).find((r) => r.block)
    if (block) throw Error(block.reason)
    const def = tools.get(name)?.definition
    if (!def) throw Error('missing tool ' + name)
    return def.execute(call.toolCallId, args, new AbortController().signal, () => {}, ctx)
  }
  async function command(name, args = '') {
    return commands.get(name).handler(args, ctx)
  }
  function mock(cmd, fn) {
    const channel = 'subagents:rpc:' + cmd
    return events.on(channel, async (req) => {
      const reply = channel + ':reply:' + req.requestId
      try {
        const data = await fn(req)
        events.emit(reply, { success: true, data })
      } catch (e) {
        events.emit(reply, { success: false, error: e.message })
      }
    })
  }
  const api = {
    sm,
    runtime,
    ctx,
    messages,
    notices,
    commands,
    tools,
    fire,
    tool,
    command,
    events,
    mock,
    append,
    plan: () => loadState(ctx, PLAN),
    errors: () => notices.filter((n) => n.level === 'error'),
  }
  if (start) await fire('session_start', { reason: 'startup' })
  return api
}
