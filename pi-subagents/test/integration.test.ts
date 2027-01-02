import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type {
  AgentSession,
  AgentSessionRuntime,
  ExtensionUIContext,
  KeybindingsManager,
  Theme,
} from '@earendil-works/pi-coding-agent'
import type { Component, TUI } from '@earendil-works/pi-tui'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { Type } from 'typebox'

function latest(ctx: TranscriptContext) {
  const result = ctx.messages.findLast((message) => message.role === 'toolResult')
  assert.ok(result && !result.isError, JSON.stringify(result))
  const text = result.content[0]
  assert.ok(text.type === 'text')
  return JSON.parse(text.text)
}

async function fixture(
  t: TestContext,
  mode: 'rpc' | 'print' | 'tui',
  ui?: Partial<ExtensionUIContext>,
  planPath?: string,
  hideWait?: () => boolean,
) {
  const root = mkdtempSync(join(tmpdir(), 'pi-subagents-sdk-'))
  const agentDir = join(root, 'agent')
  const cwd = join(root, 'project')
  mkdirSync(agentDir)
  mkdirSync(cwd)
  mkdirSync(join(cwd, '.git'))
  const env = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE }
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PI_OFFLINE = '1'
  let active: AgentSessionRuntime | undefined
  t.after(async () => {
    try {
      await active?.dispose()
    } finally {
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  const {
    createAgentSessionFromServices,
    createAgentSessionRuntime,
    createAgentSessionServices,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    getAgentDir,
  } = await import('@earendil-works/pi-coding-agent')
  const {
    fauxAssistantMessage: reply,
    fauxProvider,
    fauxToolCall,
    getCurrentTools,
  } = await import('@earendil-works/pi-ai')
  const { default: subagents } = await import('../src/index.ts')
  assert.equal(getAgentDir(), agentDir)
  const planner = fauxProvider({ provider: 'test-parent' })
  const worker = fauxProvider({ provider: 'test-child' })
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  modelRuntime.registerNativeProvider(planner.provider)
  modelRuntime.registerNativeProvider(worker.provider)
  const runtime = await createAgentSessionRuntime(
    async ({ sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } }),
        resourceLoaderOptions: {
          noExtensions: true,
          noContextFiles: true,
          noSkills: true,
          noThemes: true,
          noPromptTemplates: true,
          extensionFactories: [subagents, pi => {
            if (hideWait) pi.registerTool({
              name: 'test_loadout', label: 'Test', description: 'Test', parameters: Type.Object({}),
              prepareLoadout: () => ({ hiddenDeclarations: hideWait() ? ['wait_agent'] : [] }),
              async execute() { return { content: [], details: {} } },
            })
          }],
          additionalExtensionPaths: planPath ? [resolve(planPath)] : [],
        },
      })
      const result = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: planner.getModel(),
        thinkingLevel: 'off',
        noTools: 'builtin',
      })
      return { ...result, services, diagnostics: services.diagnostics }
    },
    { cwd, agentDir, sessionManager: SessionManager.create(cwd, join(agentDir, 'sessions')) },
  )

  const errors: string[] = []
  active = runtime
  const bind = (session: AgentSession) =>
    session.bindExtensions({
      mode,
      onError: (e) => errors.push(e.error),
      uiContext: ui && { ...session.extensionRunner.getUIContext(), ...ui },
    })
  runtime.setRebindSession(bind)
  await bind(runtime.session)
  const original = runtime.session.sessionFile
  assert.ok(original)
  writeFileSync(
    join(agentDir, 'subagents', 'Explorer.md'),
    [
      '---',
      'description: Test',
      'model: test-child/faux-1',
      'thinking: off',
      'tools: [read]',
      '---',
      '仅调查当前任务。',
    ].join('\n'),
  )
  const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    reply(fauxToolCall(name, args), { stopReason: 'toolUse' })
  const execute = async (name: string, args: object) => {
    const entry = runtime.session.agent.state.tools.find((tool) => tool.name === name)
    assert.ok(entry, name)
    return (await entry.execute('test-' + name, args)).details
  }
  return { cwd, agentDir, runtime, planner, worker, reply, tool, execute, original, getCurrentTools, errors }
}

