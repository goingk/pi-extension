import { execFileSync } from 'node:child_process'
import { basename } from 'node:path'
import { cpSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  getCurrentSystemMessage,
} from '@earendil-works/pi-ai'
import {
  createAgentSession,
  DefaultResourceLoader,
  AgentSessionRuntime,
  SessionManager,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent'
import { home, sample, currentPlan } from './harness.ts'
import planMode from '../pi-plan-mode/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'
import todo from '../pi-todo-list/src/index.ts'
import subagents from '../pi-subagents/src/index.ts'
import { makeDetail } from '../pi-todo-list/src/common/storage.ts'
import { readState } from '../pi-todo-list/src/state.ts'
import { publishGroup, workRef, registerSource, resolveWork } from '../pi-todo-list/src/work-refs.ts'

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
async function createFixture(
  factories,
  reply,
  extensionPaths = [],
  skills = [],
  initial = SessionManager.inMemory(home),
  excludeTools = [],
  { useDefaultPrompt = false, select = async () => undefined, modelKey } = {},
) {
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
  const model = modelKey ? rt.getModel(...modelKey) : rt.getModels()[0]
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
  const services = { cwd: home, agentDir: home, modelRuntime: rt }
  const make = async ({ sessionManager, sessionStartEvent }) => {
    const resourceLoader = new DefaultResourceLoader({
      ...services,
      noSkills: true,
      skillsOverride: () => ({ skills, diagnostics: [] }),
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      ...(useDefaultPrompt ? {} : { systemPrompt: '父动态系统提示禁止继承' }),
      extensionFactories: factories,
      additionalExtensionPaths: extensionPaths,
    })
    await resourceLoader.reload()
    const result = await createAgentSession({
      ...services,
      model,
      modelRuntime: rt,
      excludeTools,
      sessionManager,
      sessionStartEvent,
      resourceLoader,
    })
    assert.deepEqual(result.extensionsResult.errors, [])
    return { ...result, services, diagnostics: [] }
  }
  const first = await make({ sessionManager: initial })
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
        select,
        input: async () => undefined,
        confirm: async () => true,
      },
      commandContextActions: { newSession: (opts) => runtime.newSession(opts) },
    })
  runtime.setRebindSession(bind)
  await bind(first.session)
  return { runtime, requests, notes, errors }
}
test('Pi questionnaire rejects coerced values, projects paired answers and keeps complete session receipts', async (t) => {
  const name = 'ask_user_question'
  const question = { question: '文件格式？', options: ['CSV', { label: 'JSON', description: '保留类型' }] }
  const picks = ['2', '暂不回答', '提交回答']
  const { runtime, requests, errors } = await createFixture(
    [questionnaire],
    (_, i) => [
      { ...tool(name, { questions: [{ ...question, multiSelect: 'false' }] }), id: 'bad-input' },
      tool(name, { questions: [question, { question: '排序？', options: ['升序', '降序'] }] }),
      answer,
    ][i],
    [], [], undefined, [], { select: async () => picks.shift() },
  )
  t.after(() => runtime.session.dispose())
  await runtime.session.prompt('确认导出设置')
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 3)
  const declaration = getCurrentTools(requests[0].context.messages).find(t => t.name === name)
  assert.ok(declaration)
  const { description, parameters } = declaration
  assert.ok(JSON.stringify({ name, description, parameters }).length <= 900)
  const results = requests[2].context.messages.filter(m => m.role === 'toolResult')
  assert.equal(results[0].isError, true)
  assert.match(results[0].content[0].text, /boolean multiSelect/)
  assert.equal(results[1].toolCallId, 'fixture-' + name)
  assert.equal(results[1].content[0].text, '#1 "JSON"\n#2 Unanswered (no consent)')
  const saved = runtime.session.messages.findLast(m => m.role === 'toolResult')
  assert.match(saved.content[0].text, /文件格式？\nAnswer: "JSON"/)
  assert.match(saved.content[0].text, /排序？\nUnanswered/)
  assert.deepEqual(saved.details.unanswered, [1])
})

test('Pi accepts a bare question and one trailing write-in, while keeping the original call and answer', async t => {
  const raw = { question: '文件格式？', options: ['CSV', 'JSON', 'Other'] }
  const { runtime, requests, errors } = await createFixture(
    [questionnaire], (_, i) => i ? answer : tool('ask_user_question', raw), [], [], undefined, [], {
      select: async (title, options) => {
        if (title.startsWith('审阅问卷')) return '提交回答'
        assert.deepEqual(options, ['1. CSV', '2. JSON', '暂不回答', '3. 自定义回答…'])
        return options[1]
      },
    },
  )
  t.after(() => runtime.session.dispose())
  await runtime.session.prompt('确认格式')
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 2)
  const call = runtime.session.messages.find(m => m.role === 'assistant').content[0]
  assert.deepEqual(call.arguments, raw)
  assert.equal(requests[1].context.messages.findLast(m => m.role === 'toolResult').content[0].text, '#1 "JSON"')
})

test('Go DeepSeek respects host exclusions before and after implementation', async t => {
  const modelKey = ['opencode-go', 'deepseek-v4.1-flash']
  for (const exclude of [[], ['todo_edit', 'stop_agent', 'wait_agent']]) {
    const { runtime, requests, errors } = await createFixture(
      [todo, questionnaire, subagents, planMode], () => answer, [], [], undefined, exclude, { modelKey },
    )
    const s = runtime.session
    t.after(async () => {
      await s.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
      s.dispose()
    })
    const tools = () => getCurrentTools(requests.at(-1).context.messages)
    const names = () => tools().map(t => t.name)
    const execute = async (name, args) => {
      const entry = s.agent.state.tools.find(t => t.name === name)
      return JSON.parse((await entry.execute('test-' + name, args)).content[0].text)
    }
    await s.prompt('hello')
    for (const n of ['todo_get', 'todo_edit', 'wait_agent', 'stop_agent']) assert.ok(!names().includes(n))
    await s.prompt('/plan start')
    await s.prompt('plan')
    assert.ok(!names().includes('todo_create') && !names().includes('spawn_agent'))
    await execute('plan_write', sample)
    await s.prompt('/plan approve')
    await s.prompt('saved')
    assert.ok(!names().includes('todo_status') && !names().includes('wait_agent'))
    const count = requests.length
    await s.prompt('/plan implement')
    await waitFor(() => requests.length > count, 'start')
    await s.agent.waitForIdle()
    const running = tools()
    for (const n of ['todo_get', 'todo_edit', 'todo_status', 'followup_agent', 'wait_agent', 'stop_agent'])
      assert.equal(names().includes(n), !exclude.includes(n), n)
    assert.ok(!names().includes('resume_agent'))
    await execute('todo_create', { tasks: [{ title: 'test' }] })
    await s.prompt('after create')
    assert.deepEqual(tools(), running)
    await s.prompt('/plan archive')
    await s.prompt('archived')
    assert.ok(!names().includes('followup_agent') && !names().includes('stop_agent'))
    assert.deepEqual(errors, [])
  }
})

test('Pi AgentSessionRuntime actually handles read-only tools, approved state and /plan fresh', async (t) => {
  const { runtime, requests, errors } = await createFixture(
    [planMode, questionnaire],
    (_, i) =>
      [
        tool('write', { path: join(home, 'blocked.md'), content: 'denied' }),
        tool('plan_write', sample),
        answer,
        answer,
      ][i],
  )
  t.after(() => runtime.session.dispose())
  const orig = runtime.session
  assert.ok(orig.extensionRunner.getCommand('plan'))

  await orig.prompt('/plan start')
  await orig.prompt('标记_父上下文')
  assert.equal(existsSync(join(home, 'blocked.md')), false)
  assert.match(JSON.stringify(requests[1].context.messages), /Planning only\. Discuss and draft a plan for review/)
  const denied = orig.messages.find((m) => m.role === 'toolResult' && m.toolName === 'write')
  assert.equal(denied?.isError, true)
  assert.equal(getCurrentTools(requests[0].context.messages).some((t) => t.name === 'write'), false)
  assert.equal(currentPlan(orig)?.status, 'ready', JSON.stringify(orig.messages.slice(-2)))
  await orig.prompt('/plan approve')
  assert.equal(currentPlan(orig).status, 'saved')
  assert.equal(requests.length, 3)
  const approvalId = currentPlan(orig).approvalId
  assert.ok(approvalId)
  await orig.prompt('/plan fresh')
  await waitFor(() => requests.length > 3 || errors.length > 0, 'fresh execution ' + JSON.stringify(errors))
  assert.deepEqual(errors, [])
  assert.notEqual(runtime.session, orig)
  const plan = currentPlan(runtime.session)
  assert.equal(plan.status, 'running')
  assert.equal(plan.body, sample.body)
  const prompt = JSON.stringify(requests[3].context.messages)
  assert.doesNotMatch(prompt, /标记_父上下文|plan receive/)
  assert.equal(plan.approvalId, approvalId)
  assert.doesNotMatch(prompt, /Start approved plan/)
  assert.match(prompt, /Implement the approved plan\. Get reapproval before changing goals, constraints or acceptance criteria/)
  assert.match(prompt, /技术路线.*并发10/)
  const execution = runtime.session.messages.find((m) => m.customType === 'pw:mode:v2')
  assert.equal(execution.display, false)
  assert.ok(execution.content.includes(sample.body))
  assert.doesNotMatch(execution.content, /work:|selfRef/)
  assert.doesNotMatch(JSON.stringify(getCurrentSystemMessage(requests[3].context.messages).sections), /登录接口|完成迭代|技术路线|兼容现存 API/)
  assert.ok(getCurrentTools(requests[3].context.messages).some((t) => t.name === 'write'))
  await runtime.session.agent.waitForIdle()
  assert.equal(requests.length, 4)
  assert.deepEqual(errors, [])
})

