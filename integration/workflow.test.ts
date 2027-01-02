import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { SessionManager, createGrepTool } from '@earendil-works/pi-coding-agent'
import planMode from '../pi-plan-mode/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'
import subagents from '../pi-subagents/src/index.ts'
import todo from '../pi-todo-list/src/index.ts'
import { home, harness, sample } from './harness.ts'

// Commands launch through a displayed custom message. Keep the real session entry
// and also verify that the host was asked to start exactly one turn.
function trackActions(app) {
  const actions = []
  const send = app.runtime.sendMessage
  app.runtime.sendMessage = (message, options) => {
    if (options?.triggerTurn || message.customType === 'pw:plan:action:v2') actions.push({ message, options })
    return send(message, options)
  }
  return () => {
    assert.deepEqual(app.messages, [])
    const entries = app.sm.getBranch().filter((e) => e.customType === 'pw:plan:action:v2')
    assert.equal(entries.length, actions.length)
    for (const { message, options } of actions) {
      assert.equal(options.triggerTurn, true)
      assert.equal(message.customType, 'pw:plan:action:v2')
      assert.equal(message.display, true)
      assert.equal(message.content, 'Start approved plan.')
      assert.match(message.details.label, /开始执行已批准的方案/)
    }
    return actions.length
  }
}

test('native SDK callbacks enforce read-only planning, optional questionnaire, compaction and append-only notes', async () => {
  const a = await harness([planMode, questionnaire])
  const launches = trackActions(a)
  const { sm, command, fire, tool } = a
  sm.appendMessage({ role: 'user', content: '前缀标记', timestamp: Date.now() })
  const before = structuredClone(sm.buildSessionProjection().messages)
  await command('plan', 'start')
  const note = (await fire('before_agent_start'))[0].message
  assert.doesNotMatch(note.content, /ask_user_question|todo_|spawn_agent|Explorer/)
  a.append(note)
  assert.deepEqual(await fire('before_agent_start'), [])
  assert.deepEqual(sm.buildSessionProjection().messages.slice(0, before.length), before)
  for (const name of [
    'bash',
    'write',
    'edit',
    'spawn_agent',
    'todo_list',
    'todo_get',
    'todo_status',
    'todo_create', 'todo_edit',
    'todo_delegate',
    'shell',
    'evaluate',
    'grep',
  ]) {
    assert.ok((await fire('tool_call', { toolName: name }))[0].block)
  }
  assert.equal((await fire('tool_call', { toolName: 'read' })).length, 0)
  assert.deepEqual(await fire('tool_call', { toolName: 'read', parentToolCallId: 'nested' }), [])
  assert.ok((await fire('tool_call', { toolName: 'write', parentToolCallId: 'nested' }))[0].block)
  assert.equal((await fire('tool_call', { toolName: 'ask_user_question' })).length, 1)
  await command('plan', 'settings')
  assert.equal((await fire('tool_call', { toolName: 'ask_user_question' })).length, 1)
  assert.deepEqual(await fire('before_agent_start'), [])
  await tool('plan_write', sample)
  const document = JSON.parse((await tool('plan_read')).content[0].text)
  assert.deepEqual(document, { body: sample.body, status: 'ready', baseDraft: a.plan().draftId })
  assert.equal(a.plan().title, '登录')
  sm.appendMessage({ role: 'user', content: '继续', timestamp: Date.now() })
  sm.appendCompaction('测试压缩', sm.getLeafId(), 4096)
  await fire('session_compact')
  const tail = sm.buildSessionProjection().messages.at(-1)
  assert.equal(tail.content, note.content)
  assert.match(tail.content, /review/)
  assert.match(tail.content, /Confirm key trade-offs and acceptance criteria/)
  assert.match(tail.content, /Delegate only read-only research/)
  assert.match(tail.content, /Do not implement until the user approves and starts/)
  assert.doesNotMatch(tail.content, /plan_read|plan_write|plan_edit|[一-龥]/)
  assert.deepEqual(await fire('before_agent_start'), [])
  assert.doesNotMatch(JSON.stringify(tail), /独有标记/)
  await command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.equal(launches(), 0)
  await assert.rejects(tool('plan_write', sample), /Tool unavailable in this phase/)
  assert.match(a.notices.at(-1).text, /当前阶段不可用/)
  const saved = (await fire('before_agent_start'))[0].message
  assert.match(saved.content, /Await user start/)
  a.append(saved)
  await command('plan', 'implement')
  assert.equal(a.plan().status, 'running')
  assert.equal(launches(), 1)
  assert.equal((await fire('tool_call', { toolName: 'write' })).length, 0)
  assert.deepEqual(a.errors(), [])
})

