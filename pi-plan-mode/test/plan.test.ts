import { test, after } from 'node:test'
import { Check } from 'typebox/value'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { loadState } from '../src/common/storage.ts'
import planMode from '../src/index.ts'
import { PLAN, MAX_BODY, history } from '../src/model.ts'

const home = mkdtempSync(join(tmpdir(), 'pi-plan-test-'))
process.env.PI_CODING_AGENT_DIR = home
after(() => rmSync(home, { force: true, recursive: true }))
function makeCtx() {
  const sm = SessionManager.create(home, home),
    ctx = { sessionManager: sm }
  sm.appendMessage({ role: 'user', content: '父会话标记', timestamp: Date.now() })
  return { ctx, sm }
}

function runtime(sm = makeCtx().sm, queued = undefined) {
  const hooks = new Map(),
    tools = {},
    changes = [],
    sent = []
  const on = (key, cb) => hooks.set(key, [...(hooks.get(key) ?? []), cb])
  const emit = (key, data) => hooks.get(key)?.forEach((cb) => cb(data))
  on('work:changed', (data) => changes.push(data))
  const ctx = {
    sessionManager: sm,
    cwd: home,
    hasUI: true,
    mode: 'rpc',
    isIdle: () => true,
    ui: {
      setStatus() {},
      notify(msg, level) {
        if (level === 'error') throw Error(msg)
      },
    },
  }
  let command
  const names = ['plan_read', 'plan_write', 'read', 'grep', 'find', 'ls', 'ask_user_question', 'write']
  planMode({
    events: { on, emit },
    on,
    appendEntry: (key, data) => sm.appendCustomEntry(key, data),
    registerCommand: (_, opts) => {
      command = (arg) => opts.handler(arg, ctx)
    },
    registerTool: (t) => {
      tools[t.name] = t
    },
    getAllTools: () => names.map((name) => ({ name, sourceInfo: { source: 'builtin' } })),
    getActiveTools: () => names,
    getCommands: () => [],
    sendUserMessage: (msg) => sent.push(msg),
    sendMessage: (note) => queued ? queued.push(note) : sm.appendCustomMessageEntry(note.customType, note.content, false, note.details),
  })
  const fire = (key, event = {}) =>
    hooks
      .get(key)
      .map((cb) => cb(event, ctx))
      .at(-1)
  fire('session_start')
  const hidden = () =>
    tools.plan_read.prepareLoadout({ declared: names.map((name) => ({ name })) }).hiddenDeclarations
  const run = async (name, args = {}) => {
    const res = await tools[name].execute('call', args, undefined, undefined, ctx)
    return JSON.parse(res.content[0].text)
  }
  return { ctx, sm, command, hidden, run, fire, changes, sent, names, tools, emit }
}

test('settings filter proxy views and skills without replaying the planning note', async () => {
  const { command, hidden, fire, run, sm } = runtime()
  await command('start')
  const { message } = fire('before_agent_start')
  sm.appendCustomMessageEntry(message.customType, message.content, false, message.details)
  const file = join(home, 'pi-plan-mode.json')
  try {
    writeFileSync(
      file,
      JSON.stringify({
        tools: { ls: false, grep: false, find: false, ask_user_question: true },
        skills: { blocked: false },
      }),
    )
    const systemPromptOptions = { skills: [{ name: 'blocked', filePath: join(home, 'SKILL.md') }] }
    assert.equal(fire('before_agent_start', { systemPromptOptions }), undefined)
    assert.deepEqual(systemPromptOptions.skills, [])
    assert.ok(!hidden().includes('ask_user_question'))
    for (const view of ['ls', 'grep', 'find']) {
      assert.ok(hidden().includes(view))
      assert.ok(fire('tool_call', { toolName: 'plan_read', input: { view } }).block)
      await assert.rejects(run('plan_read', { view }), /denied/i)
    }
    assert.ok(fire('tool_call', { toolName: 'read', input: { path: join(home, 'SKILL.md') } }).block)
  } finally {
    rmSync(file, { force: true })
  }
})

const body = '# 登录优化\n\n保留旧接口。  \n\n- [ ] 增加回归测试\n'
const ready = { body, status: 'ready' }

test('ordinary sessions and archived plans hide all document tools, only users can approve and start', async () => {
  const { ctx, tools, command, fire, run, sent, changes, hidden } = runtime()
  const names = ['plan_read', 'plan_write']
  const blocked = (toolName) => !!fire('tool_call', { toolName, input: {} })?.block
  assert.deepEqual(Object.keys(tools).sort(), [...names].sort())
  assert.deepEqual(hidden(), names)
  assert.ok(names.every(blocked))
  await assert.rejects(run('plan_write', ready), /No active plan/)
  await assert.rejects(run('plan_read'), /No active plan/)
  await command('start')
  assert.deepEqual(hidden(), ['ask_user_question', 'write'])
  assert.ok(names.every(n => !blocked(n)))
  assert.ok(blocked('write') && blocked('ask_user_question'))
  const receipt = await run('plan_write', ready)
  assert.equal(receipt.status, 'ready')
  assert.ok(!loadState(ctx, PLAN).approved)
  assert.equal(sent.length, 0)
  assert.deepEqual(await run('plan_read'), { body, baseDraft: receipt.baseDraft, status: 'ready' })
  await command('approve')
  const approval = loadState(ctx, PLAN)
  assert.equal(approval.status, 'saved')
  assert.equal(approval.title, '登录优化')
  assert.equal(approval.body, body)
  assert.equal(sent.length, 0)
  assert.match(fire('before_agent_start').message.content, /Await user start/)
  assert.ok(blocked('plan_write') && blocked('write') && !blocked('plan_read'))
  assert.equal(tools.plan_edit, undefined)
  await assert.rejects(run('plan_write', ready), /unavailable/)
  await assert.rejects(run('plan_read', { view: 'ls' }), /denied/)
  await command('implement')
  assert.deepEqual(hidden(), ['plan_write'])
  assert.ok(!blocked('write') && blocked('plan_write'))
  assert.equal((await run('plan_read')).status, 'running')
  const note = fire('before_agent_start').message
  assert.match(note.content, /Implement the approved plan.*reapproval/)
  assert.ok(note.content.endsWith(body))
  assert.deepEqual(sent, ['Start approved plan.'])
  await command('exit')
  assert.deepEqual(hidden(), names)
  assert.ok(names.every(blocked))
  await assert.rejects(run('plan_read'), /No active plan/)
  assert.deepEqual(changes, [])
  assert.equal(history(ctx).length, 1)
})