test('Pi SDK 派发、等待、同一 ID 续接和切换会话后自动恢复', { timeout: 30_000 }, async (t) => {
  const { runtime, planner, worker, reply, tool, execute, original, getCurrentTools, errors } = await fixture(
    t,
    'rpc',
  )
  let id = ''
  const reports: string[] = []
  const childInputs: string[] = []
  worker.setResponses([
    (ctx) => {
      assert.deepEqual(
        getCurrentTools(ctx.messages).map((t) => t.name),
        ['read'],
      )
      childInputs.push(JSON.stringify(ctx.messages))
      return reply('第一轮报告')
    },
    (ctx) => {
      childInputs.push(JSON.stringify(ctx.messages))
      return reply('第二轮报告')
    },
  ])
  planner.setResponses([
    tool('spawn_agent', { role: 'Explorer', task: '检查连接池' }),
    (ctx) => {
      id = latest(ctx).id
      const tools = getCurrentTools(ctx.messages).map(t => t.name)
      assert.ok(tools.includes('wait_agent') && tools.includes('followup_agent'))
      assert.doesNotMatch(getCurrentTools(ctx.messages).find(t => t.name === 'spawn_agent')!.description, /wait_agent/)
      return tool('wait_agent', { ids: [id], timeout: 5000 })
    },
    (ctx) => {
      reports.push(latest(ctx).results[0].result)
      assert.ok(!getCurrentTools(ctx.messages).some(t => t.name === 'stop_agent' || t.name === 'wait_agent'))
      return tool('followup_agent', { id, message: '追加边界检查' })
    },
    (ctx) => {
      assert.equal(latest(ctx).run, 2)
      assert.ok(getCurrentTools(ctx.messages).some(t => t.name === 'wait_agent'))
      return tool('wait_agent', { ids: [id], mode: 'all', timeout: 5000 })
    },
    (ctx) => {
      reports.push(latest(ctx).results[0].result)
      return reply('验收完毕')
    },
  ])
  await runtime.session.prompt('主会话私有内容')
  assert.deepEqual(reports, ['第一轮报告', '第二轮报告'], JSON.stringify(runtime.session.messages))
  assert.match(childInputs[0], /检查连接池/)
  assert.doesNotMatch(childInputs[0], /主会话私有内容/)
  assert.match(childInputs[1], /第一轮报告/)
  assert.equal(childInputs[1].split('追加边界检查').length - 1, 1)
  assert.equal((await execute('list_agents', { id, run: 1 })).result, '第一轮报告')

  // Hold a real child request until Pi aborts it on session replacement.
  let started = false
  let aborted = false
  worker.appendResponses([
    async (_ctx, options) => {
      assert.ok(options?.signal)
      started = true
      await once(options.signal, 'abort', { signal: AbortSignal.timeout(5000) })
      aborted = true
      return reply('', { stopReason: 'aborted' })
    },
    (ctx) => {
      assert.match(JSON.stringify(ctx.messages), /第二轮报告/)
      return reply('恢复后报告')
    },
  ])
  assert.equal((await execute('followup_agent', { id, message: '继续检查未完成部分' })).run, 3)
  await t.waitFor(() => assert.ok(started), { timeout: 5000 })
  assert.equal((await runtime.newSession()).cancelled, false)
  assert.ok(aborted)
  assert.deepEqual((await execute('list_agents', {})).tasks, [])
  assert.equal((await runtime.switchSession(original)).cancelled, false)
  const { results } = await execute('wait_agent', { ids: [id], timeout: 5000 })
  assert.equal(results[0]?.result, '恢复后报告', JSON.stringify(results))
  assert.equal(results[0].run, 3)
  assert.equal(worker.state.callCount, 4)
  assert.equal(planner.state.callCount, 5)
  assert.deepEqual(errors, [])
})

test('仅在等待工具已授权且因无任务隐藏时提示派发后可等待', async t => {
  let hidden = false
  const { runtime, planner, reply, getCurrentTools, errors } = await fixture(t, 'rpc', undefined, undefined, () => hidden)
  const descriptions: string[] = []
  const probe = (ctx: TranscriptContext) => {
    const tools = getCurrentTools(ctx.messages)
    assert.ok(!tools.some(t => t.name === 'wait_agent'))
    descriptions.push(tools.find(t => t.name === 'spawn_agent')!.description)
    return reply('checked')
  }
  planner.setResponses([probe, probe, probe, probe])
  await runtime.session.prompt('initial')
  hidden = true
  await runtime.session.prompt('hidden by loadout')
  hidden = false
  runtime.session.setActiveToolsByName(['spawn_agent'])
  await runtime.session.prompt('disabled')
  runtime.session.setActiveToolsByName(['spawn_agent', 'wait_agent'])
  await runtime.session.prompt('enabled')
  assert.deepEqual(descriptions.map(s => s.includes('wait_agent')), [true, false, false, true])
  assert.deepEqual(errors, [])
})