test('approval and launch are independent, display/export are local, no silent confirmation', async () => {
  const a = await harness([planMode])
  const launches = trackActions(a)
  await a.command('plan', 'start')
  await a.tool('plan_write', sample)
  const req = { ctx: a.ctx }
  a.events.emit('pw:plan:implement', req)
  assert.equal(req.handled, undefined)
  assert.equal(a.plan().approved, false)
  await a.command('plan', 'implement')
  await a.command('plan', 'fresh')
  assert.equal(a.plan().approved, false)
  assert.equal(launches(), 0)
  const output = join(home, 'export.md')
  await a.command('plan', 'export ' + output)
  assert.equal(readFileSync(output, 'utf8'), sample.body)
  await a.command('plan', 'export ' + output)
  assert.match(a.errors().at(-1).text, /已存在/)
  await a.command('plan', 'approve')
  assert.equal(launches(), 0)
  let n = 0
  a.events.on('pw:todo:probe', () => n++)
  const approval = a.plan().approvalId
  await a.command('plan', 'implement')
  await a.command('plan', 'implement')
  assert.equal(a.plan().approvalId, approval)
  assert.equal(a.plan().status, 'running')
  assert.equal(n, 0)
  assert.equal(launches(), 1)
})

test('fresh handoff only copies the approved plan, not parent conversation; ticket is single-use', async () => {
  const a = await harness([planMode])
  a.sm.appendMessage({ role: 'user', content: '旧历史', timestamp: Date.now() })
  const launches = trackActions(a)
  await a.command('plan', 'start')
  await a.tool('plan_write', sample)
  await a.command('plan', 'approve')
  let b, ticket, freshLaunches
  a.ctx.ui.confirm = async () => true
  a.ctx.newSession = async (opts) => {
    const sm = SessionManager.inMemory(home)
    await opts.setup(sm)
    b = await harness([planMode], sm)
    freshLaunches = trackActions(b)
    assert.equal(b.plan().status, 'handoff')
    assert.equal(b.plan().approvalId, a.plan().approvalId)
    assert.equal(freshLaunches(), 0)
    await assert.rejects(b.tool('plan_write', sample), /Tool unavailable/)
    await assert.rejects(b.tool('write'), /Tool denied/)
    const copied = SessionManager.inMemory(home)
    copied.appendCustomEntry('pw:plan:v2', { pw: 1, owner: b.plan().owner, value: structuredClone(b.plan()) })
    const other = await harness([planMode], copied)
    const otherLaunches = trackActions(other)
    await other.command('plan', 'receive ' + b.plan().handoff)
    assert.match(other.errors()[0].text, /交接标记无效/)
    assert.equal(otherLaunches(), 0)
    await other.command('plan', 'revise')
    await other.command('plan', 'exit')
    assert.equal(other.plan().status, 'saved')
    assert.equal(other.plan().handoff, undefined)
    await other.command('plan', 'receive ' + b.plan().handoff)
    assert.match(other.errors().at(-1).text, /交接标记无效/)
    assert.equal(otherLaunches(), 0)
    await opts.withSession({
      sendUserMessage: async (m, options) => {
        assert.equal(options.expandPromptTemplates, true)
        assert.match(m, /^\/plan receive [0-9a-f-]{36}$/)
        ticket = m.slice('/plan '.length)
        await b.command('plan', ticket)
      },
    })
    return { cancelled: false }
  }
  await a.command('plan', 'fresh')
  assert.deepEqual(a.errors(), [])
  assert.equal(a.plan().status, 'saved')
  assert.equal(launches(), 0)
  assert.equal(b.plan().status, 'running')
  assert.notEqual(a.plan().owner, b.plan().owner)
  assert.equal(freshLaunches(), 1)
  assert.doesNotMatch(JSON.stringify(b.sm.getBranch()), /旧历史/)
  assert.doesNotMatch(JSON.stringify(b.sm.buildSessionProjection().messages), /旧历史|plan receive/)
  assert.equal(b.plan().handoff, undefined)
  assert.deepEqual(b.errors(), [])
  assert.equal(b.plan().body, sample.body)
  await b.command('plan', ticket)
  assert.equal(freshLaunches(), 1)
  assert.match(b.errors()[0].text, /交接标记无效/)
})