test('no v1 restoration, history, publication or draft migration in an existing session', async () => {
  const { sm } = makeCtx()
  const legacy = {
    pw: 1, owner: sm.getSessionId(),
    value: { approved: true, approvalId: 'old', status: 'running', body: 'legacy', tasks: [{ id: 'T1' }] },
  }
  sm.appendCustomEntry('pw:plan:v1', legacy)
  sm.appendCustomMessageEntry('pw:mode:v1', 'old note', false, { token: 'old' })
  const { ctx, hidden, tools, command, fire, run } = runtime(sm)
  assert.equal(loadState(ctx, PLAN), undefined)
  assert.deepEqual(history(ctx), [])
  assert.equal(fire('before_agent_start'), undefined)
  assert.equal(tools.plan_submit, undefined)
  assert.equal(hidden().length, 2)
  await assert.rejects(run('plan_read'), /No active plan/)
  await command('start')
  assert.equal((await run('plan_read')).body, '')
  await run('plan_write', ready)
  await command('approve')
  assert.deepEqual(history(ctx).map(p => p.body), [body])
  const state = loadState(ctx, PLAN)
  for (const field of ['tasks', 'sections', 'decisions', 'acceptance', 'constraints', 'open', 'goal', 'changes'])
    assert.ok(!(field in state))
  assert.deepEqual(sm.getBranch().find(e => e.customType === 'pw:plan:v1').data, legacy)
  assert.equal(existsSync(join(home, 'task-details')), false)
})

test('old schema fields, malformed raw JSON and coercions fail before any session write', async () => {
  const { command, sm, tools, run } = runtime()
  await command('start')
  const stamp = sm.getLeafId()
  for (const [tool, args] of [
    ...['title', 'goal', 'tasks', 'open', 'sections', 'constraints', 'decisions', 'acceptance']
      .map(key => ['plan_write', { ...ready, [key]: [] }]),
    ['plan_write', { body: 2 }], ['plan_write', { body, status: 'approved' }], ['plan_write', {}],
    ['plan_write', { body, baseDraft: false }], ['plan_write', { body: 'x'.repeat(MAX_BODY + 1) }],
    ['plan_write', { oldText: 'a', newText: 'b', baseDraft: 'd' }],
  ]) {
    const t = tools[tool]
    assert.equal(Check(t.parameters, args), false, JSON.stringify(args).slice(0, 100))
    assert.throws(() => t.prepareArguments(args))
    await assert.rejects(run(tool, args))
  }
  for (const input of [{ status: 'ready' }, { status: 'draft' }, { body: '\t \n' }, { body: '\x1b[2J' }])
    await assert.rejects(run('plan_write', input))
  await assert.rejects(run('plan_read', { path: '.' }), /Use \{\}/)
  await assert.rejects(run('plan_read', { view: 'ls', pattern: 'x' }), /pattern/)
  await assert.rejects(run('plan_read', { view: 'grep' }), /pattern/)
  await assert.rejects(tools.plan_write.execute('x', ready, AbortSignal.abort(), undefined, {}), /Cancelled/)
  assert.equal(sm.getLeafId(), stamp)
})

test('full writes preserve Markdown and line endings, literal dollar signs and unchanged whitespace', async () => {
  const { ctx, command, run } = runtime()
  await command('start')
  const original = '~~~sh\r\n# 代码示例\r\n~~~\r\n# 正文标题 ###\r\n\t数值  \r\n再见\r\n'
  const draft = await run('plan_write', { body: original })
  assert.equal(draft.status, 'planning')
  assert.equal(loadState(ctx, PLAN).title, '正文标题')
  const changed = original.replace('数值', () => '$& $1 $$')
  const a = await run('plan_write', { baseDraft: draft.baseDraft, body: changed })
  assert.notEqual(a.baseDraft, draft.baseDraft)
  const cleaned = changed.replace('再见\r\n', '')
  const b = await run('plan_write', { baseDraft: a.baseDraft, body: cleaned, status: 'ready' })
  assert.equal(b.status, 'ready')
  assert.equal((await run('plan_read')).body, '~~~sh\r\n# 代码示例\r\n~~~\r\n# 正文标题 ###\r\n\t$& $1 $$  \r\n')
  const c = await run('plan_write', { baseDraft: b.baseDraft, body: cleaned.replace('正文标题', '新标题') })
  assert.equal(loadState(ctx, PLAN).title, '新标题')
  assert.equal(c.status, 'planning')
  const d = await run('plan_write', { baseDraft: c.baseDraft, body: '一个单段方案' })
  assert.equal(loadState(ctx, PLAN).title, '未命名方案')
  const e = await run('plan_write', { baseDraft: d.baseDraft, status: 'ready' })
  assert.equal(e.status, 'ready')
  assert.equal((await run('plan_read')).body, '一个单段方案')
})