test('real Pi filters tools and skills for planning without changing the normal loadout', async (t) => {
  const file = join(home, 'pi-plan-mode.json')
  const skills = ['design', 'deploy'].map((name) => {
    const filePath = join(home, name + '.md')
    writeFileSync(filePath, 'skill-body-' + name)
    return {
      name,
      filePath,
      baseDir: home,
      description: name + '-description',
      disableModelInvocation: false,
      sourceInfo: { path: filePath, source: 'test', scope: 'user', origin: 'top-level' },
    }
  })
  writeFileSync(
    file,
    JSON.stringify({
      tools: { ask_user_question: true, spawn_agent: true, list_agents: true, wait_agent: true },
      skills: { '*': false, design: true },
    }),
  )
  t.after(() => unlinkSync(file))
  const { runtime, requests, errors, notes } = await createFixture(
    [planMode, questionnaire, subagents],
    (_, i) => (i === 0 ? tool('read', { path: skills[1].filePath }) : answer),
    [],
    skills,
  )
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  const names = () => getCurrentTools(requests.at(-1).context.messages).map((t) => t.name)
  const catalog = () => getCurrentSystemMessage(requests.at(-1).context.messages).sections.skills
  const original = session.getActiveToolNames()
  assert.ok(original.includes('spawn_agent') && original.includes('write') && !original.includes('todo_list'))
  await session.prompt('/plan start')
  await session.prompt('/skill:deploy forbidden')
  assert.equal(requests.length, 0)
  assert.ok(notes.some((m) => m.includes('deploy')))
  await session.prompt('/skill:design allowed')
  assert.equal(requests.length, 2)
  assert.match(catalog(), /design-description/)
  assert.doesNotMatch(catalog(), /deploy-description/)
  assert.match(JSON.stringify(requests[1].context.messages), /skill-body-design/)
  assert.doesNotMatch(JSON.stringify(requests[1].context.messages), /skill-body-deploy/)
  assert.ok(names().includes('spawn_agent') && names().includes('ask_user_question'))
  assert.ok(names().includes('list_agents') && !names().includes('wait_agent'))
  const spawnHint = () => getCurrentTools(requests.at(-1).context.messages).find(t => t.name === 'spawn_agent').description
  assert.match(spawnHint(), /wait_agent/)
  assert.ok(['write', 'followup_agent', 'stop_agent', 'resume_agent'].every((n) => !names().includes(n)))
  assert.deepEqual(session.getActiveToolNames(), original)
  writeFileSync(file, JSON.stringify({ tools: { spawn_agent: true, wait_agent: false } }))
  await session.prompt('dispatch only')
  assert.doesNotMatch(spawnHint(), /wait_agent/)
  writeFileSync(file, JSON.stringify({ tools: { ask_user_question: false }, skills: { design: false } }))
  await session.prompt('next')
  assert.ok(!names().includes('spawn_agent'))
  assert.ok(!names().includes('ask_user_question'))
  assert.match(catalog(), /deploy-description/)
  assert.doesNotMatch(catalog(), /design-description/)
  await session.prompt('/plan exit')
  await session.prompt('/skill:deploy allowed')
  assert.match(JSON.stringify(requests.at(-1).context.messages), /skill-body-deploy/)
  assert.deepEqual(names().sort(), original.filter((n) =>
    !['plan_read', 'plan_write', 'resume_agent', 'wait_agent', 'stop_agent', 'followup_agent'].includes(n)).sort())
  assert.match(catalog(), /design-description/)
  assert.deepEqual(errors, [])
})

test('planning restrictions survive automatic continuation in both creation hints', async t => {
  const path = join(home, 'pi-plan-mode.json')
  writeFileSync(path, JSON.stringify({ tools: { todo_create: true, spawn_agent: true } }))
  t.after(() => unlinkSync(path))
  let continued = false
  const resumeOnce = pi => pi.on('agent_before_settle', () => {
    if (continued) return
    continued = true
    return { continue: true, entries: [{ type: 'custom_message', customType: 'test', content: 'Continue', display: false }] }
  })
  const { runtime, requests, errors } = await createFixture([planMode, subagents, todo, resumeOnce], () => answer)
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  await session.prompt('/plan start')
  await session.prompt('Check grants')
  assert.equal(requests.length, 2)
  for (const { context } of requests) {
    const tools = getCurrentTools(context.messages)
    const hidden = /todo_get|todo_edit|todo_status|wait_agent/
    assert.ok(!tools.some(t => hidden.test(t.name)))
    for (const name of ['todo_create', 'spawn_agent'])
      assert.doesNotMatch(tools.find(t => t.name === name).description, hidden)
  }
  assert.deepEqual(errors, [])
})

test('Pi invokes todo_create during planning and removes access on the next turn without locking /todo', async (t) => {
  const file = join(home, 'pi-plan-mode.json')
  writeFileSync(file, JSON.stringify({ tools: { ask_user_question: false, todo_create: true } }))
  t.after(() => unlinkSync(file))
  const { runtime, requests, errors } = await createFixture([planMode, todo, questionnaire], (_, i) =>
    i === 0
      ? tool('todo_create', { tasks: [{ id: 'P1', title: '调查范围' }] })
      : i === 2
        ? tool('todo_list', {})
        : answer,
  )
  const session = runtime.session
  t.after(() => session.dispose())
  const names = (i) => getCurrentTools(requests[i].context.messages).map((t) => t.name)
  await session.prompt('/plan start')
  await session.prompt('记录待调查项')
  assert.ok(names(0).includes('todo_create'))
  const create = getCurrentTools(requests[0].context.messages).find(t => t.name === 'todo_create')
  assert.doesNotMatch(create.description, /todo_status|todo_get|todo_edit|batch completion/)
  assert.ok(!names(0).includes('todo_delegate') && !names(0).includes('ask_user_question'))
  writeFileSync(file, JSON.stringify({ tools: { todo_list: true, ask_user_question: true } }))
  await session.prompt('/todo add 用户手动添加')
  await session.prompt('检查清单')
  assert.ok(
    names(2).includes('todo_list') &&
      !names(2).includes('todo_delegate') &&
      names(2).includes('ask_user_question'),
  )
  assert.ok(!names(2).includes('todo_create'))
  const result = session.messages.find((m) => m.role === 'toolResult' && m.toolName === 'todo_list')
  assert.equal(result.isError, false)
  const model = JSON.parse(result.content[0].text)
  assert.deepEqual(model.items.map((t) => t.title), ['调查范围', '用户手动添加'])
  assert.equal(model.version, result.details.version)
  assert.ok(model.items.every((t) => t.status === 'pending' && !('statusLabel' in t)))
  assert.deepEqual(
    result.details.items.map((t) => t.title),
    ['调查范围', '用户手动添加'],
  )
  assert.equal(currentPlan(session).status, 'planning')
  assert.deepEqual(errors, [])
})