test('settings edit exact permissions, cancel safely, keep other keys and enforce proxy and skill boundaries', async (t) => {
  const path = join(home, 'pi-plan-mode.json')
  const a = await harness([planMode, questionnaire])
  const skill = join(home, 'restricted.md')
  writeFileSync(skill, 'restricted-body')
  writeFileSync(path, JSON.stringify({ existing: 42 }))
  t.after(() => unlinkSync(path))
  a.runtime.getActiveTools = () => [...a.tools.keys(), 'read', 'spawn_agent', 'bash', 'get_subagent_result']
  a.runtime.getAllTools = () => [
    ...['read', 'grep'].map((name) => ({ name, sourceInfo: { source: 'builtin' } })),
    { name: 'spawn_agent', sourceInfo: { source: 'extension' } },
    { name: 'remote_search', exposure: 'deferred', sourceInfo: { source: 'extension' } },
  ]
  a.runtime.getCommands = () => [{ name: 'skill:restricted', source: 'skill', sourceInfo: { path: skill } }]
  a.sm.appendCustomEntry('pw:interaction:v1', { pw: 1, value: true })
  const blocked = async (toolName, input = {}, nested = false) =>
    (await a.fire('tool_call', { toolName, input, parentToolCallId: nested ? 'parent' : undefined })).some(
      (r) => r.block,
    )
  const choose = async (...steps) => {
    a.ctx.ui.select = async (_, rows) => {
      const choice = steps.shift()
      const picked = rows.find((row) => row === choice || row.startsWith(choice + '  ·  '))
      assert.ok(picked, JSON.stringify({ choice, rows }))
      return picked
    }
    await a.command('plan', 'settings')
    assert.deepEqual(steps, [])
    assert.deepEqual(a.errors(), [])
  }
  await a.command('plan', 'start')
  assert.equal(await blocked('ask_user_question'), true)
  assert.ok(await blocked('spawn_agent'))
  await choose('工具', '· spawn_agent', '返回', '保存')
  assert.ok(await blocked('spawn_agent'), 'declined extra tool')
  a.ctx.ui.confirm = async () => true
  await choose('工具', '· spawn_agent', '✓ grep', '返回', '技能', '✓ restricted', '返回', '取消')
  assert.ok(await blocked('spawn_agent'))
  await choose('工具', '· spawn_agent', '✓ grep', '返回', '技能', '✓ restricted', '返回', '保存')
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    existing: 42,
    tools: { spawn_agent: true, grep: false },
    skills: { restricted: false },
  })
  assert.equal(await blocked('spawn_agent'), false)
  assert.equal(await blocked('spawn_agent', {}, true), false)
  assert.ok(await blocked('remote_search', {}, true))
  await choose('工具', '· remote_search', '返回', '保存')
  assert.equal(await blocked('remote_search', {}, true), false)
  assert.ok(await blocked('get_subagent_result'))
  assert.ok(await blocked('bash'))
  assert.ok(await blocked('plan_read', { view: 'grep' }))
  await assert.rejects(a.tool('plan_read', { view: 'grep', pattern: 'x' }), /grep denied during planning/)
  assert.match(a.notices.at(-1).text, /未允许 grep/)
  assert.ok(await blocked('read', { path: '@./restricted.md' }))
  assert.match(a.notices.at(-1).text, /未允许读取该技能/)
  assert.equal(await blocked('read', { path: 'other.md' }), false)
  assert.equal((await a.fire('input', { text: '/skill:restricted foo' }))[0].action, 'handled')
  await a.tool('plan_write', sample)
  await a.command('plan', 'approve')
  assert.ok(await blocked('read', { path: skill }))
  await assert.rejects(a.tool('plan_read', { view: 'grep', pattern: 'secret' }), /grep denied during planning/)
  await a.command('plan', 'revise')
  await choose('工具', '· grep', '返回', '保存')
  await assert.rejects(a.tool('plan_read', { view: 'grep', path: skill, pattern: 'secret' }), /Skill access denied/)
  assert.ok(await blocked('grep', { path: home, glob: 'restricted.md' }))
  const input = { path: home, pattern: 'secret' }
  assert.equal(await blocked('grep', input), false)
  assert.equal(input.glob, '!/restricted.md')
  const nativeGrep = await createGrepTool(home).execute('test', { ...input, pattern: 'restricted-body' })
  assert.equal(nativeGrep.content[0].text, 'No matches found')
  const search = await a.tool('plan_read', { view: 'grep', path: home, pattern: 'restricted-body' })
  assert.equal(search.content[0].text, 'No matches found')
  a.ctx.hasUI = false
  a.runtime.setActiveTools = () => {} // Simulate a host that keeps the questionnaire registered.
  await a.fire('before_agent_start')
  assert.ok(await blocked('ask_user_question'))
  const { hiddenDeclarations } = a.tools
    .get('plan_read')
    .definition.prepareLoadout({ declared: [{ name: 'ask_user_question' }] })
  assert.deepEqual(hiddenDeclarations, ['ask_user_question'])
  a.ctx.hasUI = true
  writeFileSync(path, '{"tools":{"spawn_agent":"false"}}')
  await a.fire('before_agent_start')
  assert.ok(await blocked('spawn_agent'))
  assert.ok(await blocked('read'))
  assert.equal(await blocked('plan_read'), false)
  await a.command('plan', 'archive')
  assert.equal(await blocked('write'), false)
  assert.deepEqual(await a.fire('input', { text: '/skill:restricted' }), [])
})