test('full replacements reject stale, empty and oversized documents', async () => {
  const { command, run, sm } = runtime()
  await command('start')
  const first = await run('plan_write', { body: 'aaa' })
  const current = await run('plan_read')
  const stamp = sm.getLeafId()
  const edit = { baseDraft: current.baseDraft, body: 'ok' }
  await assert.rejects(run('plan_write', { body: 'rewrite' }), /Missing baseDraft/)
  await assert.rejects(run('plan_write', { status: 'ready' }), /Missing baseDraft/)
  await assert.rejects(run('plan_write', { ...edit, body: ' ' }), /empty/)
  await assert.rejects(run('plan_write', { ...edit, body: 'x'.repeat(MAX_BODY + 1) }), /maxLength|64000|exceeds|length|characters/i)
  assert.equal(sm.getLeafId(), stamp)
  assert.deepEqual(await run('plan_read'), current)
  await run('plan_write', edit)
  await assert.rejects(run('plan_write', { ...ready, baseDraft: first.baseDraft }), /Stale/)
  await assert.rejects(run('plan_write', edit), /Stale/)
  assert.equal((await run('plan_read')).body, 'ok')
})

test('a new revision stays read-only pending human approval, cancelling restores the approved snapshot', async () => {
  const { command, run, ctx, sent, hidden } = runtime()
  await command('start')
  const first = await run('plan_write', ready)
  await command('approve')
  await command('implement')
  const original = loadState(ctx, PLAN)
  await command('revise')
  const revised = await run('plan_read')
  assert.notEqual(revised.baseDraft, first.baseDraft)
  assert.equal(revised.body, body)
  assert.ok(hidden().includes('write'))
  await assert.rejects(run('plan_write', { body: 'v2', baseDraft: first.baseDraft }), /Stale/)
  await run('plan_write', { baseDraft: revised.baseDraft, body: body.replace('旧接口', '新接口'), status: 'ready' })
  await command('exit')
  assert.equal(loadState(ctx, PLAN).approvalId, original.approvalId)
  assert.equal((await run('plan_read')).body, body)
  assert.equal((await run('plan_read')).status, 'running')
  await command('revise')
  await run('plan_write', { body: 'v2', baseDraft: (await run('plan_read')).baseDraft, status: 'ready' })
  await command('approve')
  assert.deepEqual(history(ctx).map(p => [p.revision, p.body]), [[2, 'v2'], [1, body]])
  assert.equal((await run('plan_read')).status, 'saved')
  assert.ok(hidden().includes('write'))
  assert.deepEqual(sent, ['Start approved plan.'])
  await command('implement')
  assert.deepEqual(sent, ['Start approved plan.', 'Start approved plan.'])
})

test('menu archive and explicit archive retire a revision permanently, exit alone can restore it', async () => {
  for (const mode of ['menu', 'command']) {
    const { ctx, sm, command, run, fire, sent } = runtime()
    await command('start')
    await run('plan_write', ready)
    await command('approve')
    await command('implement')
    const note = fire('before_agent_start').message
    sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
    await command('revise')
    let menu
    ctx.ui.select = async (_, options) => {
      menu = options
      return '结束当前计划并归档'
    }
    await command(mode === 'menu' ? '' : 'archive')
    if (mode === 'menu') assert.ok(menu.includes('取消修订并恢复原批准版本'))
    assert.equal(loadState(ctx, PLAN).status, 'archived')
    const stamp = sm.getLeafId()
    await command('exit')
    assert.equal(sm.getLeafId(), stamp)
    assert.equal(loadState(ctx, PLAN).status, 'archived')
    assert.equal(loadState(ctx, PLAN).previous, undefined)
    assert.equal(history(ctx).length, 1)
    assert.match(fire('before_agent_start').message.content, /Planning ended/)
    await assert.rejects(run('plan_read'), /No active plan/)
    assert.equal(sent.length, 1)
  }
})

test('direct approvals during streaming cannot silently approve a future draft', async () => {
  for (const action of ['approve', 'save']) {
    const { command, ctx, run } = runtime()
    await command('start')
    const receipt = await run('plan_write', ready)
    const warnings = []
    ctx.ui.notify = (text, level) => warnings.push([text, level])
    ctx.isIdle = () => false
    ctx.waitForIdle = async () => {
      ctx.isIdle = () => true
      await run('plan_write', { status: 'ready', body: '未审阅的替换稿', baseDraft: receipt.baseDraft })
    }
    await command(action)
    assert.equal((await run('plan_read')).body, body)
    assert.equal(loadState(ctx, PLAN).status, 'ready')
    assert.deepEqual(history(ctx), [])
    assert.match(warnings.at(-1)[0], /本轮仍在进行/)
    assert.equal(warnings.at(-1)[1], 'warning')
  }
})

test('a user cannot approve a different document than the one open for review', async () => {
  const { command, run, ctx, sent } = runtime()
  await command('start')
  const first = await run('plan_write', ready)
  ctx.ui.select = async (_title, choices) => {
    if (choices.includes('选择审阅操作…')) return '选择审阅操作…'
    await run('plan_write', { baseDraft: first.baseDraft, body: body.replace('旧接口', '另一接口'), status: 'ready' })
    return '批准并仅保存'
  }
  await assert.rejects(command('review'), /审阅期间已变化/)
  assert.equal(loadState(ctx, PLAN).approved, false)
  assert.match((await run('plan_read')).body, /另一接口/)
  assert.deepEqual(history(ctx), [])
  assert.deepEqual(sent, [])
})