test('Pi enforces separate Todo grants, strict arguments and atomic edits during planning', async (t) => {
  const file = join(home, 'pi-plan-mode.json')
  const steps = []
  const { runtime, requests, errors } = await createFixture([planMode, todo], (_, i) => {
    const next = steps.shift()
    return next && { ...next, id: 'todo-' + i }
  })
  const session = runtime.session
  t.after(() => {
    session.dispose()
    if (existsSync(file)) unlinkSync(file)
  })
  await session.prompt('/plan start')
  async function turn(grant, calls, expected = [grant]) {
    writeFileSync(file, JSON.stringify({ tools: { [grant]: true } }))
    const first = requests.length
    const start = session.messages.length
    steps.push(...calls.map(([name, args]) => tool(name, args)))
    await session.prompt('只授权 ' + grant)
    for (const request of requests.slice(first)) {
      const names = getCurrentTools(request.context.messages).map(t => t.name)
      assert.deepEqual(names.filter(n => n.startsWith('todo_')), expected)
    }
    const results = session.messages.slice(start).filter(m => m.role === 'toolResult')
    assert.equal(results.length, calls.length)
    return results.map((result, i) => {
      const [name, , rejected = false] = calls[i]
      assert.equal(result.toolName, name)
      assert.equal(!!result.isError, rejected, name + ' #' + i + ': ' + result.content[0].text)
      return rejected ? undefined : JSON.parse(result.content[0].text)
    })
  }
  const task = { id: 'A', title: '搜索过滤' }
  const add = { op: 'add', ...task }
  await turn('todo_update', [
    ['todo_update', { changes: [add] }, true],
    ['todo_create', { tasks: [task] }, true],
    ['todo_edit', { changes: [add] }, true],
    ['todo_status', { id: 'A', status: 'completed' }, true],
  ], [])
  await turn('todo_edit', [
    ['todo_create', { tasks: [task] }, true],
    ['todo_edit', { version: 0, changes: [add] }, true],
  ], [])
  const [added] = await turn('todo_create', [
    ['todo_create', { tasks: [task, { id: 'B', title: '独立记录' }] }],
    ['todo_create', { tasks: [{ title: '非法' }], version: 1 }, true],
    ['todo_create', { tasks: [{ title: '非法', op: 'add' }] }, true],
    ['todo_create', { tasks: [{ title: '非法', status: 'pending' }] }, true],
    ['todo_create', { tasks: [{ title: '回滚' }, task] }, true],
    ['todo_edit', { version: 1, changes: [{ op: 'remove', id: 'A' }] }, true],
    ['todo_status', { id: 'A', status: 'in_progress' }, true],
  ])
  const [started] = await turn('todo_status', [
    ['todo_status', { id: 'A', status: 'in_progress', version: added.version }],
  ])
  // A stale grant must not silently enable either of the new read tools.
  await turn('todo_read', [
    ['todo_list', {}, true],
    ['todo_get', { id: 'A' }, true],
  ], [])
  const [one] = await turn('todo_get', [
    ['todo_get', { id: 'A' }],
    ['todo_get', {}, true],
    ['todo_get', { id: '  ' }, true],
    ['todo_get', { section: 'all' }, true],
    ['todo_get', { detail: true }, true],
    ['todo_get', { id: 'A', includeHistory: true }, true],
    ['todo_list', {}, true],
  ])
  assert.equal(one.item.status, 'in_progress')
  assert.doesNotMatch(JSON.stringify(one), /独立记录|"items"/)
  const done = { id: 'A', status: 'completed', evidence: '过滤测试通过' }
  const [blocked, completed] = await turn('todo_status', [
    ['todo_status', { id: 'A', status: 'blocked', reason: '等待数据', version: started.version }],
    ['todo_status', { changes: [{ id: 'A', status: 'pending' }, done, { id: 'B', status: 'cancelled' }] }],
    ['todo_status', { id: 'A', status: 'pending', version: added.version }, true],
    ['todo_status', { id: 'A', status: 'pending', title: '篡改' }, true],
    ['todo_status', { changes: [{ id: 'B', status: 'pending', goal: '篡改' }] }, true],
    ['todo_status', { changes: [{ id: 'B', status: 'pending' }, { id: 'missing', status: 'in_progress' }] }, true],
    ['todo_status', { id: 'B', status: 'pending', evidence: '错误' }, true],
    ['todo_status', { id: 'B', status: 'pending', reason: '错误' }, true],
    ['todo_edit', { version: started.version + 2, changes: [{ op: 'remove', id: 'B' }] }, true],
  ])
  assert.equal(blocked.applied[0].status, 'blocked')
  assert.deepEqual(completed.applied.map(row => row.status), ['pending', 'completed', 'cancelled'])
  assert.equal(completed.applied[1].evidence, done.evidence)
  const [, , before] = await turn('todo_list', [
    ['todo_list', { id: 'A' }, true],
    ['todo_list', { includeHistory: true }, true],
    ['todo_list', {}],
  ])
  assert.deepEqual(before.items.map(row => [row.title, row.status]), [['搜索过滤', 'completed'], ['独立记录', 'cancelled']])
  assert.equal(before.version, completed.version)
  assert.equal(before.history, undefined)
  const [reopened] = await turn('todo_status', [
    ['todo_status', { id: 'A', status: 'pending', version: before.version }],
  ])
  const patch = { op: 'patch', id: 'A', title: '修订搜索' }
  const denied = [
    { op: 'add', title: '非法创建' },
    { ...patch, status: 'pending' },
    { ...patch, op: 'update' },
    { op: 'status', id: 'A', status: 'completed' },
    ...['start', 'pending', 'complete', 'block', 'unblock', 'cancel', 'reopen'].map(op => ({ op, id: 'A' })),
    { op: 'archive' }, { op: 'clear' }, { op: 'restore', listId: 'old' },
  ]
  const edit = (...changes) => ({ version: reopened.version, changes })
  await turn('todo_edit', [
    ['todo_edit', { changes: [patch] }, true],
    ...denied.map(row => ['todo_edit', edit(row), true]),
    ['todo_edit', edit(patch, { op: 'complete', id: 'A' }), true],
    ['todo_edit', edit(patch, { op: 'remove', id: 'missing' }), true],
  ])
  const [unchanged] = await turn('todo_get', [['todo_get', { id: 'A' }]])
  assert.equal(unchanged.version, reopened.version)
  assert.equal(unchanged.item.title, '搜索过滤')
  assert.equal(unchanged.item.status, 'pending')
  const edits = [
    patch,
    { op: 'patch', id: 'A', detail: { acceptance: ['本地测试'] } },
    { op: 'patch', id: 'A', detail: { acceptance: ['离线测试'] } },
    { op: 'patch', id: 'A', detail: { acceptance: [], constraints: ['离线测试'] } },
    { op: 'patch', id: 'A', detail: { constraints: [] } },
    { op: 'remove', id: 'B' },
  ]
  const [saved] = await turn('todo_edit', [['todo_edit', edit(...edits)]])
  assert.equal(saved.version, reopened.version + 1)
  assert.deepEqual(saved.applied.map(row => row.op), edits.map(row => row.op))
  const [verified] = await turn('todo_status', [
    ['todo_status', { ...done, evidence: '重新验证', version: saved.version }],
  ])
  assert.equal(verified.version, saved.version + 1)
  const [after, legacy] = await turn('todo_get', [
    ['todo_get', { id: 'A', section: 'all' }],
    ['todo_get', { id: 'A', detail: true }],
  ])
  assert.deepEqual(legacy, after)
  assert.equal(after.version, verified.version)
  assert.equal(after.item.title, '修订搜索')
  assert.equal(after.item.evidence.text, '重新验证')
  assert.deepEqual(errors, [])
})

test('Todo conflict replies respect current grants and nested read denials without retrying writes', async t => {
  const file = join(home, 'pi-plan-mode.json')
  const steps = []
  let denied = false
  const gate = pi => pi.on('tool_call', event => {
    if (denied && event.toolName === 'todo_get') return { block: true, reason: 'read denied' }
  })
  const { runtime, errors } = await createFixture([planMode, todo, gate], (_, i) => {
    const next = steps.shift()
    return next && { ...next, id: 'conflict-' + i }
  })
  const { session } = runtime
  t.after(() => {
    session.dispose()
    if (existsSync(file)) unlinkSync(file)
  })
  const call = async (name, args, grant, rejected = false) => {
    writeFileSync(file, JSON.stringify({ tools: Object.fromEntries(grant.map(n => [n, true])) }))
    steps.push(tool(name, args))
    const before = session.messages.length
    await session.prompt('检查目标 ' + name)
    const results = session.messages.slice(before).filter(m => m.role === 'toolResult')
    assert.equal(results.length, 1)
    assert.equal(!!results[0].isError, rejected, results[0].content[0].text)
    return results[0]
  }
  const seed = await call('todo_create', { tasks: [
    { id: 'A', title: '过滤', goal: '目标内容', detail: { acceptance: ['验收内容'] } },
    { id: 'B', title: '无关记录' },
  ] }, [])
  const { version } = seed.details
  const replace = { id: 'A', status: 'completed', evidence: '原有结果' }
  const saved = await call('todo_status', replace, [])
  await session.prompt('/plan start')
  const staleEdit = { version, changes: [
    { id: 'A', detail: { acceptance: ['覆盖'] } },
  ] }
  const staleStatus = { ...replace, version, evidence: '覆盖' }
  for (const [name, args, match] of [['todo_edit', staleEdit, /验收内容/], ['todo_status', staleStatus, /原有结果/]]) {
    for (const policy of ['hidden', 'allowed', 'hook-denied', 'hidden']) {
      denied = policy === 'hook-denied'
      const grants = policy === 'hidden' ? [name] : [name, 'todo_get']
      const response = await call(name, args, grants, true)
      const text = response.content[0].text
      assert.match(text, /Stale version/)
      assert.doesNotMatch(text, /无关记录|覆盖/)
      if (policy === 'allowed') {
        assert.match(text, match)
        const data = JSON.parse(text.split('\n').at(-1))
        assert.equal(data.version, saved.details.version)
        assert.equal(data.current.id, 'A')
        assert.equal(data.current.goal, '目标内容')
      } else {
        assert.doesNotMatch(text, /目标内容|验收内容|原有结果|selfRef|"current"/)
        if (policy === 'hidden') assert.equal(response.nestedCalls?.calls?.length ?? 0, 0)
      }
    }
  }
  const other = await call('todo_edit', { version, changes: [
    { op: 'patch', id: 'B', title: '独立修改' },
  ] }, ['todo_edit'])
  assert.equal(other.details.version, saved.details.version + 1)
  const current = await call('todo_get', { id: 'A', section: 'all' }, ['todo_get'])
  assert.match(current.content[0].text, /原有结果/)
  assert.match(current.content[0].text, /验收内容/)
  assert.deepEqual(errors, [])
})

