import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  DefaultResourceLoader,
  AgentSessionRuntime,
  SessionManager,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent'
import { home, sample } from './harness.ts'
import planMode from '../pi-plan-mode/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'
import { registerDelegation } from '../pi-todo-list/src/delegate.ts'
import { detailPath, loadState, makeDetail } from '../pi-plan-mode/src/common/storage.ts'
import { PLAN } from '../pi-plan-mode/src/model.ts'

// Use Pi's actual agent loop, tool parser, extension loader and slash command dispatcher.
// No provider credentials or requests. The only simulated side is the completion stream.
const tool = (name, args) => ({ type: 'toolCall', id: 'fixture-' + name, name, arguments: args })
const answer = { type: 'text', text: '模拟回复' }
async function waitFor(fn, label) {
  for (let i = 0; i < 300; i++) {
    if (fn()) return
    await pause(40)
  }
  throw Error('timed out: ' + label)
}
async function createFixture(factories, reply, extensionPaths = []) {
  const errors = [],
    notes = [],
    requests = []
  const rt = await ModelRuntime.create({
    authPath: join(home, 'auth.json'),
    modelsStorePath: join(home, 'catalog'),
    modelsPath: null,
    allowModelNetwork: false,
  })
  rt.hasConfiguredAuth = () => true
  rt.getAvailableSnapshot = () => rt.getModels()
  const model = rt.getModel('openai-codex', 'gpt-6.2-sol')
  assert.ok(model)
  rt.streamSimple = (model, context, options) => {
    const stream = createAssistantMessageEventStream()
    const request = { model: model.id, context: structuredClone(context), reasoning: options?.reasoning }
    requests.push(request)
    const block = reply(request, requests.length - 1) ?? answer,
      stopReason = block.type === 'toolCall' ? 'toolUse' : 'stop'
    const msg = {
      role: 'assistant',
      content: [block],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 50,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 60,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: Date.now(),
      stopReason,
    }
    stream.push({ type: 'start', partial: { ...msg, content: [] } })
    stream.push({ type: 'done', reason: stopReason, message: msg })
    stream.end()
    return stream
  }
  const services = { cwd: home, agentDir: home }
  const make = async ({ sessionManager, sessionStartEvent }) => {
    const resourceLoader = new DefaultResourceLoader({
      ...services,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPrompt: '父动态系统提示禁止继承',
      extensionFactories: factories,
      additionalExtensionPaths: extensionPaths,
    })
    await resourceLoader.reload()
    const result = await createAgentSession({
      ...services,
      model,
      modelRuntime: rt,
      sessionManager,
      sessionStartEvent,
      resourceLoader,
    })
    assert.deepEqual(result.extensionsResult.errors, [])
    return { ...result, services, diagnostics: [] }
  }
  const first = await make({ sessionManager: SessionManager.inMemory(home) })
  const runtime = new AgentSessionRuntime(first.session, services, make)
  const bind = (session) =>
    session.bindExtensions({
      mode: 'rpc',
      onError: (e) => errors.push(e.error),
      uiContext: {
        setWidget() {},
        setStatus() {},
        onTerminalInput: () => () => {},
        notify: (m, level) => {
          notes.push(m)
          if (level === 'error') errors.push(m)
        },
        select: async () => undefined,
        input: async () => undefined,
        confirm: async () => true,
      },
      commandContextActions: { newSession: (opts) => runtime.newSession(opts) },
    })
  runtime.setRebindSession(bind)
  await bind(first.session)
  return { runtime, requests, notes, errors }
}
test('Pi AgentSessionRuntime actually handles read-only tools, approved state and /plan fresh', async (t) => {
  const { runtime, requests, errors } = await createFixture(
    [planMode, questionnaire],
    (_, i) =>
      [
        tool('write', { path: join(home, 'blocked.md'), content: 'denied' }),
        tool('plan_submit', sample),
        answer,
        answer,
      ][i],
  )
  t.after(() => runtime.session.dispose())
  const orig = runtime.session
  assert.ok(orig.extensionRunner.getCommand('plan'))
  assert.ok(orig.getActiveToolNames().includes('plan_submit'))
  await orig.prompt('/plan start')
  await orig.prompt('标记_父上下文')
  assert.equal(existsSync(join(home, 'blocked.md')), false)
  assert.match(JSON.stringify(requests[1].context.messages), /只读调查/)
  assert.equal(loadState(orig, PLAN)?.status, 'ready', JSON.stringify(orig.messages.slice(-2)))
  await orig.prompt('/plan approve')
  assert.equal(loadState(orig, PLAN).status, 'saved')
  assert.equal(requests.length, 3)
  await orig.prompt('/plan fresh')
  await waitFor(() => requests.length > 3 || errors.length > 0, 'fresh execution ' + JSON.stringify(errors))
  assert.deepEqual(errors, [])
  assert.notEqual(runtime.session, orig)
  const plan = loadState(runtime.session, PLAN)
  assert.equal(plan.status, 'running')
  assert.match(readFileSync(detailPath(runtime.session, plan.tasks[0].detail), 'utf8'), /独有标记1/)
  const prompt = JSON.stringify(requests[3].context.messages)
  assert.doesNotMatch(prompt, /标记_父上下文|独有标记|plan receive/)
  assert.match(prompt, /开始执行已批准/)
  await runtime.session.agent.waitForIdle()
})