test('real session tree and fork isolate draft writes, approval history and permissions', async () => {
  const { sm, ctx, command, run, fire, hidden } = runtime()
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ready' }], timestamp: Date.now() })
  await command('start')
  const draft = await run('plan_write', { body })
  const root = sm.getLeafId()
  const change = newText => run('plan_write', { body: body.replace('回归测试', newText), status: 'ready', baseDraft: draft.baseDraft })
  const left = await change('左分支')
  await command('approve')
  const saved = sm.getLeafId()
  sm.branch(root)
  fire('session_tree')
  assert.ok(!hidden().includes('plan_write'))
  await change('右分支')
  await assert.rejects(run('plan_write', { ...ready, baseDraft: left.baseDraft }), /Stale/)
  assert.deepEqual(history(ctx), [])
  assert.doesNotMatch(JSON.stringify(sm.getBranch()), /左分支/)
  const fork = runtime(SessionManager.forkFrom(sm.getSessionFile(), home, home))
  assert.match((await fork.run('plan_read')).body, /右分支/)
  await fork.command('approve')
  assert.equal(loadState(fork.ctx, PLAN).owner, fork.sm.getSessionId())
  assert.equal((await run('plan_read')).status, 'ready')
  sm.branch(saved)
  fire('session_tree')
  assert.ok(hidden().includes('plan_write'))
  assert.match(history(ctx)[0].body, /左分支/)
  assert.match(history(fork.ctx)[0].body, /右分支/)
})

test('fresh sends only the approved document, recovery needs no external detail files', async () => {
  const original = runtime()
  await original.command('start')
  await original.run('plan_write', ready)
  await original.command('approve')
  let next
  original.ctx.newSession = async ({ setup, withSession }) => {
    const sm = SessionManager.create(home, home)
    await setup(sm)
    next = runtime(sm)
    assert.equal((await next.run('plan_read')).status, 'handoff')
    await withSession({ sendUserMessage: (msg) => next.command(msg.slice(6)) })
    return { cancelled: false }
  }
  await original.command('fresh')
  assert.equal((await original.run('plan_read')).status, 'saved')
  assert.equal((await next.run('plan_read')).status, 'running')
  assert.equal((await next.run('plan_read')).body, body)
  assert.doesNotMatch(JSON.stringify(next.sm.getBranch()), /父会话标记|work:index/)
  assert.equal(existsSync(join(home, 'task-details')), false)
  assert.deepEqual(next.changes, [])
})

test('long plans survive export, handoff and compaction without partial requirements or repeated notes', async () => {
  const { command, run, fire, sm } = runtime()
  await command('start')
  const long = '# 批准稿\n\n' + '换行  \n'.repeat(1100) + '末尾约束\n'
  await run('plan_write', { body: long, status: 'ready' })
  await command('approve')
  const file = join(home, 'long plan.md')
  await command('export "' + file + '"')
  assert.equal(readFileSync(file, 'utf8'), long)
  await assert.rejects(command('export "' + file + '"'), /已存在/)
  await command('implement')
  const note = fire('before_agent_start').message
  assert.match(note.content, /plan_read\(\{\}\).*before implementing.*pause/)
  assert.doesNotMatch(note.content, /换行|末尾约束/)
  assert.ok(note.content.length < 500)
  sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
  assert.equal(fire('before_agent_start'), undefined)
  sm.appendMessage({ role: 'user', content: '继续', timestamp: Date.now() })
  sm.appendCompaction('测试摘要', sm.getLeafId(), 4096)
  fire('session_compact')
  const restored = sm.buildSessionProjection().messages.at(-1).content
  assert.match(restored, /Previously started plan.*reapproval/)
  assert.match(restored, /Before further work.*plan_read.*pause/)
  assert.doesNotMatch(restored, /Implement the approved plan|换行|末尾约束/)
  assert.equal(fire('before_agent_start'), undefined)
  assert.equal((await run('plan_read')).body, long)
})

test('compact English declarations and receipts, Chinese labels, no planning shortcuts in default prompts', async () => {
  const { tools, ctx, emit, command, fire } = runtime()
  const info = {}
  emit('pi:tool-info:zh', { reply: map => Object.assign(info, map) })
  let size = 0
  for (const { name, description, parameters, promptSnippet, promptGuidelines } of Object.values(tools)) {
    const text = JSON.stringify({ name, description, parameters })
    assert.match(info[name], /[一-龥]/)
    assert.doesNotMatch(text, /[一-龥]|plan_submit|decisions|constraints|tasks|sections/)
    assert.equal(promptSnippet, undefined)
    assert.equal(promptGuidelines, undefined)
    size += text.length
  }
  assert.ok(size < 1100, 'total plan declarations ' + size)
  await command('start')
  assert.match(fire('before_agent_start').message.content, /Do not implement until the user approves and starts/)
  const render = (res, isError = false) => tools.plan_read.renderResult(res, {}, {}, { isError }).render(100).join(' ')
  assert.match(render({ content: [{ type: 'text', text: 'Role denied' }] }, true), /角色/)
  const saved = await tools.plan_write.execute('x', ready, undefined, undefined, ctx)
  assert.match(render(saved), /已送审/)
  assert.match(saved.content[0].text, /review/)
  assert.doesNotMatch(saved.content[0].text, /[一-龥]/)
  const read = await tools.plan_read.execute('x', {}, undefined, undefined, ctx)
  assert.match(render(read), /保留旧接口/)
})