test('local selfRef reads go through the same id and section policy as direct reads', async t => {
  const seen = []
  let deny = false
  const guard = pi => pi.on('tool_call', e => {
    if (e.toolName !== 'todo_get') return
    seen.push(e.input)
    if (deny && e.input.id === 'A' && e.input.section === 'all') return { block: true, reason: 'id denied' }
  })
  const { runtime, errors } = await createFixture([todo, subagents, guard], ({ context }, i) => {
    if (!i) return tool('todo_create', { tasks: [{ id: 'A', title: 'Review', detail: { constraints: ['ONLY_WHEN_ALLOWED'] } }] })
    if (i > 2) return answer
    const receipt = context.messages.find(m => m.role === 'toolResult' && m.toolName === 'todo_create')
    const ref = JSON.parse(receipt.content[0].text).applied[0].selfRef
    deny = i === 2
    return { ...tool('todo_get', { ref, section: 'all' }), id: 'by-ref-' + i }
  })
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  await session.prompt('test selfRef')
  const reads = session.messages.filter(m => m.role === 'toolResult' && m.toolName === 'todo_get')
  assert.equal(reads.length, 2)
  assert.equal(reads[0].isError, false)
  assert.match(reads[0].content[0].text, /ONLY_WHEN_ALLOWED/)
  assert.equal(reads[1].isError, true)
  assert.doesNotMatch(JSON.stringify(reads[1]), /ONLY_WHEN_ALLOWED/)
  assert.equal(seen.filter(e => e.id === 'A' && e.section === 'all').length, 2)
  assert.deepEqual(errors, [])
})

test('Todo creation hands off authorized references without a model lookup and respects hidden and denied reads', async t => {
  for (const policy of ['allowed', 'denied', 'hidden']) {
    const calls = []
    const guard = pi => pi.on('tool_call', event => {
      if (event.toolName === 'todo_get') {
        calls.push(event.input.id)
        if (policy === 'denied') return { block: true, reason: 'denied' }
      }
    })
    const { runtime, requests, errors } = await createFixture(
      [todo, subagents, guard], (_, i) => !i ? tool('todo_create', {
        tasks: [{ id: 'K', title: 'Check' }, { id: 'L', title: 'Test' }],
      }) : answer, [], [], undefined, policy === 'hidden' ? ['todo_get'] : [],
    )
    const session = runtime.session
    try {
      await session.prompt('create tasks')
      const result = session.messages.find(m => m.role === 'toolResult' && m.toolName === 'todo_create')
      assert.ok(result && !result.isError)
      const receipt = JSON.parse(result.content[0].text)
      assert.equal(requests.length, 2)
      assert.equal(receipt.applied.length, 2)
      const declarations = requests.map(({ context }) => getCurrentTools(context.messages)
        .map(t => t.name).filter(name => name.startsWith('todo_')).sort())
      assert.deepEqual(declarations[0], ['todo_create', 'todo_list'])
      const createHint = i => getCurrentTools(requests[i].context.messages).find(t => t.name === 'todo_create').description
      assert.match(createHint(0), /After creation if allowed.*todo_edit.*todo_status.*batch completion.*prerequisites first/)
      assert.equal(createHint(0).includes('todo_get'), policy !== 'hidden')
      assert.doesNotMatch(createHint(1), /after creation/i)
      assert.deepEqual(declarations[1], policy === 'hidden'
        ? ['todo_create', 'todo_edit', 'todo_list', 'todo_status']
        : ['todo_create', 'todo_edit', 'todo_get', 'todo_list', 'todo_status'])
      assert.deepEqual(calls, policy === 'hidden' ? [] : ['K', 'L'])
      for (const row of receipt.applied) {
        if (policy === 'allowed') {
          assert.match(row.selfRef, /^work:/)
          assert.equal(resolveWork(session, row.selfRef).id, row.id)
        } else assert.ok(!('selfRef' in row))
      }
      assert.deepEqual(errors, [])
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
      session.dispose()
    }
  }
})

for (const modelKey of [undefined, ['opencode-go', 'deepseek-v4.1-flash']])
test('approved plan hands off a new task without a parent lookup (' + (modelKey ? 'stable' : 'dynamic') + ')', async t => {
  const role = join(home, 'subagents', 'ReceiptChecker.md')
  const evidence = 'CHECKED_BY_CHILD'
  const calls = []
  const { runtime, requests, errors } = await createFixture([planMode, todo, subagents], ({ context }) => {
    const names = getCurrentTools(context.messages).map(t => t.name)
    if (!names.includes('plan_read')) {
      assert.match(JSON.stringify(context.messages), /CHECK_ASSIGNED_TASK/)
      return { type: 'text', text: evidence }
    }
    const last = context.messages.findLast(m => m.role === 'toolResult')
    const result = last && JSON.parse(last.content[0].text)
    const call = (name, args) => {
      assert.ok(names.includes(name), 'missing tool ' + name)
      calls.push(name)
      return tool(name, args)
    }
    if (!last) return call('plan_write', sample)
    if (last.toolName === 'plan_write' && !names.includes('todo_create')) return answer
    if (last.toolName === 'plan_write') {
      assert.equal(names.includes('todo_status'), !!modelKey)
      assert.equal(names.includes('wait_agent'), !!modelKey)
      return call('todo_create', { tasks: [{ title: 'CHECK_ASSIGNED_TASK', goal: 'Verify this receipt' }] })
    }
    if (last.toolName === 'todo_create') {
      const task = result.applied[0]
      assert.equal(task.goal, undefined)
      assert.match(task.selfRef, /^work:/)
      return call('spawn_agent', { role: 'ReceiptChecker', task: 'Verify the assigned item', refs: [task.selfRef] })
    }
    if (last.toolName === 'spawn_agent') return call('wait_agent', { ids: [result.id], timeout: 8000 })
    if (last.toolName === 'wait_agent') {
      const created = context.messages.find(m => m.role === 'toolResult' && m.toolName === 'todo_create')
      const { id } = JSON.parse(created.content[0].text).applied[0]
      return call('todo_status', { id, status: 'completed', evidence: result.results[0].result })
    }
    return answer
  }, [], [], undefined, [], { modelKey })
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
    if (existsSync(role)) unlinkSync(role)
  })
  writeFileSync(role, '---\ndescription: Check the assigned task\ntools: []\n---\nVerify only the task summary.')
  await session.prompt('/plan start')
  await session.prompt('Submit a plan')
  await session.prompt('/plan approve')
  assert.deepEqual(calls, ['plan_write'])
  await session.prompt('/plan implement')
  await waitFor(() => calls.includes('todo_create'), 'create after approval')
  await session.agent.waitForIdle()
  assert.deepEqual(errors, [])
  assert.deepEqual(calls, ['plan_write', 'todo_create', 'spawn_agent', 'wait_agent', 'todo_status'])
  const declarations = requests.map(r => getCurrentTools(r.context.messages))
    .filter(tools => tools.some(t => t.name === 'todo_create'))
  assert.equal(declarations.length, 5)
  if (modelKey) {
    for (const tools of declarations) assert.deepEqual(tools, declarations[0])
  } else {
    assert.ok(!declarations[0].some(t => t.name === 'stop_agent'))
    assert.ok(declarations[2].some(t => t.name === 'wait_agent'))
    assert.ok(!declarations.at(-1).some(t => t.name === 'stop_agent'))
  }
  const results = session.messages.filter(m => m.role === 'toolResult')
  assert.deepEqual(results.map(m => m.toolName), calls)
  assert.ok(results.every(m => !m.isError))
  const receipt = JSON.parse(results.at(-1).content[0].text)
  assert.deepEqual(receipt.progress, { total: 1, completed: 1 })
  assert.equal(receipt.applied[0].evidence, evidence)
  const projected = requests.at(-1).context.messages.findLast(m => m.role === 'toolResult' && m.toolName === 'todo_status')
  assert.equal(JSON.parse(projected.content[0].text).applied[0].evidence, undefined)
  const saved = readState(session).active.tasks.find(task => task.id === receipt.applied[0].id)
  assert.equal(saved.status, 'completed')
  assert.equal(saved.evidence.text, evidence)
})