test('同轮自动回传和等待只展示一次长报告，显式查询保留全文', async t => {
  const { runtime, planner, worker, reply, tool, errors } = await fixture(t, 'print')
  const report = 'evidence '.repeat(100).trim()
  let id = ''
  worker.setResponses([reply(report)])
  planner.setResponses([
    tool('spawn_agent', { role: 'Explorer', task: 'inspect' }),
    ctx => { id = latest(ctx).id; return reply('pending') },
    ctx => {
      assert.ok(JSON.stringify(ctx.messages.at(-1)).includes(report))
      return tool('wait_agent', { ids: [id] })
    },
    ctx => {
      const row = latest(ctx).results[0]
      assert.equal(row.id, id)
      assert.match(row.result, /Same report/)
      return tool('list_agents', { id, run: 1 })
    },
    ctx => { assert.equal(latest(ctx).result, report); return reply('done') },
  ])
  await runtime.session.prompt('Inspect')
  assert.equal(planner.state.callCount, 5, JSON.stringify(runtime.session.messages.at(-1)))
  const wait = runtime.session.messages.find(m => m.role === 'toolResult' && m.toolName === 'wait_agent')
  assert.ok(wait?.role === 'toolResult' && JSON.stringify(wait.content).includes(report))
  assert.deepEqual(errors, [])
})

for (const mode of ['rpc', 'print'] as const) {
  test(`Pi SDK ${mode} 无需主动等待，首轮及追加轮分别触发一次自动报告`, { timeout: 20_000 }, async (t) => {
    const { runtime, planner, worker, reply, tool, errors } = await fixture(t, mode)
    const { session } = runtime
    let id = ''
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    worker.setResponses([
      async () => {
        if (mode === 'rpc') await gate
        return reply('第一次完成')
      },
      reply('第二次完成'),
    ])
    planner.setResponses([
      tool('spawn_agent', { role: 'Explorer', task: '检查异常分支' }),
      (ctx) => {
        id = latest(ctx).id
        return reply('主会话先处理其他工作')
      },
      (ctx) => {
        assert.match(JSON.stringify(ctx.messages.at(-1)), /第一次完成/)
        return tool('followup_agent', { id, message: '继续检查边界' })
      },
      (ctx) => {
        assert.equal(latest(ctx).run, 2)
        return reply('已补充要求')
      },
      (ctx) => {
        assert.match(JSON.stringify(ctx.messages.at(-1)), /第二次完成/)
        return reply('两轮均已验收')
      },
    ])
    try {
      await session.prompt('派发后先结束本轮')
      if (mode === 'rpc') assert.equal(planner.state.callCount, 2)
    } finally {
      release()
    }
    if (mode === 'rpc') {
      await t.waitFor(() => assert.ok(planner.state.callCount >= 5), { timeout: 5000 })
      await session.waitForIdle()
    }
    assert.equal(planner.state.callCount, 5, JSON.stringify(session.messages))
    assert.equal(worker.state.callCount, 2)
    const reports = session.messages.filter((m) => m.role === 'custom' && m.customType === 'pi-subagents/result')
    assert.equal(reports.length, 2)
    assert.match(JSON.stringify(session.messages.at(-1)), /两轮均已验收/)
    assert.deepEqual(errors, [])
  })
}