test('manual editing guards concurrent changes, notifies the model and preserves previous approvals', async () => {
  const { ctx, command, run, sm, fire, sent } = runtime()
  await command('start')
  const original = await run('plan_write', ready)
  await command('approve')
  const stamp = sm.getLeafId()
  for (const result of [undefined, body]) {
    ctx.ui.editor = async (_, initial) => { assert.equal(initial, body); return result }
    await command('edit')
    assert.equal(sm.getLeafId(), stamp)
  }
  ctx.ui.editor = async () => '   '
  await assert.rejects(command('edit'))
  assert.equal(sm.getLeafId(), stamp)
  const edited = '# Go backend'
  ctx.ui.editor = async () => edited
  await command('edit')
  const next = await run('plan_read')
  assert.equal(next.body, edited)
  assert.equal(next.status, 'ready')
  assert.equal(loadState(ctx, PLAN).revision, 2)
  assert.equal(loadState(ctx, PLAN).approved, false)
  assert.deepEqual(sent, [])
  assert.match(fire('before_agent_start').message.content, /user edited.*plan_read/)
  await assert.rejects(run('plan_write', { body, baseDraft: original.baseDraft }), /Stale/)
  ctx.ui.editor = async () => {
    await run('plan_write', { body: 'concurrent', baseDraft: next.baseDraft })
    return 'stale'
  }
  await assert.rejects(command('edit'), /已变化/)
  assert.equal((await run('plan_read')).body, 'concurrent')
  await command('exit')
  assert.equal((await run('plan_read')).body, body)
})

test('long plan and search results have compact previews and one full payload', async () => {
  const { ctx, command, run, tools } = runtime()
  await command('start')
  const long = '# Example\n' + 'line\n'.repeat(100) + 'final constraint'
  const draft = await run('plan_write', { body: long })
  assert.ok(JSON.stringify(draft).length < 90)
  const read = await tools.plan_read.execute('x', {}, undefined, undefined, ctx)
  const render = (r, expanded = false) => tools.plan_read.renderResult(r, { expanded }, {}, {}).render(100).join(' ')
  assert.equal(JSON.parse(read.content[0].text).body, long)
  assert.doesNotMatch(JSON.stringify(read.details), /final constraint/)
  assert.doesNotMatch(render(read), /final constraint/)
  assert.match(render(read), /展开/)
  assert.match(render(read, true), /final constraint/)
  assert.match(render({ ...read, details: { uiText: 'legacy display' } }), /legacy display/)
  writeFileSync(join(home, 'sample.md'), 'example')
  const ls = await tools.plan_read.execute('x', { view: 'ls' }, undefined, undefined, ctx)
  assert.doesNotMatch(JSON.stringify(ls.details), /sample.md/)
  assert.match(render(ls, true), /sample.md/)
})

test('a missing, failed or different write cannot replace the approved launch instructions', async () => {
  const { command, run, fire } = runtime()
  const body = 'constraint '.repeat(400)
  await command('start')
  await run('plan_write', { body, status: 'ready' })
  await command('approve')
  await command('implement')
  const note = { role: 'custom', ...fire('before_agent_start').message }
  const call = { role: 'assistant', content: [{ type: 'toolCall', name: 'plan_write', id: 'id', arguments: { body } }] }
  const ok = { role: 'toolResult', toolName: 'plan_write', toolCallId: 'id', isError: false }
  const project = (...prefix) => fire('context_with_system', { messages: [...prefix, note] })?.messages.at(-1) ?? note
  assert.match(project(call, ok).content, /last full plan_write/)
  assert.match(note.content, /plan_read.*pause/)
  assert.equal(project(), note)
  assert.equal(project(ok), note)
  assert.equal(project(call, { ...ok, isError: true }), note)
  const modified = { ...note, content: note.content + ' Additional constraint' }
  assert.equal(fire('context_with_system', { messages: [call, ok, modified] }), undefined)
  call.content[0].arguments.body = body.slice(0, -1)
  assert.equal(project(call, ok), note)
})

test('revision preserves the manual edit reminder once and rejects old receipts', async () => {
  const { ctx, sm, command, run, fire } = runtime()
  await command('start')
  ctx.ui.editor = async () => 'user edit'
  await command('edit')
  const before = await run('plan_read')
  await command('revise')
  const { message } = fire('before_agent_start')
  assert.match(message.content, /user edited.*plan_read/)
  sm.appendCustomMessageEntry(message.customType, message.content, false, message.details)
  assert.equal(fire('before_agent_start'), undefined)
  await assert.rejects(run('plan_write', { body, baseDraft: before.baseDraft }), /Stale/)
  const draft = await run('plan_read')
  await run('plan_write', { status: 'ready', baseDraft: draft.baseDraft })
  assert.equal(fire('before_agent_start'), undefined)
})