test('inline wait consumes one filtered result, honors policy and preserves the dispatch on denial', { timeout: 25000 }, async () => {
  for (const policy of ['filtered', 'blocked', 'excluded', 'plain', 'warnings', 'extra']) {
    const waits = []
    let dispatches = 0
    const guard = pi => {
      pi.on('tool_call', e => {
        if (e.toolName === 'spawn_agent') dispatches++
        if (e.toolName !== 'wait_agent') return
        waits.push(e.input.ids)
        if (policy === 'blocked') return { block: true, reason: 'No waiting' }
      })
      pi.on('tool_result', e => {
        if (e.toolName !== 'wait_agent' || e.isError) return
        const text = e.content[0].text.replace('RAW_REPORT', 'FILTERED')
        if (policy === 'plain') return { content: [{ type: 'text', text: 'FILTERED' }] }
        if (policy === 'warnings') return { content: [{ type: 'text', text }, { type: 'text', text: 'POLICY_WARNING' }] }
        if (policy === 'extra') return { content: [{ type: 'text', text: JSON.stringify({ ...JSON.parse(text), warning: 'POLICY_WARNING' }) }] }
        return { content: [{ type: 'text', text }] }
      })
    }
    const { runtime, requests, errors } = await createFixture([guard, subagents], ({ context }, i) => {
      if (!i) return tool('spawn_agent', { role: 'InlineChecker', task: 'Inspect', wait: true })
      if (!getCurrentTools(context.messages).some(t => t.name === 'spawn_agent'))
        return { type: 'text', text: 'RAW_REPORT' }
      return answer
    }, [], [], undefined, policy === 'excluded' ? ['wait_agent'] : [])
    const session = runtime.session
    const role = join(home, 'subagents', 'InlineChecker.md')
    writeFileSync(role, '---\ndescription: Check\ntools: []\n---\nReturn the report.')
    try {
      await session.prompt('verify one dispatch')
      const spawn = getCurrentTools(requests[0].context.messages).find(t => t.name === 'spawn_agent')
      assert.equal(!!spawn.parameters.properties.wait, policy !== 'excluded')
      const receipt = session.messages.find(m => m.role === 'toolResult' && m.toolName === 'spawn_agent')
      assert.equal(receipt.isError, false)
      const ticket = JSON.parse(receipt.content[0].text)
      assert.equal(dispatches, 1)
      assert.equal(ticket.run, 1)
      assert.ok(ticket.id)
      assert.deepEqual(waits, policy === 'excluded' ? [] : [[ticket.id]])
      if (policy === 'filtered') {
        assert.equal(ticket.state, 'completed')
        assert.equal(ticket.result, 'FILTERED')
        assert.equal(requests.length, 3)
        assert.doesNotMatch(JSON.stringify(requests.at(-1).context.messages), /RAW_REPORT/)
      } else if (['plain', 'warnings', 'extra'].includes(policy)) {
        assert.equal(ticket.waitResponse, 'attached')
        assert.match(receipt.content[1].text, /FILTERED/)
        if (policy !== 'plain') assert.match(JSON.stringify(receipt.content), /POLICY_WARNING/)
        assert.doesNotMatch(JSON.stringify(receipt.content), /RAW_REPORT/)
        assert.equal(requests.length, 3)
      } else {
        assert.equal(ticket.waitUnavailable, true)
        assert.ok(!('result' in ticket))
      }
      assert.deepEqual(errors, [])
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
      session.dispose()
      unlinkSync(role)
    }
  }
})

test('native child gets only the work index and opts in to a section read', { timeout: 25000 }, async (t) => {
  const child = []
  let ctx, api, input
  const capture = (pi) => {
    api = pi
    registerSource(pi, 'test')
    pi.on('session_start', (_, c) => {
      ctx = c
    })
  }
  const { runtime, errors } = await createFixture([capture, subagents], (req) => {
    const raw = JSON.stringify(req.context.messages)
    if (raw.includes('CHILD_SCOPE') && !raw.includes('PRIVATE_PARENT')) {
      child.push(raw)
      if (child.length === 1) return tool('read', input)
    }
    return answer
  })
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  assert.deepEqual(errors, [])
  writeFileSync(
    join(home, 'subagents', 'Investigator.md'),
    '---\ndescription: Independent probe\ntools: [read]\n---\nRead the requested category only.\n',
  )
  await session.prompt('PRIVATE_PARENT')
  const detail = makeDetail(ctx, { constraints: ['REQUESTED_TEXT'], suggestions: ['DO_NOT_SEND'] })
  publishGroup(api, ctx, 'test:one', [{ id: 'A', title: 'CHILD_SCOPE', detail, revision: 1 }])
  const ref = workRef('test:one', 'A')
  input = { path: ref + '/constraints' }
  const invoke = async (name, args) => {
    const entry = session.agent.state.tools.find((t) => t.name === name)
    assert.ok(entry, name)
    return (await entry.execute('test-' + name, args)).details
  }
  const ticket = await invoke('spawn_agent', { role: 'Investigator', task: '检查约束', refs: [ref] })
  const report = await invoke('wait_agent', { ids: [ticket.id], timeout: 8000 })
  assert.equal(report.results[0]?.state, 'completed', JSON.stringify(report))
  assert.equal(child.length, 2)
  assert.ok(child[0].includes(ref) && child[0].includes('counts'))
  assert.ok(!child[0].includes(detail.hash))
  assert.doesNotMatch(child[0], /PRIVATE_PARENT|REQUESTED_TEXT|DO_NOT_SEND|父动态系统提示禁止继承/)
  assert.match(child[1], /REQUESTED_TEXT/)
  assert.doesNotMatch(child[1], /DO_NOT_SEND/)
  assert.deepEqual(errors, [])
})

test('resuming a v1 session does not send retired plan instructions to the model or erase history', async (t) => {
  const initial = SessionManager.inMemory(home)
  initial.appendMessage({ role: 'user', content: 'USER_HISTORY', timestamp: Date.now() })
  initial.appendCustomMessageEntry('pw:mode:v1', 'Approved plan started. OLD_PLAN_BODY', false, {})
  initial.appendCustomMessageEntry('pw:plan:action', 'Start approved plan v1. OLD_START', true, {})
  initial.appendCustomMessageEntry('other:note', 'UNRELATED_NOTE', false, {})
  const { runtime, requests, errors } = await createFixture([planMode], () => answer, [], [], initial)
  t.after(() => runtime.session.dispose())
  await runtime.session.prompt('普通新请求')
  const request = JSON.stringify(requests[0].context.messages)
  assert.doesNotMatch(request, /OLD_PLAN_BODY|OLD_START/)
  assert.match(request, /USER_HISTORY/)
  assert.match(request, /UNRELATED_NOTE/)
  assert.match(JSON.stringify(initial.getBranch()), /OLD_PLAN_BODY/)
  assert.match(JSON.stringify(initial.getBranch()), /OLD_START/)
  await runtime.session.prompt('/plan start')
  await runtime.session.prompt('新方案')
  assert.match(JSON.stringify(requests[1].context.messages), /Planning only/)
  assert.deepEqual(errors, [])
})

test('first ordinary request hides planning tools and cannot read history', async (t) => {
  const { runtime, requests } = await createFixture([planMode], (_, i) =>
    i === 0 ? tool('plan_read', { view: 'history' }) : answer,
  )
  const session = runtime.session
  t.after(() => session.dispose())
  await session.prompt('ordinary conversation')
  const tools = getCurrentTools(requests[0].context.messages)
  assert.ok(!tools.some((t) => t.name.startsWith('plan_')))
  assert.ok(session.messages.some((m) => m.role === 'toolResult' && m.toolName === 'plan_read' && m.isError))
})

test('Pi validates Markdown tools, guards drafts and rejects structured submissions', async (t) => {
  const body = '# 本地导出\n\n生成 CSV，再检查 CSV。'
  const steps = [
    tool('plan_submit', sample),
    tool('plan_write', { body, tasks: [{ id: 'E1', title: '本地生成' }] }),
    tool('plan_write', { body }),
    tool('plan_read', {}),
  ]
  const { runtime } = await createFixture([planMode], (_, i) => {
    const next = steps.shift()
    return next && { ...next, id: 'document-' + i }
  })
  const session = runtime.session
  t.after(() => session.dispose())
  const run = async (expected) => {
    const size = session.messages.length
    await session.prompt('提交方案并核对正文')
    const results = session.messages.slice(size).filter(m => m.role === 'toolResult')
    assert.deepEqual(results.map(r => !!r.isError), expected)
    return JSON.parse(results.at(-1).content[0].text)
  }
  await session.prompt('/plan start')
  const draft = await run([true, true, false, false])
  assert.deepEqual(draft, { body, status: 'planning', baseDraft: currentPlan(session).draftId })
  const edit = { baseDraft: draft.baseDraft, oldText: '生成 CSV', newText: '导出 CSV' }
  steps.push(
    tool('plan_write', { body: '缺少版本' }),
    tool('plan_read', { view: 'task', taskId: 'E1' }),
    tool('plan_edit', { ...edit, oldText: 'CSV' }),
    tool('plan_write', { baseDraft: edit.baseDraft, body: body.replace(edit.oldText, edit.newText) }),
    tool('plan_write', edit),
    tool('plan_write', { body: '旧版本', baseDraft: draft.baseDraft }),
    tool('plan_read', {}),
  )
  const edited = await run([true, true, true, false, true, true, false])
  assert.equal(edited.body, body.replace(edit.oldText, edit.newText))
  assert.notEqual(edited.baseDraft, draft.baseDraft)
  steps.push(tool('plan_write', { status: 'ready', baseDraft: edited.baseDraft }), tool('plan_read', {}))
  const ready = await run([false, false])
  assert.equal(ready.status, 'ready')
  assert.equal(ready.body, edited.body)
  assert.equal(currentPlan(session).title, '本地导出')
})