for (const trigger of ['主界面 Esc', '单独 abort', '面板 Esc'] as const) {
  test(
    `Pi SDK TUI ${trigger} 后${trigger === '主界面 Esc' ? '停止' : '保留'}运行中的子任务`,
    { timeout: 20_000 },
    async (t) => {
      const { getKeybindings } = await import('@earendil-works/pi-tui')
      let key: Parameters<ExtensionUIContext['onTerminalInput']>[0] | undefined
      let panel: Component | undefined
      const { runtime, execute, planner, worker, tool, reply, errors, getCurrentTools } = await fixture(t, 'tui', {
        onTerminalInput(listener) {
          key = listener
          return () => {
            key = undefined
          }
        },
        custom(factory, options) {
          assert.ok(options?.overlay)
          const tui = { terminal: { rows: 24 }, requestRender() {} } as TUI
          const theme = { fg: (_: string, text: string) => text } as Theme
          return new Promise((resolve, reject) => {
            Promise.resolve(factory(tui, theme, getKeybindings() as KeybindingsManager, resolve)).then(
              (component) => {
                panel = component
              },
              reject,
            )
          })
        },
      })
      let id = ''
      let childReady = false
      let childAborted = false
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const { session } = runtime
      planner.setResponses([
        tool('spawn_agent', { role: 'Explorer', task: '独立检查' }),
        async (ctx, options) => {
          id = latest(ctx).id
          assert.ok(options?.signal)
          await once(options.signal, 'abort', { signal: AbortSignal.timeout(7000) })
          return reply('', { stopReason: 'aborted' })
        },
      ])
      worker.setResponses([
        async (_ctx, options) => {
          assert.ok(options?.signal)
          childReady = true
          await Promise.race([gate, once(options.signal, 'abort', { signal: AbortSignal.timeout(7000) })])
          childAborted = options.signal.aborted
          return childAborted ? reply('', { stopReason: 'aborted' }) : reply('独立完成')
        },
        reply('显式恢复完成'),
      ])
      const run = session.prompt('启动长任务')
      try {
        await t.waitFor(() => assert.ok(childReady && id), { timeout: 5000 })
        assert.ok(key)
        if (trigger === '面板 Esc') {
          const command = session.prompt('/agents')
          await t.waitFor(() => assert.ok(panel), { timeout: 2000 })
          assert.match(panel!.render(90).join('\n'), /独立检查/)
          key('\x1b')
          panel!.handleInput!('\x1b')
          await command
          assert.ok(session.isStreaming)
        } else if (trigger === '主界面 Esc') key('\x1b')
        await session.abort()
        await run
      } finally {
        release()
      }
      const wait = async () => (await execute('wait_agent', { ids: [id], timeout: 3000 })).results[0]
      const result = await wait()
      if (trigger === '主界面 Esc') {
        assert.equal(result?.state, 'stopped', JSON.stringify(result))
        assert.ok(childAborted)
        await assert.rejects(execute('followup_agent', { id, message: '不要自动唤醒' }), /Message rejected in state stopped/)
        const visible: boolean[] = []
        const probe = (ctx: TranscriptContext) => {
          visible.push(getCurrentTools(ctx.messages).some(t => t.name === 'resume_agent'))
          return reply('checked')
        }
        planner.setResponses([probe, probe])
        await session.prompt('check stopped')
        await execute('resume_agent', { id })
        assert.equal((await wait()).result, '显式恢复完成')
        await session.prompt('check recovered')
        assert.deepEqual(visible, [true, false])
      } else {
        assert.equal(result?.result, '独立完成', JSON.stringify(result))
        assert.equal(childAborted, false)
      }
      assert.deepEqual(errors, [])
    },
  )
}
test('真实共享目录中的五步委派和可选规划模式集成', { timeout: 30000 }, async (t) => {
  const { runtime, worker, reply, tool, execute, cwd, agentDir, errors } = await fixture(
    t,
    'rpc',
    undefined,
    process.env.PI_PLAN_MODE_PATH,
  )
  for (const role of ['Explorer', 'Executor', 'Reviewer']) {
    const template = readFileSync(resolve('templates', role + '.md'), 'utf8')
    writeFileSync(
      join(agentDir, 'subagents', role + '.md'),
      template.replace(/model: .+/, 'model: test-child/faux-1').replace(/thinking: .+/, 'thinking: off'),
    )
  }
  const file = join(cwd, 'value.js')
  writeFileSync(file, 'export const n=0')
  const report = async (id: string, text: string) => {
    const r = await execute('wait_agent', { ids: [id], timeout: 5000 })
    assert.equal(r.results[0]?.result, text, JSON.stringify(r))
  }
  worker.setResponses([
    tool('read', { path: 'value.js' }),
    reply('found zero'),
    tool('write', { path: 'value.js', content: 'export const n=1' }),
    reply('patched'),
    tool('read', { path: 'value.js' }),
    reply('add test'),
    tool('write', { path: 'test.js', content: 'import {n} from "./value.js"; if(n!==1) throw Error()' }),
    reply('test added'),
    tool('read', { path: 'test.js' }),
    reply('approved'),
  ])
  const explorer = await execute('spawn_agent', { role: 'Explorer', task: 'inspect' })
  await report(explorer.id, 'found zero')
  const executor = await execute('spawn_agent', { role: 'Executor', task: 'fix' })
  await report(executor.id, 'patched')
  assert.equal(readFileSync(file, 'utf8'), 'export const n=1')
  const reviewer = await execute('spawn_agent', { role: 'Reviewer', task: 'review' })
  await report(reviewer.id, 'add test')
  await execute('followup_agent', { id: executor.id, message: 'add test' })
  await report(executor.id, 'test added')
  await execute('followup_agent', { id: reviewer.id, message: 're-check' })
  await report(reviewer.id, 'approved')
  assert.match(readFileSync(join(cwd, 'test.js'), 'utf8'), /n!==1/)
  if (!process.env.PI_PLAN_MODE_PATH) return
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  worker.appendResponses([
    async () => {
      started.resolve()
      await release.promise
      return tool('write', { path: 'background.txt', content: 'ok' })
    },
    reply('background done'),
  ])
  const background = await execute('spawn_agent', { role: 'Executor', task: 'continue' })
  await started.promise
  await runtime.session.prompt('/plan start')
  assert.ok(runtime.session.sessionManager.getBranch().some((e: any) => e.customType === 'pw:plan:v2'))
  release.resolve()
  await report(background.id, 'background done')
  assert.equal(readFileSync(join(cwd, 'background.txt'), 'utf8'), 'ok')
  assert.deepEqual(errors, [])
})