test('each model request advertises only usable investigation views without altering execution', async () => {
  const { command, tools, fire, run } = runtime()
  const file = join(home, 'pi-plan-mode.json')
  const other = { name: 'read' }
  const messages = [{ role: 'system', toolsAdded: [other, tools.plan_read] }]
  const project = () => {
    fire('before_agent_start')
    const [system] = fire('context_with_system', { messages }).messages
    assert.equal(system.toolsAdded[0], other)
    assert.equal(system.toolsAdded[1].name, 'plan_read')
    return system.toolsAdded[1]
  }
  const documentOnly = () => {
    const { parameters, description } = project()
    assert.deepEqual(parameters.properties, {})
    assert.equal(Check(parameters, {}), true)
    assert.equal(Check(parameters, { view: 'ls' }), false)
    assert.doesNotMatch(description, /ls|find|grep|path|pattern/i)
  }
  await command('start')
  try {
    writeFileSync(file, JSON.stringify({ tools: { ls: false, find: false, grep: false } }))
    documentOnly()
    writeFileSync(file, JSON.stringify({ tools: { find: false, grep: false } }))
    const ls = project()
    assert.deepEqual(ls.parameters.properties.view.enum, ['ls'])
    assert.doesNotMatch(ls.description, /find|grep|pattern/i)
    assert.equal(Check(ls.parameters, { view: 'ls', path: '.' }), true)
    assert.equal(Check(ls.parameters, { view: 'ls', pattern: '*' }), false)
    writeFileSync(file, JSON.stringify({ tools: { ls: false, find: false } }))
    const grep = project()
    assert.deepEqual(grep.parameters.properties.view.enum, ['grep'])
    assert.match(grep.description, /grep.*regex/)
    assert.doesNotMatch(grep.description, /find|glob/)
    assert.equal(Check(grep.parameters, { view: 'grep', pattern: 'a' }), true)
    assert.equal(Check(tools.plan_read.parameters, { view: 'find', pattern: '*' }), true)
    await assert.rejects(run('plan_read', { view: 'find', pattern: '*' }), /denied/)
  } finally {
    rmSync(file, { force: true })
  }
  await run('plan_write', ready)
  assert.deepEqual(project().parameters.properties.view.enum, ['ls', 'grep', 'find'])
  await command('approve')
  documentOnly()
  await command('implement')
  documentOnly()
  await command('revise')
  assert.deepEqual(project().parameters.properties.view.enum, ['ls', 'grep', 'find'])
  assert.equal(fire('context_with_system', { messages: [{ role: 'system', toolsAdded: [other] }] }), undefined)
})

test('planning views tolerate blank ls patterns and show a valid call for invalid patterns', async () => {
  const { tools, ctx, command, fire } = runtime()
  await command('start')
  assert.match(fire('before_agent_start').message.content, /Implementation tools may be hidden until launch/)
  const read = args => tools.plan_read.execute('x', args, undefined, undefined, ctx)
  const plain = await read({ view: 'ls' })
  for (const pattern of ['', '   ']) assert.deepEqual(await read({ view: 'ls', pattern }), plain)
  for (const [view, pattern, example] of [
    ['ls', '*', '{"view":"ls","path":"."}'],
    ['find', ' ', '{"view":"find","pattern":"*.ts"}'],
    ['grep', undefined, '{"view":"grep","pattern":"TODO"}'],
    ['grep', false, '{"view":"grep","pattern":"TODO"}'],
  ]) {
    await assert.rejects(read({ view, pattern }), e => e.message.includes('plan_read(' + example + ')'))
  }
})