test('same-session approval reuses only a complete visible plan write and retains a standalone fallback', async (t) => {
  for (const size of [250, 5000]) {
    const body = '# Verified\n' + 'x'.repeat(size) + '\nFINAL_CONSTRAINT'
    let prune = false
    const trimHistory = pi => pi.on('context', ({ messages }) => {
      if (prune) return { messages: messages.filter(m => !['assistant', 'toolResult'].includes(m.role)) }
    })
    const { runtime, requests, errors } = await createFixture([planMode, trimHistory], (_, i) =>
      i === 0 ? tool('plan_write', { body, status: 'ready' }) : answer, [], [], undefined, size < 2700 ? ['plan_read'] : [])
    const session = runtime.session
    t.after(() => session.dispose())
    await session.prompt('/plan start')
    await session.prompt('submit')
    await session.prompt('/plan approve')
    await session.prompt('/plan implement')
    await waitFor(() => requests.length >= 3, 'implementation')
    await session.agent.waitForIdle()
    const sent = requests.at(-1).context.messages
    const launch = m => m.role === 'custom' && m.customType === 'pw:mode:v2' && m.details?.bodyHash
    assert.match(JSON.stringify(sent.at(-1)), /Implement the approved plan.*last full plan_write/)
    assert.equal(JSON.stringify(sent).split('FINAL_CONSTRAINT').length, 2)
    const fallback = session.messages.find(launch)
    if (size < 2700) assert.ok(fallback.content.endsWith(body))
    else assert.match(fallback.content, /plan_read.*pause/)
    prune = true
    await session.prompt('check after trimming')
    const trimmed = requests.at(-1).context.messages
    assert.doesNotMatch(JSON.stringify(trimmed), /last full plan_write/)
    assert.ok(JSON.stringify(trimmed).includes(JSON.stringify(fallback.content)))
    if (size < 2700) assert.ok(!getCurrentTools(trimmed).some(t => t.name === 'plan_read'))
    assert.deepEqual(errors, [])
  }
})

test('approved short and long plan edits preserve V2 even when the model echoes V1 alongside its patch', async t => {
  for (const length of [180, 4000]) for (const echo of [false, true]) {
    const body = '# Version one\n' + 'a'.repeat(length) + '\nAllow phone'
    const expected = '# Version two\n' + 'a'.repeat(length) + '\nExclude phone'
    const { runtime, requests, errors } = await createFixture([planMode], ({ context }, i) => {
      if (i === 0) return tool('plan_write', { body, status: 'ready' })
      if (i === 2) {
        const { baseDraft } = JSON.parse(context.messages.findLast(m => m.role === 'toolResult').content[0].text)
        return { ...tool('plan_write', { baseDraft, ...(echo ? { body } : {}), status: 'ready', replace: [
          { old: 'Version one', new: 'Version two' }, { old: 'Allow phone', new: 'Exclude phone' },
        ] }), id: 'patch-call' }
      }
      if (i === 4 && length > 2700) return tool('plan_read', {})
      return answer
    })
    const s = runtime.session
    t.after(() => s.dispose())
    await s.prompt('/plan start')
    await s.prompt('draft')
    await s.prompt('revise')
    assert.equal(currentPlan(s).body, expected)
    await s.prompt('/plan approve')
    await s.prompt('/plan implement')
    await waitFor(() => requests.length > 4, 'launch edited plan')
    await s.agent.waitForIdle()
    const launch = requests[4].context.messages.at(-1).content[0].text
    assert.doesNotMatch(launch, /last full plan_write|Allow phone/)
    if (length < 2700) assert.ok(launch.endsWith(expected))
    else {
      assert.match(launch, /plan_read/)
      assert.equal(JSON.parse(requests[5].context.messages.at(-1).content[0].text).body, expected)
    }
    assert.deepEqual(errors, [])
  }
})

for (const retry of [false, true])
test('Plan survives automatic compaction ' + (retry ? 'before an immediate retry' : 'before launch'), async t => {
  const compact = pi => pi.on('session_before_compact', ({ preparation }) => ({
    compaction: { summary: 'summary without plan', firstKeptEntryId: null, tokensBefore: preparation.tokensBefore },
  }))
  const { runtime, requests, errors } = await createFixture([planMode, compact], (_, i) =>
    i === 0 ? tool('plan_write', sample) : answer)
  const s = runtime.session
  t.after(() => s.dispose())
  await s.prompt('/plan start')
  await s.prompt('draft')
  await s.prompt('/plan approve')
  const launch = async () => {
    await s.prompt('/plan implement')
    await waitFor(() => requests.length >= 3, 'launch')
    await s.waitForIdle()
  }
  if (retry) await launch()

  // Force only the trigger. Pi still runs compaction, queues extension messages
  // and decides when to flush them relative to before_agent_start and continue().
  const settings = s.settingsManager.getCompactionSettings(s.model)
  s.settingsManager.getCompactionSettings = () => ({ ...settings, keepRecentTokens: 1 })
  const check = s._checkCompaction.bind(s)
  s._checkCompaction = (message, after = true) => {
    if (after !== retry) return check(message, after)
    s._checkCompaction = check
    return s._runAutoCompaction(retry ? 'overflow' : 'threshold', retry)
  }
  if (retry) await s.prompt('continue')
  else await launch()
  assert.equal(requests.length, retry ? 5 : 3)
  const sent = () => JSON.stringify(requests.at(-1).context.messages)
  assert.match(sent(), /summary without plan/)
  assert.equal(sent().split('Get reapproval').length, 2)
  if (retry) {
    assert.match(sent(), /Previously started plan.*plan_read.*pause/)
    assert.doesNotMatch(sent(), /Implement the approved plan|独有标记1/)
  } else {
    assert.match(sent(), /Implement the approved plan/)
    assert.doesNotMatch(sent(), /Previously started plan|Start approved plan/)
    assert.equal(sent().split('独有标记1').length, 2)
  }
  await s.prompt('status')
  assert.equal(sent().split('Get reapproval').length, 2)
  assert.equal(sent().split('独有标记1').length, 2)
  assert.deepEqual(errors, [])
})