test('Pi SDK 仅在子会话仍可见相同完整索引时省去续接副本', async t => {
  const { runtime, agentDir, worker, reply, execute } = await fixture(t, 'print')
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const { workRef } = await import('../src/work-refs.ts')
  const sm = runtime.session.sessionManager
  const owner = sm.getSessionId()
  const group = 'test'
  const publish = (title: string) => sm.appendCustomEntry('work:index:v1', {
    pw: 1, owner, value: { group, items: [{ id: 'A', title, revision: 1 }] },
  })
  const requests: string[][] = []
  const probe = (ctx: TranscriptContext) => {
    requests.push(ctx.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content)))
    return reply('done')
  }
  worker.setResponses(Array(8).fill(probe))
  publish('original')
  const { id } = await execute('spawn_agent', { role: 'Explorer', task: 'inspect', refs: [workRef(group, 'A')] })
  const wait = async () => {
    const row = (await execute('wait_agent', { ids: [id], timeout: 5000 })).results[0]
    assert.equal(row?.state, 'completed', JSON.stringify(row))
  }
  const more = async (message: string) => {
    await execute('followup_agent', { id, message })
    await wait()
    return requests.at(-1)!.at(-1)!
  }
  await wait()
  assert.match(requests[0][0], /Work index/)
  assert.doesNotMatch(await more('again'), /Work index/)
  assert.match(requests[1].at(-1)!, /again/)
  assert.doesNotMatch(await more('third'), /Work index/)
  assert.equal(requests[2].filter(text => text.includes('Work index')).length, 1)
  const file = join(agentDir, 'subagents', 'state', owner, 'tasks.json')
  const childPath = JSON.parse(readFileSync(file, 'utf8')).tasks[0].childFile
  const child = SessionManager.open(childPath)
  const users = child.getBranch().filter(e => e.type === 'message' && e.message.role === 'user')
  assert.equal(users.filter(e => JSON.stringify(e).includes('Work index')).length, 3)
  child.appendCompaction('summary without work details', null, 500)
  assert.match(await more('after compaction'), /Work index/)
  const edited = SessionManager.open(childPath)
  const last = edited.getBranch().findLast(e => e.type === 'message' && e.message.role === 'user')!
  edited.appendContextEdit(last.id, { content: 'index removed externally' })
  assert.match(await more('after context edit'), /Work index/)
  const roleFile = join(agentDir, 'subagents', 'Explorer.md')
  writeFileSync(roleFile, readFileSync(roleFile, 'utf8').replace('tools: [read]', 'tools: []'))
  assert.match(await more('permission change'), /No read access/)
  publish('revised')
  assert.match(await more('changed'), /revised/)
  publish('original')
  assert.match(await more('reverted'), /original/)
})