test('Plan phase note is independent of optional tools and permissions', async () => {
  const a = await harness([planMode])
  await a.command('plan', 'start')
  const note = (await a.fire('before_agent_start'))[0].message
  a.append(note)
  a.runtime.getActiveTools = () => ['ask_user_question', 'todo_list', 'todo_get', 'todo_status', 'todo_create', 'todo_edit', 'spawn_agent', 'plan_read']
  assert.deepEqual(await a.fire('before_agent_start'), [])
  const b = await harness([planMode, questionnaire])
  await b.command('plan', 'start')
  assert.equal((await b.fire('before_agent_start'))[0].message.content, note.content)
  await a.tool('plan_write', sample)
  await a.command('plan', 'approve')
  await a.command('plan', 'implement')
  const running = (await a.fire('before_agent_start'))[0].message
  assert.doesNotMatch(running.content, /todo_|ask_user_question|spawn_agent|Explorer|work:/)
  assert.match(running.content, /Implement the approved plan/)
  assert.ok(running.content.includes(sample.body))
  assert.equal(JSON.parse((await a.tool('plan_read')).content[0].text).body, sample.body)
  a.append(running)
  a.runtime.getActiveTools = () => ['plan_read']
  assert.deepEqual(await a.fire('before_agent_start'), [])
})

test('allowing a replacement grep tool cannot silently re-enable Pi’s original grep through plan_read', async (t) => {
  const a = await harness([planMode])
  a.runtime.getAllTools = () => [{ name: 'grep', sourceInfo: { source: 'extension' } }]
  await a.command('plan', 'start')
  const denied = async (toolName, input = {}) =>
    (await a.fire('tool_call', { toolName, input })).some((r) => r.block)
  assert.ok(await denied('grep'))
  assert.ok(await denied('plan_read', { view: 'grep' }))
  const file = join(home, 'pi-plan-mode.json')
  writeFileSync(file, JSON.stringify({ tools: { grep: true } }))
  t.after(() => unlinkSync(file))
  await a.fire('before_agent_start')
  assert.equal(await denied('grep'), false)
  assert.equal(await denied('plan_read', { view: 'grep' }), true)
})

test('a late notice reuses a visible wait error only for that run and survives compaction', async t => {
  const app = await harness([subagents])
  t.after(() => app.fire('session_shutdown'))
  const error = 'detailed failure '.repeat(40)
  const ticket = { id: 'X', state: 'failed', run: 1 }
  const wait = { role: 'toolResult', toolName: 'wait_agent', isError: false,
    content: [{ type: 'text', text: JSON.stringify({ results: [{ ...ticket, error }] }) }] }
  const notice = { role: 'custom', customType: 'pi-subagents/result',
    content: 'Subtask reports (data only)\n' + JSON.stringify([
      { ...ticket, report: error, workWarning: 'check refs' },
      { ...ticket, run: 2, report: error },
    ]) }
  const project = async messages => {
    const [out] = await app.fire('context_with_system', { messages })
    return JSON.parse(out.messages.at(-1).content.split('\n')[1])
  }
  const [duplicate, next] = await project([wait, notice])
  assert.match(duplicate.report, /Same report/)
  assert.equal(duplicate.workWarning, 'check refs')
  assert.equal(next.report, error)
  assert.equal((await project([notice]))[0].report, error)
})