test('actual Pi declarations track approval, implementation, archive and tree restoration', async (t) => {
  const choices = []
  const select = async (_, options) => {
    const choice = choices[0]
    if (!choice || !options.includes(choice)) return undefined
    return choices.shift()
  }
  const { runtime, requests, errors } = await createFixture(
    [todo, questionnaire, planMode], () => answer, [], [], undefined, [], { select },
  )
  const session = runtime.session
  t.after(() => session.dispose())
  const sm = session.sessionManager
  const ask = async (expected, canWrite) => {
    await session.prompt('check')
    const messages = requests.at(-1).context.messages
    const names = getCurrentTools(messages).map((t) => t.name)
    assert.deepEqual(names.filter((n) => n.startsWith('plan_')).sort(), expected)
    assert.equal(names.includes('write'), canWrite)
    assert.deepEqual(names.filter(n => n.startsWith('todo_')).sort(),
      canWrite ? ['todo_create', 'todo_list'] : [])
    assert.equal(names.includes('ask_user_question'), canWrite)
    return messages
  }
  await ask([], true)
  await session.prompt('/plan start')
  const draft = await ask(['plan_read', 'plan_write'], false)
  const note = 'Planning only.'
  assert.equal(JSON.stringify(draft).split(note).length, 2)
  const planningLeaf = sm.getLeafId()
  const submit = session.agent.state.tools.find((t) => t.name === 'plan_write')
  await submit.execute('draft', sample)
  const beforeApproval = requests.length
  await session.prompt('/plan approve')
  assert.equal(requests.length, beforeApproval)
  assert.equal(currentPlan(session).status, 'saved')
  const saved = await ask(['plan_read'], false)
  const readSchema = messages => getCurrentTools(messages).find(t => t.name === 'plan_read').parameters
  assert.deepEqual(readSchema(saved).properties, {})
  assert.match(JSON.stringify(saved), /Approved and saved. Await user start/)
  assert.doesNotMatch(JSON.stringify(saved), /Start approved plan|Implement the approved plan/)
  const count = requests.length
  await session.prompt('/plan implement')
  await waitFor(() => requests.length > count, 'implementation starts')
  await session.agent.waitForIdle()
  assert.equal(requests.length, count + 1)
  assert.doesNotMatch(JSON.stringify(requests[count].context.messages), /Start approved plan/)
  assert.match(JSON.stringify(requests[count].context.messages), /Implement the approved plan/)
  await session.prompt('/plan implement')
  assert.equal(requests.length, count + 1)
  const running = await ask(['plan_read'], true)
  assert.deepEqual(readSchema(running).properties, {})
  const started = 'Implement the approved plan.'
  assert.equal(JSON.stringify(running).split(started).length, 2)

  await session.prompt('/plan revise')
  await ask(['plan_read', 'plan_write'], false)
  const revision = session.agent.state.tools.find((t) => t.name === 'plan_write')
  await revision.execute('revision', { status: 'ready', body: '# 修订版目标', baseDraft: currentPlan(session).draftId })
  const beforeSave = requests.length
  choices.push('选择审阅操作…', '批准并仅保存')
  await session.prompt('/plan review')
  assert.deepEqual(errors, [])
  assert.deepEqual(choices, [])
  assert.equal(requests.length, beforeSave)
  const v2 = currentPlan(session)
  assert.equal(v2.revision, 2)
  assert.equal(v2.status, 'saved')
  assert.equal(v2.approved, true)
  const pending = JSON.stringify(await ask(['plan_read'], false))
  // The first launch stays in history. Saving v2 must only add a waiting notice.
  assert.equal(pending.split(started).length, 2)
  assert.equal(pending.split('Approved and saved. Await user start before implementing or delegating.').length, 3)
  assert.doesNotMatch(pending, /Start approved plan|修订版目标/)
  const beforeLaunch = requests.length
  await session.prompt('/plan implement')
  await waitFor(() => requests.length > beforeLaunch, 'revision starts explicitly')
  await session.agent.waitForIdle()
  assert.equal(requests.length, beforeLaunch + 1)
  const launched = requests[beforeLaunch].context.messages
  assert.ok(getCurrentTools(launched).some((t) => t.name === 'write'))
  assert.doesNotMatch(JSON.stringify(launched), /Start approved plan/)
  assert.match(JSON.stringify(launched), /Implement the approved plan/)
  assert.match(JSON.stringify(launched), /修订版目标/)
  assert.equal(JSON.stringify(launched).split(started).length, 3)
  await session.prompt('/plan archive')
  const archived = await ask([], true)
  assert.match(JSON.stringify(archived), /Planning ended/)
  assert.equal(currentPlan(session).status, 'archived')
  const oldLeafId = sm.getLeafId()
  sm.branch(planningLeaf)
  await session.extensionRunner.emit({ type: 'session_tree', oldLeafId, newLeafId: planningLeaf })
  assert.equal(currentPlan(session).status, 'planning')
  const restored = JSON.stringify(await ask(['plan_read', 'plan_write'], false))
  assert.equal(restored.split(note).length, 2)
  assert.doesNotMatch(restored, /Approved and saved|Start approved plan|Planning ended/)
  assert.deepEqual(errors, [])
})

test('plan_read cannot recreate host-excluded investigation tools even with explicit permission', async (t) => {
  const file = join(home, 'pi-plan-mode.json')
  writeFileSync(file, JSON.stringify({ tools: { ls: true, grep: true, find: true } }))
  t.after(() => unlinkSync(file))
  const names = ['ls', 'grep', 'find']
  const { runtime, requests, errors } = await createFixture(
    [planMode],
    (_, i) =>
      i < names.length ? tool('plan_read', { view: names[i], path: home, pattern: 'test' }) : answer,
    [],
    [],
    undefined,
    names,
  )
  const session = runtime.session
  t.after(() => session.dispose())
  await session.prompt('/plan start')
  await session.prompt('check host exclusions')
  for (const { context } of requests) {
    const read = getCurrentTools(context.messages).find(t => t.name === 'plan_read')
    assert.deepEqual(read.parameters.properties, {})
    assert.doesNotMatch(read.description, /\b(ls|grep|find)\b/)
  }
  const results = session.messages.filter((m) => m.role === 'toolResult' && m.toolName === 'plan_read')
  assert.equal(results.length, 3)
  for (const [i, r] of results.entries()) {
    assert.ok(r.isError, r.content[0].text)
    assert.equal(r.content[0].text, names[i] + ' denied during planning')
  }
  assert.deepEqual(errors, [])
})

test('SDK settings show Chinese summaries alongside registered descriptions without enabling excluded tools', async (t) => {
  const choices = ['工具', '返回', '取消']
  let rows
  const select = async (_, options) => {
    if (options[0] === '返回') rows = options
    const choice = choices.shift()
    assert.ok(options.includes(choice))
    return choice
  }
  const { runtime, requests, errors } = await createFixture(
    [planMode, questionnaire, todo, subagents], () => answer,
    [], [], undefined, ['todo_edit', 'resume_agent'], { useDefaultPrompt: true, select },
  )
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  const active = session.getActiveToolNames()
  await session.prompt('/plan settings')
  assert.deepEqual(errors, [])
  assert.deepEqual(choices, [])
  assert.equal(requests.length, 0)
  assert.deepEqual(session.getActiveToolNames(), active)
  assert.ok(!rows.some((row) => /^(✓|·) (todo_edit|resume_agent|plan_read|plan_write|plan_edit) /.test(row)))
  for (const [name, summary] of [
    ['todo_create', /创建|新增/], ['todo_list', /待办/], ['todo_get', /详情/], ['todo_status', /状态/],
    ['ask_user_question', /用户/], ['spawn_agent', /子任务/],
  ]) {
    const tool = session.getAllTools().find((entry) => entry.name === name)
    const row = rows.find((text) => text.startsWith('· ' + name + '  ·  '))
    assert.ok(row, name)
    assert.ok(row.includes(tool.description), row)
    assert.match(row.slice(0, row.indexOf(tool.description)), summary)
    assert.ok(row.includes(tool.sourceInfo.path), row)
  }
})

test('planning still restricts calls and declarations when the host excludes plan_read', async (t) => {
  const path = join(home, 'submit-only-blocked.md')
  const { runtime, requests, errors } = await createFixture(
    [planMode, todo, questionnaire, subagents],
    (_, i) => i === 0 ? tool('write', { path, content: 'must not run' }) : answer,
    [], [], undefined, ['plan_read'], { useDefaultPrompt: true },
  )
  const session = runtime.session
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  })
  await session.prompt('/plan start')
  await session.prompt('verify host restrictions')
  const denied = session.messages.find((m) => m.role === 'toolResult' && m.toolName === 'write')
  assert.equal(denied?.isError, true)
  assert.equal(existsSync(path), false)
  assert.deepEqual(errors, [])
  const names = getCurrentTools(requests[0].context.messages).map((tool) => tool.name)
  assert.ok(names.includes('plan_write') && !names.includes('plan_edit') && names.includes('read'))
  assert.deepEqual(names.filter((name) => !['plan_write', 'read', 'grep', 'ls', 'find'].includes(name)), [])
})