test('Pi SDK 工作引用错误与交接保持英文，终端标签和嵌套错误显示中文', { timeout: 20_000 }, async t => {
  const { runtime, agentDir, planner, worker, reply, tool, getCurrentTools, errors } = await fixture(t, 'rpc')
  const { workRef } = await import('../src/work-refs.ts')
  const session = runtime.session
  const sm = session.sessionManager
  const owner = sm.getSessionId()
  const dir = join(agentDir, 'task-details', owner)
  mkdirSync(dir, { recursive: true })
  const raw = '# 任务详情\n\n## 必须遵守\nKeep input intact.\n## 实现建议\nOther section.\n## 验收细节\n'
  const hash = createHash('sha256').update(raw).digest('hex')
  const file = join(dir, hash + '.md')
  writeFileSync(file, 'corrupted')
  const group = 'demo'
  const ref = workRef(group, 'A')
  const detail = { revision: 1, hash, counts: { constraints: 1, suggestions: 1, acceptance: 0 }, refs: [] }
  const items = [{ id: 'A', title: 'Check input', revision: 1, detail }]
  sm.appendCustomEntry('work:index:v1', { pw: 1, owner, value: { group, items } })
  const spawn = (key: string) => tool('spawn_agent', { role: 'Explorer', task: 'Inspect', refs: [key], refsOnly: true })
  const failures: string[] = []
  const capture = (ctx: TranscriptContext) => {
    const result = ctx.messages.findLast(m => m.role === 'toolResult')
    assert.ok(result?.isError)
    assert.equal(result.content[0].type, 'text')
    failures.push(result.content[0].text)
  }
  const child: string[] = []
  worker.setResponses([
    ctx => {
      const user = ctx.messages.find(m => m.role === 'user')
      assert.ok(user)
      const text = typeof user.content === 'string' ? user.content : user.content.map(c => c.type === 'text' ? c.text : '').join('')
      child.push(text)
      assert.deepEqual(getCurrentTools(ctx.messages).map(t => t.name), ['read'])
      assert.match(JSON.stringify(ctx.messages), /Only assigned work sections/)
      const index = JSON.parse(text.split('\n').find(line => line.startsWith('{"index":'))!).index[0]
      assert.equal(index.ref, ref)
      assert.deepEqual(index.counts, { constraints: 1, suggestions: 1 })
      assert.ok(!index.path && !index.ranges && !text.includes(hash))
      return tool('read', { path: index.ref + '/constraints' })
    },
    ctx => {
      const result = ctx.messages.findLast(m => m.role === 'toolResult')
      assert.ok(result && !result.isError)
      child.push(JSON.stringify(result.content))
      return reply('Checked')
    },
  ])
  planner.setResponses([
    ctx => {
      const declared = getCurrentTools(ctx.messages)
      assert.deepEqual(declared.map(t => t.name).sort(), ['list_agents', 'spawn_agent'])
      assert.ok(!declared.some(t => t.name === 'resume_agent' || t.name === 'send_message'))
      const role = (declared.find(t => t.name === 'spawn_agent')!.parameters as any).properties.role
      assert.ok(role.enum.includes('Explorer'))
      assert.match(role.description, /Explorer: Test/)
      assert.doesNotMatch(JSON.stringify(declared), /[\p{Script=Han}]/u)
      return spawn('missing')
    },
    ctx => { capture(ctx); return spawn(ref) },
    ctx => {
      capture(ctx)
      writeFileSync(file, raw)
      return spawn(ref)
    },
    ctx => tool('wait_agent', { ids: [latest(ctx).id], timeout: 5000 }),
    ctx => { assert.equal(latest(ctx).results[0].result, 'Checked'); return reply('Done') },
  ])
  await session.prompt('Inspect')
  assert.deepEqual(failures, [
    'Work reference removed or outside this branch missing',
    ref + ' detail verification failed Error: Work detail checksum mismatch',
  ])
  const def = session.getToolDefinition('spawn_agent')!
  assert.equal(def.label, '派发子任务')
  const rendered = def.renderResult!(
    { content: [{ type: 'text', text: failures[1] }], details: undefined },
    { expanded: true, isPartial: false }, {} as Theme, { isError: true } as any,
  ).render(200).join('')
  assert.equal(rendered.trimEnd(), '错误  ' + ref + ' · 工作详情校验失败 · 工作详情文件校验和不匹配')
  assert.equal(child.length, 2)
  assert.match(child[0], /Work index/)
  assert.match(child[1], /Keep input intact/)
  assert.doesNotMatch(child[1], /Other section|more lines in file/)
  assert.doesNotMatch(child.join('\n').replaceAll(JSON.stringify(file), ''), /[\p{Script=Han}]/u)
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.deepEqual(errors, [])
})