test('launch combines only the paired action and instruction, preserving user version labels and history', async () => {
  const { command, run, fire, sent } = runtime()
  await command('start')
  await run('plan_write', { body: '# Product v7', status: 'ready' })
  await command('approve')
  await command('implement')
  const note = { role: 'custom', ...fire('before_agent_start').message }
  const action = { role: 'custom', customType: 'pw:plan:action:v2', content: sent[0] }
  const messages = [action, note]
  assert.deepEqual(fire('context', { messages }).messages, [note])
  assert.equal(messages.length, 2)
  assert.match(note.content, /Implement the approved plan.*reapproval.*\n# Product v7/)
  assert.doesNotMatch(note.content, /v1/)
  assert.equal(fire('context', { messages: [action] }), undefined)
  assert.equal(fire('context', { messages: [{ ...action, role: 'user' }, note] }), undefined)
  assert.equal(fire('context', { messages: [{ ...action, content: 'Start approved plan v1.' }, note] }), undefined)
  assert.equal(fire('context', { messages: [action, { ...note, content: 'Planning ended.' }] }), undefined)
})

test('local replacements use the original snapshot and keep literal text, title and line endings', async () => {
  const { command, run, ctx } = runtime()
  await command('start')
  const draft = await run('plan_write', { body: '# First\r\nAB and C\r\n' })
  const receipt = await run('plan_write', {
    baseDraft: draft.baseDraft, status: 'ready',
    replace: [
      { old: 'B', new: '' }, { old: 'First', new: 'Second' },
      { old: 'A', new: 'C' }, { old: 'C', new: '$& $$ $1' },
    ],
  })
  assert.equal(receipt.status, 'ready')
  assert.notEqual(receipt.baseDraft, draft.baseDraft)
  assert.deepEqual(await run('plan_read'), {
    body: '# Second\r\nC and $& $$ $1\r\n', status: 'ready', baseDraft: receipt.baseDraft,
  })
  assert.equal(loadState(ctx, PLAN).title, 'Second')
})

test('local replacement conflicts and malformed batches leave the entire draft untouched', async () => {
  const { command, run, sm } = runtime()
  await command('start')
  const edit = { old: 'ABC', new: 'changed' }
  await assert.rejects(run('plan_write', { replace: [edit] }), /Write body first/)
  const body = 'ABC aaa'
  const { baseDraft } = await run('plan_write', { body, status: 'ready' })
  const stamp = sm.getLeafId()
  const patch = (replace, extra = {}) => run('plan_write', { baseDraft, replace, ...extra })
  for (const conflict of [body + ' ', 'changed aaa'])
    await assert.rejects(patch([edit], { body: conflict }), /body or replace/)
  await assert.rejects(run('plan_write', { body, replace: [edit] }), /Missing baseDraft/)
  await assert.rejects(patch([edit], { body, baseDraft: 'stale' }), /Stale draft/)
  await assert.rejects(patch([edit, { old: 'changed', new: 'x' }], { body }), /not found/)
  await assert.rejects(run('plan_write', { replace: [edit] }), /Missing baseDraft/)
  await assert.rejects(patch([edit], { baseDraft: 'stale' }), /Stale draft/)
  await assert.rejects(patch([edit, { old: 'changed', new: 'x' }]), /not found/)
  await assert.rejects(patch([{ old: 'aa', new: '' }]), /ambiguous/)
  await assert.rejects(patch([edit, { old: 'BC', new: '' }]), /Overlapping/)
  await assert.rejects(patch([{ old: ' ', new: 'x' }]), /must contain text/)
  await assert.rejects(patch([{ old: body, new: '' }]), /cannot be empty/)
  await assert.rejects(patch([{ old: 'ABC', new: 'x'.repeat(MAX_BODY) }]), /exceeds/)
  await assert.rejects(patch([{ old: 'ABC', new: '\x1b' }]), /control character/)
  for (const invalid of [[], Array(7).fill(edit), [{ old: '', new: 'x' }], [{ old: 'A' }],
    [{ old: 'A', new: 12 }], [{ ...edit, index: 0 }]]) {
    await assert.rejects(patch(invalid), /Invalid argument/)
  }
  assert.equal(sm.getLeafId(), stamp)
  assert.deepEqual(await run('plan_read'), { body, status: 'ready', baseDraft })
})

test('approval after a patch always uses the edited document, even with an older full write in context', async () => {
  for (const size of [200, 3000]) for (const echo of [false, true]) {
    const { command, run, fire, ctx } = runtime()
    await command('start')
    const body = 'old requirement\n' + 'x'.repeat(size)
    const { baseDraft } = await run('plan_write', { body })
    const patch = { baseDraft, ...(echo ? { body } : {}), replace: [{ old: 'old', new: 'new' }], status: 'ready' }
    await run('plan_write', patch)
    await command('approve')
    await command('implement')
    const note = { role: 'custom', ...fire('before_agent_start').message }
    const messages = [{ body }, patch].flatMap((args, id) => [
      { role: 'assistant', content: [{ type: 'toolCall', name: 'plan_write', id, arguments: args }] },
      { role: 'toolResult', toolName: 'plan_write', toolCallId: id, isError: false },
    ])
    for (const prefix of [messages, messages.slice(0, 2), messages.slice(2), []]) {
      const result = fire('context_with_system', { messages: [...prefix, note] })
      const launch = result?.messages.at(-1) ?? note
      assert.doesNotMatch(launch.content, /last full plan_write|old requirement/)
      if (size < 2700) assert.ok(launch.content.endsWith(body.replace('old', 'new')))
      else assert.match(launch.content, /plan_read.*pause/)
    }
    assert.equal(history(ctx)[0].body, body.replace('old', 'new'))
    assert.equal((await run('plan_read')).body, history(ctx)[0].body)
  }
})

test('revising a ready draft supplies a fresh id only alongside the verified full write', async () => {
  const { command, fire, run, sm } = runtime()
  await command('start')
  const initial = fire('before_agent_start').message
  sm.appendCustomMessageEntry(initial.customType, initial.content, false, initial.details)
  const first = await run('plan_write', ready)
  await command('revise 只改一处')
  const note = { role: 'custom', ...fire('before_agent_start').message }
  const current = loadState({ sessionManager: sm }, PLAN)
  assert.notEqual(first.baseDraft, current.draftId)
  assert.match(note.content, /plan_read/)
  const call = { role: 'assistant', content: [{ type: 'toolCall', name: 'plan_write', id: 'a', arguments: ready }] }
  const ok = { role: 'toolResult', toolName: 'plan_write', toolCallId: 'a', isError: false }
  const project = (...prefix) => fire('context_with_system', { messages: [...prefix, note] })?.messages.at(-1) ?? note
  assert.equal(project(), note)
  assert.equal(project(ok), note)
  assert.equal(project(call, { ...ok, isError: true }), note)
  assert.equal(project(call, { ...ok, toolCallId: 'b' }), note)
  const echoed = { ...ready, replace: [{ old: '旧接口', new: '旧接口' }] }
  assert.equal(project({ ...call, content: [{ ...call.content[0], arguments: echoed }] }, ok), note)
  assert.equal(project({ ...call, content: [{ ...call.content[0], arguments: { body: 'partial' } }] }, ok), note)
  const verified = project(call, ok)
  assert.ok(verified.content.includes('baseDraft ' + JSON.stringify(current.draftId)))
  assert.doesNotMatch(verified.content, /plan_read/)
  sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
  assert.equal(fire('before_agent_start'), undefined)
  await run('plan_write', { baseDraft: current.draftId, replace: [{ old: '旧接口', new: '新接口' }] })
  assert.equal(fire('before_agent_start'), undefined)
  assert.deepEqual(project(call, ok), verified)
  assert.equal(project(), note)
  const hidden = { ...note, content: '[redacted]' }
  assert.equal(fire('context_with_system', { messages: [call, ok, hidden] }), undefined)
  const noId = { ...note, details: { bodyHash: note.details.bodyHash } }
  assert.equal(fire('context_with_system', { messages: [call, ok, noId] }), undefined)
})

test('manual edits require a fresh read even when identical text appears in the transcript', async () => {
  const { command, fire, run, ctx } = runtime()
  await command('start')
  await run('plan_write', ready)
  ctx.ui.editor = async () => 'human edit'
  await command('edit')
  await command('revise')
  const note = { role: 'custom', ...fire('before_agent_start').message }
  assert.match(note.content, /user edited.*plan_read/)
  const call = { role: 'assistant', content: [{ type: 'toolCall', name: 'plan_write', id: 'a', arguments: { body: 'human edit' } }] }
  const ok = { role: 'toolResult', toolName: 'plan_write', toolCallId: 'a', isError: false }
  assert.equal(fire('context_with_system', { messages: [call, ok, note] }), undefined)
})

test('cancelling a revision retains the full original constraints without a second launch', async () => {
  const { command, fire, run, sm, sent } = runtime()
  const record = () => {
    const note = fire('before_agent_start').message
    sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
    return note
  }
  await command('start')
  const approved = body.repeat(6)
  await run('plan_write', { body: approved, status: 'ready' })
  await command('approve')
  await command('implement')
  assert.match(record().content, /Implement the approved plan/)
  await command('revise')
  record()
  await run('plan_write', { body: 'unapproved', baseDraft: (await run('plan_read')).baseDraft })
  await command('exit')
  const restored = record()
  assert.match(restored.content, /Previously started plan.*reapproval/)
  assert.doesNotMatch(restored.content, /Implement the approved plan|unapproved/)
  assert.ok(restored.content.endsWith(approved))
  assert.equal(restored.details.bodyHash, undefined)
  assert.equal(fire('before_agent_start'), undefined)
  assert.deepEqual(sent, ['Start approved plan.'])
})

test('automatic compaction before a launch defers to the single explicit start instruction', async () => {
  const queued = []
  const { ctx, command, run, sm, fire, hidden } = runtime(undefined, queued)
  await command('start')
  await run('plan_write', ready)
  await command('approve')
  await command('implement')
  ctx.isIdle = () => false
  sm.appendCompaction('summary', sm.getLeafId(), 4096)
  fire('session_compact')
  assert.deepEqual(hidden(), ['plan_write'])
  assert.deepEqual(queued, [])
  const { message } = fire('before_agent_start')
  assert.match(message.content, /Implement the approved plan/)
  assert.ok(message.content.endsWith(body))
  sm.appendCustomMessageEntry(message.customType, message.content, false, message.details)
  assert.equal(fire('before_agent_start'), undefined)
})

test('preflight compaction queues just one phase note and still refreshes permissions', async () => {
  for (const phase of ['planning', 'saved', 'running']) {
    const queued = []
    const { ctx, command, run, sm, fire, hidden } = runtime(undefined, queued)
    await command('start')
    if (phase !== 'planning') {
      await run('plan_write', ready)
      await command('approve')
    }
    if (phase === 'running') await command('implement')
    const { message } = fire('before_agent_start')
    sm.appendCustomMessageEntry(message.customType, message.content, false, message.details)
    sm.appendMessage({ role: 'user', content: 'new turn', timestamp: Date.now() })
    sm.appendCompaction('summary', sm.getLeafId(), 4096)
    ctx.isIdle = () => false
    const file = join(home, 'pi-plan-mode.json')
    try {
      writeFileSync(file, JSON.stringify({ tools: { grep: false }, skills: { design: false } }))
      fire('session_compact')
      assert.equal(queued.length, 1)
      assert.match(queued[0].content, phase === 'running' ? /Previously started/ :
        phase === 'saved' ? /Await user start/ : /Planning only/)
      assert.equal(hidden().includes('grep'), phase !== 'running')
      const systemPromptOptions = { skills: [{ name: 'design', filePath: join(home, 'SKILL.md') }] }
      assert.equal(fire('before_agent_start', { systemPromptOptions }), undefined)
      assert.equal(systemPromptOptions.skills.length, phase === 'running' ? 1 : 0)
      const note = queued.shift()
      sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
      assert.equal(fire('before_agent_start'), undefined)
    } finally {
      rmSync(file, { force: true })
    }
  }
})

test('immediate retries bridge only an unflushed compaction note and never restore redacted content', async () => {
  for (const phase of ['planning', 'saved', 'running']) {
    const queued = []
    const { ctx, command, run, sm, fire } = runtime(undefined, queued)
    await command('start')
    if (phase !== 'planning') {
      await run('plan_write', ready)
      await command('approve')
    }
    if (phase === 'running') await command('implement')
    const { message } = fire('before_agent_start')
    sm.appendCustomMessageEntry(message.customType, message.content, false, message.details)
    sm.appendMessage({ role: 'user', content: 'retry', timestamp: Date.now() })
    sm.appendCompaction('summary', sm.getLeafId(), 4096)
    ctx.isIdle = () => false
    fire('session_compact', { reason: 'overflow', willRetry: true })
    const original = sm.buildSessionProjection().messages
    const { messages } = fire('context', { messages: original })
    assert.equal(messages.length, original.length + 1)
    const hint = messages.at(-1)
    assert.equal(hint.details, undefined)
    assert.match(hint.content, phase === 'running' ? /Previously started.*reapproval[\s\S]*plan_read.*pause/ :
      phase === 'saved' ? /Await user start/ : /Planning only/)
    assert.doesNotMatch(hint.content, /Implement the approved plan|登录优化|旧接口/)
    assert.equal(queued.length, 1)
    const note = queued.shift()
    const redacted = { ...note, role: 'custom', content: '[redacted]' }
    assert.equal(fire('context', { messages: [...original, redacted] }), undefined)
    sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
    assert.equal(fire('context', { messages: original }), undefined)
  }
})