test('default SDK prompt has only native snippets and rules with ordinary, partial and planning tools', async (t) => {
  const config = join(home, 'pi-plan-mode.json')
  const plugins = [planMode, todo, questionnaire, subagents]
  const extensionNames = [
    'plan_read', 'plan_write', 'todo_create', 'todo_list', 'todo_get', 'todo_status', 'todo_edit', 'ask_user_question',
    'spawn_agent', 'list_agents', 'wait_agent', 'followup_agent', 'stop_agent',
  ]
  const ordinary = ['todo_create', 'todo_list', 'ask_user_question', 'spawn_agent', 'list_agents']
  async function open(factories, excluded = []) {
    const app = await createFixture(factories, () => answer, [], [], undefined, excluded, { useDefaultPrompt: true })
    const session = app.runtime.session
    t.after(async () => {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
      session.dispose()
      assert.deepEqual(app.errors, [])
    })
    return { session, requests: app.requests }
  }
  const native = await open([])
  async function compare(app, expected) {
    await app.session.prompt('check default prompt')
    const messages = app.requests.at(-1).context.messages
    const declared = getCurrentTools(messages)
    const extensions = declared.filter((tool) => extensionNames.includes(tool.name))
    assert.deepEqual(extensions.map((tool) => tool.name).sort(), [...expected].sort())
    for (const tool of extensions) {
      assert.ok(tool.description?.length, tool.name)
      assert.doesNotMatch(tool.description + JSON.stringify(tool.parameters), /[一-龥]/)
    }
    // Pi changes its built-in rules when shell and search declarations change.
    // Compare the actual provider input with a clean SDK using the same native tools.
    const builtins = declared.map((tool) => tool.name).filter((name) => !extensionNames.includes(name))
    assert.ok(builtins.includes('read'))
    if (expected.includes('plan_read')) {
      assert.deepEqual(builtins.filter((name) => !['read', 'grep', 'ls', 'find'].includes(name)), [])
    } else {
      assert.ok(builtins.includes('write'))
    }
    native.session.setActiveToolsByName(builtins)
    await native.session.prompt('native baseline')
    const baseline = native.requests.at(-1).context.messages
    assert.deepEqual(getCurrentTools(baseline).map((tool) => tool.name), builtins)
    const sections = getCurrentSystemMessage(messages).sections
    const clean = getCurrentSystemMessage(baseline).sections
    assert.match(sections.tools, /- read:/)
    assert.match(sections.rules, /Be concise/)
    assert.equal(sections.tools, clean.tools)
    assert.equal(sections.rules, clean.rules)
    assert.deepEqual(sections, clean)
    assert.doesNotMatch(JSON.stringify(sections), new RegExp(extensionNames.join('|')))
  }
  const full = await open(plugins)
  await compare(full, ordinary)
  const excluded = ['todo_edit', 'stop_agent', 'resume_agent']
  const partial = await open(plugins, excluded)
  await compare(partial, ordinary.filter((name) => !excluded.includes(name)))
  const emptyLeaf = full.session.sessionManager.getLeafId()
  await full.session.prompt('/todo add 首项')
  await compare(full, [...ordinary, 'todo_get', 'todo_status', 'todo_edit'])
  const activeLeaf = full.session.sessionManager.getLeafId()
  full.session.sessionManager.branch(emptyLeaf)
  await full.session.extensionRunner.emit({ type: 'session_tree', oldLeafId: activeLeaf, newLeafId: emptyLeaf })
  await compare(full, ordinary)
  await full.session.prompt('/plan start')
  await compare(full, ['plan_read', 'plan_write'])
  const readOnly = await open(plugins, ['plan_write'])
  await readOnly.session.prompt('/plan start')
  await compare(readOnly, ['plan_read'])
  writeFileSync(config, JSON.stringify({ tools: {
    todo_list: true, todo_edit: true, ask_user_question: true, list_agents: true, stop_agent: true,
  } }))
  t.after(() => unlinkSync(config))
  await partial.session.prompt('/plan start')
  await compare(partial, ['plan_read', 'plan_write', 'todo_list', 'ask_user_question', 'list_agents'])
  await partial.session.prompt('/plan exit')
  await compare(partial, ordinary.filter((name) => !excluded.includes(name)))
})

test(
  'Pi CLI removes source packages independently while the consumer still delegates existing refs',
  { timeout: 65000 },
  async (t) => {
    const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')))
    const local = (name) => join(home, 'local', name)
    function pi(op, name) {
      execFileSync(process.execPath, [cli, op, local(name)], {
        cwd: home,
        env: { ...process.env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: home },
        encoding: 'utf8',
        timeout: 15000,
      })
    }
    for (const name of ['pi-plan-mode', 'pi-todo-list', 'pi-subagents']) {
      cpSync(join('..', name), local(name), {
        recursive: true,
        filter: (path) => !['node_modules', 'test', '.git'].includes(basename(path)),
      })
      pi('install', name)
    }
    const sm = SessionManager.inMemory(home)
    let session
    const child = []
    let failures = [],
      requests
    async function close() {
      if (!session) return
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'reload' })
      session.dispose()
      session = undefined
      assert.deepEqual(failures, [])
    }
    t.after(close)
    let api, sourceCtx
    const source = pi => {
      api = pi
      registerSource(pi, 'fixture')
      pi.on('session_start', (_, ctx) => { sourceCtx = ctx })
    }
    async function open(withSource = false) {
      const app = await createFixture(
        withSource ? [source] : [],
        (req) => {
          const input = JSON.stringify(req.context.messages)
          if (input.includes('独立委派测试')) child.push(input)
          return answer
        },
        [],
        [],
        sm,
      )
      session = app.runtime.session
      requests = app.requests
      failures = app.errors
      assert.deepEqual(failures, [])
    }
    const execute = async (name, args) => {
      const d = session.agent.state.tools.find((t) => t.name === name)
      assert.ok(d, name)
      return d.execute('cli-' + name, args)
    }
    const invoke = async (name, args) => (await execute(name, args)).details
    await open(true)
    writeFileSync(
      join(home, 'subagents', 'Probe.md'),
      '---\ndescription: Test\ntools: [read]\n---\n只做调查。',
    )
    await session.prompt('/plan start')
    const submit = session.agent.state.tools.find((t) => t.name === 'plan_write')
    assert.ok(submit)
    await submit.execute('save', sample)
    await session.prompt('/plan approve')
    await session.prompt('/plan implement')
    await waitFor(() => requests.length > 0, 'implementation starts')
    await session.agent.waitForIdle()
    const plan = currentPlan(session)
    assert.equal(plan.status, 'running')
    const ref = workRef('fixture:cli', 'T1')
    const publish = (acceptance) => {
      const detail = makeDetail(sourceCtx, { constraints: ['独有标记1'], suggestions: ['独有标记2'], acceptance: [acceptance] })
      publishGroup(api, sourceCtx, 'fixture:cli', [{ id: 'T1', title: '来源', revision: 1, detail }])
      return detail
    }
    const initial = publish('原始要求')
    await invoke('todo_create', { tasks: [{ id: 'W1', title: '独立委派测试', refs: [ref] }] })
    const list = await execute('todo_list', {})
    const item = list.details.items[0]
    const summary = JSON.parse(list.content[0].text).items[0]
    assert.equal(summary.id, 'W1')
    assert.equal(summary.title, '独立委派测试')
    assert.equal(summary.ref, undefined)
    const task = JSON.parse((await execute('todo_get', { id: 'W1' })).content[0].text).item
    assert.ok(item.ref)
    assert.equal(task.selfRef, item.ref)
    assert.equal(task.sources[0].ref, ref)
    await close()
    pi('remove', 'pi-plan-mode')
    renameSync(local('pi-plan-mode'), join(home, 'disabled-plan'))
    await open()
    assert.ok(!session.extensionRunner.getCommand('plan'))
    const response = await execute('todo_get', { id: 'W1', ref, section: 'constraints' })
    const detail = response.details
    const model = JSON.parse(response.content[0].text)
    assert.equal(model.item.sources[0].offline, true)
    const byRef = await execute('todo_get', { ref, section: 'constraints' })
    assert.equal(JSON.parse(byRef.content[0].text).detailText, model.detailText)
    assert.match(model.detailText, /## Constraints[\s\S]*独有标记1/)
    assert.doesNotMatch(model.detailText, /独有标记2|并发10|必须遵守/)
    assert.match(JSON.stringify(detail), /独有标记1/)
    assert.match(JSON.stringify(detail), /停用|"offline":true/)
    await close()
    pi('remove', 'pi-todo-list')
    renameSync(local('pi-todo-list'), join(home, 'disabled-todo'))
    await open()
    assert.ok(!session.extensionRunner.getCommand('todo'))
    const ticket = await invoke('spawn_agent', { role: 'Probe', task: '检查工作项', refs: [item.ref] })
    const report = await invoke('wait_agent', { ids: [ticket.id], timeout: 8000 })
    assert.equal(report.results[0]?.state, 'completed', JSON.stringify(report))
    assert.ok(child.length)
    assert.ok(child[0].includes(ref) && child[0].includes('counts'))
    assert.ok(!child[0].includes(initial.hash))
    assert.doesNotMatch(child[0], /独有标记/)
    assert.deepEqual(report.results[0].offlineRefs.sort(), [item.ref, ref].sort())
    await close()
    for (const [name, dir] of [
      ['pi-plan-mode', 'disabled-plan'],
      ['pi-todo-list', 'disabled-todo'],
    ]) {
      renameSync(join(home, dir), local(name))
      pi('install', name)
    }
    await open(true)
    const restored = (await invoke('todo_get', { id: 'W1' })).item
    assert.equal(restored.ref, item.ref)
    assert.equal(restored.refs[0].offline, false)
    assert.equal(restored.refs[0].version, item.refs[0].version)
    await session.prompt('/plan revise')
    const draft = currentPlan(session)
    await invoke('plan_write', { status: 'ready', baseDraft: draft.draftId, body: '# 修订版正文' })
    await session.prompt('/plan approve')
    await session.prompt('/plan implement')
    await session.agent.waitForIdle()
    const stable = await invoke('todo_get', { id: 'W1', ref, section: 'acceptance' })
    assert.match(stable.workText, /原始要求/)
    assert.equal(stable.item.refs[0].version, restored.refs[0].version)
    publish('修订后要求')
    const revised = await invoke('todo_get', { id: 'W1', ref, section: 'acceptance' })
    assert.match(revised.workText, /修订后要求/)
    assert.notEqual(revised.item.refs[0].version, restored.refs[0].version)
  },
)