test('real pi-subagents uses a fresh workflow role, with an opt-in detail read only on the second request', async (t) => {
  let job, reported
  const delegated = (pi) =>
    registerDelegation(pi, {
      get: (c, id) => {
        if (!job)
          job = {
            listId: 'L',
            goal: '测试目标',
            constraints: ['共用边界'],
            parents: [],
            task: {
              id,
              title: '独立任务',
              dependsOn: [],
              status: 'pending',
              detail: makeDetail(c, { constraints: ['单项详情唯一标记'] }),
            },
          }
        return job
      },
      bind: (c, id, agentId) => {
        job.task.agentId = agentId
      },
      report: (_c, _id, _agent, ok, summary) => {
        reported = { ok, summary }
      },
    })
  let childTurns = 0
  const { runtime, errors, requests } = await createFixture(
    [delegated],
    (req, i) => {
      if (i === 0) return tool('todo_delegate', { id: 'T3' })
      if (req.model === 'deepseek-v4.1-flash' && childTurns++ === 0) {
        const message = req.context.messages.find((m) => m.role === 'user')
        const raw = typeof message.content === 'string' ? message.content : message.content[0].text
        const line = raw.split('\n').find((l) => l.startsWith('{"version":'))
        if (line) return tool('read', { path: JSON.parse(line).task.path })
      }
      return answer
    },
    [resolve('node_modules/@tintinweb/pi-subagents/src/index.ts')],
  )
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  assert.deepEqual(errors, [])
  await session.prompt('父历史禁止继承_秘密标记')
  const result = session.messages.find((m) => m.role === 'toolResult')
  assert.ok(result && !result.isError, JSON.stringify([result?.content, errors]))
  await waitFor(() => reported, 'waiting for isolated worker')
  const children = requests.filter((r) => r.model === 'deepseek-v4.1-flash')
  assert.equal(reported.ok, true, reported.summary)
  assert.ok(children.length > 0)
  assert.match(JSON.stringify(children[0].context.messages), /独立任务/)
  assert.match(JSON.stringify(children[0].context), /完成委派给你的单个任务/)
  assert.doesNotMatch(
    JSON.stringify(children[0].context),
    /父历史禁止继承|单项详情唯一标记|父动态系统提示禁止继承/,
  )
  assert.equal(children.length, 2)
  assert.match(JSON.stringify(children[1].context.messages), /单项详情唯一标记/)
  assert.deepEqual(errors, [])
})