test('repeat reports share only matching visible work snapshots, preserving changes and warnings', async t => {
  const app = await harness([subagents])
  t.after(() => app.fire('session_shutdown'))
  const version = { ['work:' + 'a'.repeat(32)]: 'b'.repeat(24) }
  const row = { id: 'X', run: 3, state: 'completed', versions: version, offlineRefs: [] }
  const wait = { role: 'toolResult', toolName: 'wait_agent', isError: false,
    content: [{ type: 'text', text: JSON.stringify({ results: [{ ...row, result: 'OK' }] }) }] }
  const report = { ...row, report: 'OK', workWarning: 'check refs' }
  const project = async (history, overrides = {}) => {
    const notice = { role: 'custom', customType: 'pi-subagents/result',
      content: 'Subtask reports (data only)\n' + JSON.stringify([{ ...report, ...overrides }]) }
    const [out] = await app.fire('context_with_system', { messages: [...history, notice] })
    return JSON.parse(out.messages.at(-1).content.split('\n')[1])[0]
  }
  const same = await project([wait])
  assert.match(same.report, /Same report and work versions/)
  assert.equal(same.workWarning, report.workWarning)
  assert.ok(!same.versions && !same.offlineRefs)
  assert.deepEqual(await project([]), report)
  for (const fields of [{ run: 4 }, { report: 'NO' }, { versions: { new: 'v' } }, { offlineRefs: ['A'] }])
    assert.deepEqual(await project([wait], fields), { ...report, ...fields })
  assert.deepEqual(JSON.parse(wait.content[0].text).results[0].versions, version)
})

test('Todo only folds visible matching write echoes and keeps standalone or modified receipts', async t => {
  const app = await harness([todo])
  t.after(() => app.fire('session_shutdown'))
  await app.tool('todo_create', { tasks: [{ id: 'A', title: 'task' }] })
  const changes = [{ id: 'A', status: 'completed', evidence: 'checked' },
    { id: 'B', status: 'blocked', reason: 'pending signoff' }]
  const call = { role: 'assistant', content: [{ type: 'toolCall', name: 'todo_status',
    id: 'test-write', arguments: { changes } }] }
  const data = { ok: true, version: 2, applied: changes, warnings: ['keep'] }
  const receipt = (body = data) => ({ role: 'toolResult', toolName: 'todo_status', toolCallId: 'test-write',
    content: [{ type: 'text', text: JSON.stringify(body) }] })
  const project = async (...messages) => {
    const [out] = await app.fire('context_with_system', { messages })
    return out?.messages.at(-1).content[0].text
  }
  const saved = receipt()
  assert.deepEqual(JSON.parse(await project(call, saved)), { ...data, applied: [
    { id: 'A', status: 'completed' }, { id: 'B', status: 'blocked' },
  ] })
  assert.deepEqual(JSON.parse(saved.content[0].text), data)
  assert.equal(await project(saved), undefined)
  assert.equal(await project(call, { ...saved, isError: true }), undefined)
  assert.equal(await project(call, { ...saved, toolCallId: 'other' }), undefined)
  assert.equal(await project(call, receipt({ ...data, applied: [
    { ...changes[0], evidence: 'normalized' }, { ...changes[1], truncated: true },
  ] })), undefined)
  assert.equal(await project(call, receipt({ ...data, applied: [...changes].reverse() })), undefined)
})

test('long plans use an explicit document read at launch', async () => {
  const a = await harness([planMode])
  await a.command('plan', 'start')
  const body = '# 长计划\n\n' + '保留全文。'.repeat(2000) + '末尾验收'
  await a.tool('plan_write', { body, status: 'ready' })
  await a.command('plan', 'approve')
  await a.command('plan', 'implement')
  const note = (await a.fire('before_agent_start'))[0].message
  assert.match(note.content, /plan_read\(\{\}\).*pause/)
  assert.doesNotMatch(note.content, /保留全文|末尾验收/)
  assert.equal(JSON.parse((await a.tool('plan_read')).content[0].text).body, body)
})
