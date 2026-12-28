import { test, after } from 'node:test'
import { Check } from 'typebox/value'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import {
  makeDetail,
  saveState,
  loadState,
  readDetail,
  readDocument,
  detailPath,
  restoreCopies,
} from '../src/common/storage.ts'
import planMode from '../src/index.ts'
import { resolveWork } from '../src/work-refs.ts'
import {
  PLAN,
  chapters,
  indexOfPlan,
  affectedSections,
  begin,
  submit,
  revise,
  history,
  toMarkdown,
} from '../src/model.ts'
const home = mkdtempSync(join(tmpdir(), 'pi-plan-test-'))
process.env.PI_CODING_AGENT_DIR = home
after(() => rmSync(home, { force: true, recursive: true }))
function makeCtx() {
  const sm = SessionManager.create(home, home),
    ctx = { sessionManager: sm }
  const pi = { appendEntry: (key, data) => sm.appendCustomEntry(key, data) }
  sm.appendMessage({ role: 'user', content: '父会话标记', timestamp: Date.now() })
  return { pi, ctx, sm }
}
const plan = {
  title: '登录',
  goal: '支持登录',
  body: '增加接口',
  constraints: ['不改变现有 API'],
  decisions: [
    { id: 'D1', text: '并发 10' },
    { id: 'D2', ref: 'D1' },
  ],
  acceptance: ['集成测试'],
  tasks: [
    { id: 'T1', title: 'Token', details: { acceptance: [{ ref: 'D1' }], suggestions: ['复用\n已有方法'] } },
    {
      id: 'T3',
      title: '登录',
      dependsOn: ['T1'],
      details: { constraints: [{ ref: 'D2' }], acceptance: ['测试事项'] },
    },
    { id: 'T4', title: '原有', details: { acceptance: ['兄弟标记'] } },
  ],
  status: 'ready',
}
test('real Pi custom records, tree and fork preserve distinct v2 files; same counts and transitive refs', () => {
  const { ctx, pi, sm } = makeCtx()
  const a = { ...submit(ctx, begin(ctx), plan), approvalId: 'OK', approved: true, status: 'running' }
  saveState(pi, ctx, PLAN, a)
  const root = sm.getLeafId()
  const amend = (text) =>
    submit(ctx, revise(loadState(ctx, PLAN)), { decisions: [{ id: 'D1', text }], status: 'ready' })
  const left = amend('并发 1000')
  saveState(pi, ctx, PLAN, left)
  const leaf1 = sm.getLeafId()
  sm.branch(root)
  const right = amend('并发 50')
  saveState(pi, ctx, PLAN, right)
  assert.equal(history(ctx).length, 1)
  const t = right.tasks[1]
  assert.equal(t.detail.revision, 2)
  assert.notEqual(t.detail.hash, left.tasks[1].detail.hash)
  assert.deepEqual(t.detail.counts, left.tasks[1].detail.counts)
  assert.deepEqual(right.tasks[2], a.tasks[2])
  assert.match(readDetail(ctx, t.detail), /并发 50/)
  assert.doesNotMatch(readDetail(ctx, t.detail), /兄弟标记/)
  assert.equal(sm.buildSessionProjection().messages.length, 1)
  assert.equal(JSON.stringify(sm.getBranch()).includes('兄弟标记'), false)
  assert.equal(readDocument(ctx, right.tasks[0].detail).suggestions[0].text, '复用\n已有方法')
  const fork = { sessionManager: SessionManager.forkFrom(sm.getSessionFile(), home, home) }
  restoreCopies(fork)
  assert.notEqual(detailPath(ctx, t.detail), detailPath(fork, t.detail))
  sm.branch(leaf1)
  assert.match(readDetail(ctx, loadState(ctx, PLAN).tasks[1].detail), /并发 1000/)
  sm.branch(root)
  assert.match(readDetail(ctx, loadState(ctx, PLAN).tasks[1].detail), /并发 10\n/)
  rmSync(detailPath(ctx, t.detail))
  assert.match(readDetail(fork, t.detail), /并发 50/)
  assert.throws(() => readDetail(ctx, t.detail), /Detail file missing/)
})
test('incremental edits with refs, stale bases and tamper check', () => {
  const { ctx } = makeCtx()
  const a = submit(ctx, begin(ctx), plan)
  const t = a.tasks[0]
  const patch = {
    id: 'T1',
    baseHash: t.detail.hash,
    detailPatch: [{ section: 'acceptance', op: 'add', text: '新增测试' }],
  }
  const b = submit(ctx, a, { tasks: [patch], status: 'ready' })
  assert.equal(b.tasks[0].detail.counts.acceptance, 2)
  assert.throws(() => submit(ctx, b, { tasks: [patch] }), /stale/i)
  assert.match(toMarkdown(ctx, b, true), /新增测试/)
  assert.doesNotMatch(toMarkdown(ctx, b, false), /新增测试/)
  assert.doesNotMatch(readDetail(ctx, b.tasks[0].detail, 'suggestions'), /新增测试/)
  assert.throws(() => submit(ctx, b, { decisions: [{ id: 'D1', remove: true }] }), /ref|decision/i)
  assert.throws(() => submit(ctx, b, { decisions: [{ id: 'D1', ref: 'D2' }] }), /ref|decision/i)
  assert.throws(() => submit(ctx, b, { tasks: [{ id: 'T1', dependsOn: ['T3'] }] }), /cycle/i)
  assert.throws(() => submit(ctx, b, { tasks: [{ id: 'T1', dependsOn: ['unknown'] }] }), /not found|missing/i)
  assert.throws(() => submit(ctx, b, { status: 'ready', open: ['待确认'] }), /open questions/i)
  writeFileSync(detailPath(ctx, t.detail), 'tampered')
  assert.throws(() => readDetail(ctx, t.detail), /Detail checksum mismatch/)
  assert.throws(() => detailPath(ctx, { hash: '../../abc' }), /Invalid detail file ID/)
})
test('legacy Q materialized text survives independent edits without a transcript', () => {
  const { ctx } = makeCtx()
  const a = submit(ctx, begin(ctx), plan)
  const ref = 'Qcall_X#1'
  a.decisions.push({ id: 'D3', ref, text: '7 天' })
  a.tasks[0].detail = makeDetail(
    ctx,
    { acceptance: [{ ref }, { ref: 'D1' }] },
    { [ref]: '旧答案', D1: '并发 10' },
  )
  const b = submit(ctx, a, { decisions: [{ id: 'D1', text: '并发 20' }] })
  assert.deepEqual(b.decisions[2], { id: 'D3', source: ref, text: '7 天' })
  assert.equal(a.decisions[2].ref, ref)
  assert.match(readDetail(ctx, b.tasks[0].detail), /旧答案[\s\S]*并发 20/)
  assert.throws(() => submit(ctx, b, { decisions: [{ id: 'D4', ref }] }), /ref|decision/i)
  assert.throws(
    () => submit(ctx, b, { tasks: [{ id: 'T5', title: 'test', details: { acceptance: [{ ref }] } }] }),
    /ref|decision/i,
  )
})

test('stable chapters, old body, source-only edits, ordering, removal and stale batches', () => {
  const { ctx } = makeCtx()
  const a = submit(ctx, begin(ctx), plan)
  assert.equal(chapters(a)[0].body, plan.body)
  const b = submit(ctx, a, {
    sections: [
      { id: 'S2', title: '限制', body: '正文标记', refs: ['D2'] },
      { id: 'S1', title: '接口' },
    ],
  })
  const c = submit(ctx, b, {
    decisions: [{ id: 'D1', source: '聊天' }],
    sections: [{ id: 'S2', title: '新限制' }],
  })
  assert.deepEqual(affectedSections(b, c), [])
  assert.deepEqual(c.tasks, a.tasks)
  assert.deepEqual(
    indexOfPlan(c).sections.map((x) => x.id),
    ['S2', 'S1'],
  )
  assert.doesNotMatch(JSON.stringify(indexOfPlan(c)), /正文标记|并发 10/)
  assert.match(toMarkdown(ctx, c, true), /新限制[\s\S]*正文标记[\s\S]*并发 10[\s\S]*增加接口/)
  assert.throws(
    () =>
      submit(ctx, c, {
        baseDraft: b.draftId,
        sections: [{ id: 'S1', remove: true }],
        decisions: [{ id: 'D1', text: '错误' }],
      }),
    /stale/i,
  )
  assert.throws(() => submit(ctx, c, { sections: [{ id: 'S1', refs: ['D9'] }] }), /not found|missing/i)
  assert.throws(() => submit(ctx, c, { sections: [{ id: 'S1' }, { id: 'S1' }] }), /unique/i)
  assert.equal(submit(ctx, c, { sections: [{ id: 'S1', remove: true }] }).sections.length, 1)
  assert.equal(c.sections.length, 2)
})

function runtime(sm = makeCtx().sm) {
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
  const names = ['plan_read', 'plan_submit', 'read', 'grep', 'find', 'ls', 'ask_user_question', 'write']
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
    sendMessage: (note) => sm.appendCustomMessageEntry(note.customType, note.content, false, note.details),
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

test('manual stages gate declarations and calls, publish approved work only and restore branches', async () => {
  const { ctx, sm, command, hidden, run, fire, changes, sent, names } = runtime()
  const read = (args) => run('plan_read', args)
  const write = (args) => run('plan_submit', args)
  const blocked = (toolName) => !!fire('tool_call', { toolName, input: {} })?.block
  assert.deepEqual(hidden(), ['plan_read', 'plan_submit'])
  assert.ok(blocked('plan_read') && blocked('plan_submit'))
  await assert.rejects(read())
  await assert.rejects(write(plan))
  await command('')
  assert.deepEqual(hidden(), ['ask_user_question', 'write'])
  assert.ok(!blocked('plan_read') && !blocked('plan_submit') && blocked('ask_user_question'))
  const { message } = fire('before_agent_start')
  sm.appendCustomMessageEntry(message.customType, message.content, false, message.details)
  names.push('optional')
  const { body, ...rest } = plan
  await write({ ...rest, sections: [{ id: 'S2', title: '限制', refs: ['D2'], body: '单节正文' }] })
  assert.equal(fire('before_agent_start'), undefined)
  const draft = await read()
  assert.ok(draft.tasks.every((t) => !t.ref))
  assert.equal(changes.length, 0)
  assert.equal((await read({ view: 'decision', id: 'D1' })).text, '并发 10')
  const edit = await write({
    baseDraft: draft.baseDraft,
    status: 'ready',
    decisions: [{ id: 'D1', text: '并发 50' }],
  })
  assert.match(edit.affectedSections[0].reason, /D2/)
  assert.doesNotMatch(JSON.stringify(edit), /单节正文/)
  assert.equal((await read({ view: 'section', id: 'S2' })).decisions[0].text, '并发 50')
  await assert.rejects(write({ status: 'draft', baseDraft: draft.baseDraft, title: '错误' }))
  assert.equal((await read()).baseDraft, edit.baseDraft)
  const ready = sm.getLeafId()
  await command('approve')
  assert.ok(hidden().includes('plan_submit') && !hidden().includes('plan_read'))
  assert.ok(blocked('plan_submit') && !blocked('plan_read'))
  await assert.rejects(write(plan))
  const index = await read()
  const ref = index.tasks[0].ref
  assert.match(ref, /^work:[a-f0-9]{32}$/)
  assert.equal(changes.length, 1)
  assert.equal(changes[0].refs.length, 3)
  const item = resolveWork(ctx, ref)
  assert.equal(item.globalGoal, plan.goal)
  assert.ok(item.constraints.includes(plan.constraints[0]) && !item.offline)
  await command('implement')
  assert.deepEqual(hidden(), ['plan_submit'])
  assert.equal(sent.length, 1)
  assert.equal(changes.length, 1)
  assert.match(fire('before_agent_start').message.content, new RegExp(ref))
  await command('revise')
  await write({
    status: 'ready',
    tasks: [{ id: 'T4', remove: true }],
    decisions: [{ id: 'D1', text: '并发 80' }],
  })
  assert.equal(resolveWork(ctx, ref).version, item.version)
  assert.ok((await read()).tasks.every((t) => !t.ref))
  await command('approve')
  assert.equal((await read()).status, 'saved')
  assert.ok(blocked('write') && hidden().includes('write'))
  assert.equal(sent.length, 1)
  assert.notEqual(resolveWork(ctx, ref).version, item.version)
  assert.throws(() => resolveWork(ctx, index.tasks[2].ref))
  await command('exit')
  assert.deepEqual(hidden(), ['plan_read', 'plan_submit'])
  await assert.rejects(read({ view: 'history' }))
  await assert.rejects(write(plan))
  assert.equal(resolveWork(ctx, ref).revision, 2)
  sm.branch(ready)
  fire('session_tree')
  assert.ok(!blocked('plan_submit') && !hidden().includes('plan_submit'))
  assert.equal(fire('before_agent_start'), undefined)
  assert.throws(() => resolveWork(ctx, ref))
  sm.appendCompaction('摘要', ready, 100)
  fire('session_compact')
  assert.equal(sm.buildSessionProjection().messages.at(-1).content, message.content)
  assert.equal(fire('before_agent_start'), undefined)
})

test('fresh publishes copied details in a separate session without a receiver', async () => {
  const original = runtime()
  await original.command('start')
  await original.run('plan_submit', plan)
  await original.command('approve')
  const ref = (await original.run('plan_read')).tasks[0].ref
  let next
  original.ctx.newSession = async ({ setup, withSession }) => {
    const sm = SessionManager.create(home, home)
    await setup(sm)
    next = runtime(sm)
    await withSession({ sendUserMessage: (msg) => next.command(msg.slice(6)) })
    return { cancelled: false }
  }
  await original.command('fresh')
  assert.equal(next.changes.length, 1)
  assert.equal((await next.run('plan_read')).status, 'running')
  assert.notEqual(resolveWork(next.ctx, ref).path, resolveWork(original.ctx, ref).path)
  assert.equal(resolveWork(next.ctx, ref).version, resolveWork(original.ctx, ref).version)
})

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

test('English declarations and phase facts, Chinese result and permission displays', async () => {
  const { tools, ctx, command, fire, emit } = runtime()
  const info = {}
  emit('pi:tool-info:zh', { reply: (map) => Object.assign(info, map) })
  for (const tool of Object.values(tools)) {
    assert.match(info[tool.name], /[一-龥]/)
    assert.doesNotMatch(tool.description + JSON.stringify(tool.parameters), /[一-龥]/)
    assert.equal(tool.promptSnippet, undefined)
    assert.equal(tool.promptGuidelines, undefined)
  }
  assert.match(tools.plan_submit.description, /Save key decisions promptly/)
  assert.match(tools.plan_submit.description, /Keep draft.*further discussion/)
  assert.match(tools.plan_submit.description, /proactively submit ready/)
  const display = (res, isError = false) =>
    tools.plan_read.renderResult(res, {}, {}, { isError }).render(100).join(' ')
  assert.match(display({ content: [{ type: 'text', text: 'Role denied' }] }, true), /角色/)
  const warnings = []
  ctx.ui.notify = (message) => warnings.push(message)
  await command('start')
  assert.match(fire('tool_call', { toolName: 'write' }).reason, /denied/)
  assert.match(warnings.at(-1), /未允许/)
  const planning = fire('before_agent_start').message.content
  assert.doesNotMatch(planning, /[一-龥]|plan_read|plan_submit/)
  assert.match(planning, /Confirm key trade-offs and acceptance criteria/)
  assert.match(planning, /Delegate only read-only research/)
  assert.match(planning, /Do not implement until the user approves and starts/)
  const saved = await tools.plan_submit.execute('x', plan, undefined, undefined, ctx)
  assert.match(saved.content[0].text, /review/)
  assert.match(display(saved), /已送审/)
  const task = await tools.plan_read.execute('x', { view: 'task', taskId: 'T1' }, undefined, undefined, ctx)
  assert.match(JSON.parse(task.content[0].text).detailText, /^# Task details[\s\S]*## Acceptance[\s\S]*并发 10/)
  const section = await tools.plan_read.execute('x', { view: 'task', taskId: 'T1', section: 'suggestions' }, undefined, undefined, ctx)
  assert.match(JSON.parse(section.content[0].text).detailText, /## Suggestions[\s\S]*复用\n  已有方法/)
  assert.doesNotMatch(section.content[0].text, /## Acceptance/)
  assert.match(display(section), /实现建议/)
  assert.match(display({ content: [{ type: 'text', text: 'Invalid or duplicate item ID' }] }, true), /条目编号无效或重复/)
  assert.match(display({ content: [{ type: 'text', text: 'Detail checksum mismatch. Restore abc.md' }] }, true), /校验失败.*abc.md/)
  assert.doesNotMatch(task.content[0].text, /任务详情|验收细节/)
  assert.match(display(task), /验收细节/)
  await command('approve')
  assert.match(fire('before_agent_start').message.content, /Await user start/)
  await command('implement')
  const running = fire('before_agent_start').message.content
  assert.match(running, /Approved plan started.*reapproval/)
  const handoff = JSON.parse(running.split('\n')[1])
  assert.equal(handoff.body, undefined)
  assert.match(handoff.next, /Body and decisions omitted.*plan_read.*plan.*when relevant/)
  assert.doesNotMatch(handoff.next, /pause|before implementing/)
  assert.doesNotMatch(running, /并发|增加接口|兄弟标记/)
  assert.equal(JSON.parse(running.split('\n')[1]).goal, plan.goal)
})

for (const mode of ['tui', 'rpc']) {
  test(mode + ' keeps revision approval separate from launch and isolates matching decision/task IDs', async () => {
    const { ctx, command, run, fire, hidden, sent, sm } = runtime()
    ctx.mode = mode
    ctx.ui.setWidget = () => {}
    await command('start')
    await run('plan_submit', {
      ...plan,
      decisions: [{ id: 'D1', text: '决策正文', source: '用户原话' }],
      tasks: [{ id: 'D1', title: '同号任务', details: { acceptance: ['仅任务可见'] } }],
    })
    await command('approve')
    await command('implement')
    const first = fire('before_agent_start').message
    sm.appendCustomMessageEntry(first.customType, first.content, false, first.details)
    await command('revise')
    await run('plan_submit', { status: 'ready', goal: '修订目标' })
    const transitions = []
    const screens = { decision: '', task: '' }
    if (mode === 'tui') {
      ctx.ui.custom = (factory) => {
        const theme = { fg: (_, s) => s, bg: (_, s) => s, bold: (s) => s }
        const tui = { terminal: { columns: 110, rows: 48 }, requestRender() {} }
        const view = factory(tui, theme, {}, (action) => transitions.push(action))
        const press = (key, times = 1) => {
          for (let i = 0; i < times; i++) view.handleInput(key)
        }
        press('\x1b[B', 3)
        press('\r')
        screens.decision = view.render(110).join(' ')
        press('\x1b')
        press('\x1b[B', 2)
        press('\r')
        screens.task = view.render(110).join(' ')
        press('\x1b')
        press('\x1b[F')
        press('\x1b[A', 5)
        press('\r')
        return transitions[0]
      }
    } else {
      // Load the task first to exercise the populated cache in the opposite order.
      const steps = ['打开任务详情…', '1. 同号任务', '返回', '打开决策详情…', '1. [D1]', '返回', '选择审阅操作…', '批准并仅保存']
      ctx.ui.select = async (title, options) => {
        if (title.startsWith('【任务详情】（')) {
          screens.task += title
          return options.includes('下一页') ? '下一页' : '返回'
        }
        if (title.startsWith('【决策详情】（')) {
          screens.decision += title
          return '返回'
        }
        const step = steps.shift()
        if (step === '批准并仅保存') transitions.push('save')
        return options.find((option) => option.startsWith(step))
      }
    }
    await command('review')
    assert.deepEqual(transitions, ['save'])
    assert.match(screens.decision, /决策正文[\s\S]*来源 用户原话/)
    assert.doesNotMatch(screens.decision, /仅任务可见|任务详情|无详细条目/)
    assert.match(screens.task, /仅任务可见/)
    assert.doesNotMatch(screens.task, /决策正文|用户原话/)
    const saved = loadState(ctx, PLAN)
    assert.equal(saved.revision, 2)
    assert.equal(saved.approved, true)
    assert.equal(saved.status, 'saved')
    assert.equal(sent.length, 1)
    assert.ok(hidden().includes('write'))
    assert.ok(fire('tool_call', { toolName: 'write' }).block)
    const note = fire('before_agent_start').message
    assert.match(note.content, /Await user start/)
    assert.doesNotMatch(note.content, /Approved plan started/)
    sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
    await command('implement')
    assert.equal(loadState(ctx, PLAN).status, 'running')
    assert.equal(sent.length, 2)
    assert.equal(sent[1], 'Start approved plan v2.')
    assert.ok(!hidden().includes('write'))
    assert.equal(fire('tool_call', { toolName: 'write' }), undefined)
    assert.match(fire('before_agent_start').message.content, /修订目标/)
  })
}

test('decision whitespace survives storage, transitive references and whitespace-only edits', async () => {
  const { command, run, ctx, sm } = runtime()
  await command('start')
  const text = '保留  原文\n\n```ts\n  const s = "a   b"  \n\treturn s\n```'
  const { body, ...fields } = plan
  await run('plan_submit', {
    ...fields,
    sections: [{ id: 'S1', refs: ['D2'] }],
    decisions: [{ id: 'D1', text: text.replaceAll('\n', '\r\n') }, { id: 'D2', ref: 'D1' }],
  })
  const first = loadState(ctx, PLAN)
  const reload = runtime(sm)
  const read = (args) => reload.run('plan_read', args)
  assert.equal(first.decisions[0].text, text)
  assert.equal((await read({ view: 'decision', id: 'D1' })).text, text)
  assert.equal((await read({ view: 'section', id: 'S1' })).decisions[0].text, text)
  const full = await read({ view: 'plan' })
  assert.ok(full.body.includes(text))
  assert.equal(full.decisions[1].text, text)
  assert.equal(readDocument(ctx, first.tasks[1].detail).constraints[0].text, text)
  assert.ok(toMarkdown(ctx, first, true).includes(text))
  const updated = text.replace('a   b', 'a  b')
  const result = await reload.run('plan_submit', {
    status: 'draft', decisions: [{ id: 'D1', text: updated }],
  })
  assert.deepEqual(result.affectedSections.map((section) => section.id), ['S1'])
  const next = loadState(ctx, PLAN)
  assert.notEqual(next.tasks[1].detail.hash, first.tasks[1].detail.hash)
  assert.equal(readDocument(ctx, next.tasks[1].detail).constraints[0].text, updated)
  assert.equal(readDocument(ctx, first.tasks[1].detail).constraints[0].text, text)
  await assert.rejects(reload.run('plan_submit', { status: 'draft', decisions: [{ id: 'D1', text: ' \n\t' }] }), /empty/)
  await assert.rejects(reload.run('plan_submit', { status: 'draft', decisions: [{ id: 'D1', text: 'x'.repeat(4001) }] }), /4000/)
})

test('legacy placeholder is hidden until explicitly named without rewriting the stored title', async () => {
  const { pi, ctx, sm } = makeCtx()
  const { title, ...fields } = plan
  const legacy = { ...submit(ctx, begin(ctx), { ...fields, status: 'draft' }), title: '新计划' }
  saveState(pi, ctx, PLAN, legacy)
  const { run, tools } = runtime(sm)
  for (const view of ['index', 'plan']) {
    const result = await tools.plan_read.execute('read', { view }, undefined, undefined, ctx)
    assert.equal(JSON.parse(result.content[0].text).title, '')
    assert.doesNotMatch(result.content[0].text, /新计划/)
    assert.match(result.details.uiText, /新计划/)
  }
  assert.equal(loadState(ctx, PLAN).title, '新计划')
  await run('plan_submit', { status: 'draft', goal: '更新目标' })
  assert.equal((await run('plan_read')).title, '')
  await assert.rejects(run('plan_submit', { status: 'ready' }), /requires title/)
  await run('plan_submit', { status: 'draft', title: '新计划' })
  const reopened = runtime(sm)
  await reopened.run('plan_submit', { status: 'ready' })
  for (const view of ['index', 'plan']) {
    const data = await reopened.run('plan_read', { view })
    assert.equal(data.title, '新计划')
    assert.equal(data.explicitTitle, undefined)
  }
  await reopened.command('approve')
  await reopened.command('revise')
  assert.equal((await reopened.run('plan_read')).title, '新计划')
  const approved = { ...legacy, status: 'saved', approved: true, approvalId: 'old' }
  assert.equal(indexOfPlan(approved).title, '新计划')
  assert.equal(indexOfPlan(revise(approved)).title, '新计划')
})

const shortPlan = { status: 'ready', title: '说明', goal: '明确入口', body: '在首页标注入口。' }

test('flat edits replace only supplied lists, retain live refs and return usable task context', async () => {
  const { command, run, tools, ctx } = runtime()
  await command('start')
  const taskKeys = tools.plan_submit.parameters.properties.tasks.items.properties
  assert.ok(taskKeys.constraints && taskKeys.suggestions && taskKeys.acceptance)
  assert.ok(!taskKeys.details && !taskKeys.baseHash && !tools.plan_read.parameters.properties.taskId)
  const saved = await run('plan_submit', {
    ...shortPlan, decisions: [{ id: 'D1', text: '旧约束' }],
    tasks: [
      { id: 'A', title: '父项' },
      { id: 'B', title: '目标', goal: '核验', dependsOn: ['A'],
        constraints: [{ id: 'C9', ref: 'D1' }], suggestions: ['保留建议'], acceptance: ['旧验收'] },
    ],
  })
  const target = { view: 'task', id: 'B' }
  const task = await run('plan_read', target)
  assert.equal(task.baseDraft, saved.baseDraft)
  assert.equal(task.title, '目标')
  assert.equal(task.goal, '核验')
  assert.deepEqual(task.dependsOn, ['A'])
  assert.deepEqual(await run('plan_read', { view: 'task', taskId: 'B' }), task)
  const updated = await run('plan_submit', {
    status: 'ready', baseDraft: task.baseDraft,
    decisions: [{ id: 'D1', text: '新约束' }], tasks: [{ id: 'B', acceptance: ['新验收'] }],
  })
  assert.match(updated.changes.join(' '), /D1: 新约束.*B acceptance.*新验收/)
  const next = await run('plan_read', target)
  assert.equal(next.baseDraft, updated.baseDraft)
  assert.match(next.detailText, /C9.*D1.*新约束[\s\S]*保留建议[\s\S]*新验收/)
  assert.doesNotMatch(next.detailText, /旧验收/)
  const patch = { id: 'B', detailPatch: [{ op: 'add', section: 'acceptance', text: '追加验收' }] }
  const patched = await run('plan_submit', { status: 'ready', baseDraft: next.baseDraft, tasks: [patch] })
  assert.match(patched.changes.join(' '), /B acceptance.*A2 追加验收/)
  assert.doesNotMatch(patched.changes.join(' '), /新验收|保留建议/)
  const baseHash = loadState(ctx, PLAN).tasks[1].detail.hash
  await run('plan_submit', { status: 'ready', tasks: [{ id: 'B', baseHash, details: { acceptance: ['完整替换'] } }] })
  assert.doesNotMatch((await run('plan_read', target)).detailText, /追加验收|保留建议/)
  const changed = await run('plan_submit', { status: 'ready', tasks: [{ id: 'B', goal: '核对移动端', dependsOn: [] }] })
  assert.deepEqual(changed.changes, ['B goal: 核对移动端', 'B dependsOn: (none)'])
})

test('unknown fields and incompatible edits are rejected before changing the plan', async () => {
  const { command, run, sm } = runtime()
  await command('start')
  const { baseDraft } = await run('plan_submit', plan)
  const leaf = sm.getLeafId()
  const task = fields => ({ tasks: [{ id: 'T1', ...fields }] })
  for (const bad of [
    { goals: ['错'] }, { sections: [{ id: 'S1', text: '错' }] },
    { decisions: [{ id: 'D1', remove: true, text: '错' }] },
    task({ detail: {} }), task({ remove: true, title: '丢失' }),
    task({ constraints: [{ text: 'x', typo: 'y' }] }),
    task({ details: { checks: [] } }), task({ details: {}, acceptance: [] }),
    task({ suggestions: [], detailPatch: [{ op: 'add', section: 'acceptance', text: 'x' }] }),
    task({ detailPatch: [{ op: 'remove', section: 'acceptance', id: 'A1', text: '错' }] }),
    task({ detailPatch: [{ op: 'add', section: 'acceptance', to: 'constraints', text: '错' }] }),
  ]) await assert.rejects(run('plan_submit', { status: 'ready', baseDraft, ...bad }), /Unexpected field|Cannot mix|either/)
  for (const bad of [
    { view: 'task', id: 'T1', taskId: 'T3' }, { view: 'plan', id: 'T1' },
    { view: 'task', id: 'T1', category: 'acceptance' }, { view: 'ls', pattern: 'ignored' },
  ]) await assert.rejects(run('plan_read', bad), /Unexpected field|Conflicting/)
  assert.equal(sm.getLeafId(), leaf)
  assert.equal((await run('plan_read')).baseDraft, baseDraft)
})

test('raw arguments reject coercion before Pi validation and on direct execution', async () => {
  const { command, tools, run, sm } = runtime()
  await command('start')
  const { baseDraft } = await run('plan_submit', plan)
  const leaf = sm.getLeafId()
  for (const change of [
    { remove: 'true' }, { remove: 1 }, { remove: null }, { acceptance: [1, false, null] },
    { details: { constraints: [false] } }, { suggestions: [{ text: 7 }] }, { baseHash: 45 },
    { dependsOn: 'T1' }, { detailPatch: [{ op: 'add', section: 'acceptance', text: null }] },
  ]) {
    const input = { status: 'ready', baseDraft, tasks: [{ id: 'T4', ...change }] }
    assert.throws(() => tools.plan_submit.prepareArguments(input), /Invalid argument/)
    await assert.rejects(run('plan_submit', input), /Invalid argument/)
  }
  const badRead = { view: 'task', taskId: 3 }
  assert.throws(() => tools.plan_read.prepareArguments(badRead), /Invalid argument/)
  await assert.rejects(run('plan_read', badRead), /Invalid argument/)
  assert.equal(sm.getLeafId(), leaf)
  assert.deepEqual(tools.plan_submit.prepareArguments(plan), plan)
  assert.equal((await run('plan_read')).baseDraft, baseDraft)
})

test('submission confirmations bound changes and affected chapters without clipping stored decisions', async () => {
  const { command, run } = runtime()
  await command('start')
  const ids = Array.from({ length: 10 }, (_, i) => i + 1)
  const first = await run('plan_submit', {
    status: 'ready', title: '收据测试', goal: '只确认本次编辑',
    decisions: ids.map(i => ({ id: 'D' + i, text: '原文' })),
    sections: ids.map(i => ({ id: 'S' + i, refs: ['D' + i] })),
  })
  const text = '新'.repeat(4000)
  const receipt = await run('plan_submit', {
    status: 'ready', baseDraft: first.baseDraft, decisions: ids.map(i => ({ id: 'D' + i, text })),
  })
  assert.equal(receipt.changes.length, 8)
  assert.equal(receipt.omitted, 2)
  assert.ok(receipt.changes.every(line => line.length <= 144))
  assert.equal(receipt.affectedSections.length, 8)
  assert.equal(receipt.omittedSections, 2)
  assert.equal((await run('plan_read', { view: 'decision', id: 'D10' })).text, text)
  const unchanged = await run('plan_submit', { status: 'ready', baseDraft: receipt.baseDraft, decisions: [{ id: 'D1', text }] })
  assert.deepEqual(unchanged.changes, [])
})

test('Markdown alone can reach approval and launch without placeholder tasks or acceptance', async () => {
  const { command, run, fire, changes, ctx, tools } = runtime()
  const { name, description, parameters } = tools.plan_submit
  assert.ok(JSON.stringify({ name, description, parameters }).length <= 3035)
  assert.ok(Check(parameters, shortPlan) && Check(parameters, plan))
  assert.ok(!Check(parameters, { ...shortPlan, status: 'execute' }))
  await command('start')
  for (const field of ['title', 'goal', 'body']) {
    const input = { ...shortPlan }
    delete input[field]
    await assert.rejects(run('plan_submit', input), /requires title, goal and body/)
  }
  await assert.rejects(run('plan_submit', { ...shortPlan, open: ['待定'] }), /open questions/)
  await run('plan_submit', shortPlan)
  await command('approve')
  assert.ok(fire('tool_call', { toolName: 'write' }).block)
  await command('implement')
  assert.equal(changes.length, 0)
  const index = JSON.parse(fire('before_agent_start').message.content.split('\n')[1])
  assert.equal(index.body, shortPlan.body)
  assert.deepEqual(index.tasks, [])
  assert.doesNotMatch(toMarkdown(ctx, loadState(ctx, PLAN), true), /任务与依赖|验收条件/)
})

test('optional detail keeps checksum, dependency and draft guards without requiring acceptance', async () => {
  const { command, run, ctx } = runtime()
  await command('start')
  const tasks = [
    { id: 'A', title: 'A' },
    { id: 'B', title: 'B', dependsOn: ['A'], details: { constraints: ['保留'] } },
  ]
  await run('plan_submit', { ...shortPlan, tasks })
  const index = await run('plan_read')
  assert.equal(index.draftId, undefined)
  assert.deepEqual(index.tasks[1].detail, { counts: { constraints: 1, suggestions: 0, acceptance: 0 }, refs: [] })
  assert.equal((await run('plan_read', { view: 'task', taskId: 'A' })).title, 'A')
  const change = { status: 'ready', tasks: [{ id: 'B', detailPatch: [{ section: 'constraints', op: 'add', text: '补充' }] }] }
  await assert.rejects(run('plan_submit', change), /baseDraft/)
  await run('plan_submit', { ...change, baseDraft: index.baseDraft })
  await assert.rejects(run('plan_submit', { ...change, baseDraft: index.baseDraft }), /Stale draft/)
  await assert.rejects(run('plan_submit', { status: 'ready', tasks: [{ id: 'A', remove: true }] }), /dependency not found/)
  await assert.rejects(run('plan_submit', { status: 'ready', tasks: [{ id: 'B', remove: true, baseHash: 'old' }] }), /Stale details/)
  await command('approve')
  writeFileSync(detailPath(ctx, loadState(ctx, PLAN).tasks[1].detail), 'tampered')
  await assert.rejects(command('implement'), /校验失败/)
  assert.equal(loadState(ctx, PLAN).status, 'saved')
})

test('compact detail declarations still reject invalid IDs and decision references before saving', async () => {
  const { command, run } = runtime()
  await command('start')
  const { baseDraft } = await run('plan_read')
  for (const item of [{ id: 'C'.repeat(161), text: 'too long' }, { ref: 'D'.repeat(161) }]) {
    const tasks = [{ id: 'A', title: 'Edit', details: { constraints: [item] } }]
    await assert.rejects(run('plan_submit', { ...shortPlan, tasks }), /item ID|Reference unavailable/)
    assert.equal((await run('plan_read')).baseDraft, baseDraft)
  }
})

test('an empty task detail snapshot keeps the shared body and decisions in the launch note', async () => {
  const { command, run, fire } = runtime()
  const decisions = [{ id: 'D1', text: '仅修改文档' }]
  const tasks = [
    { id: 'A', title: 'Add link', details: { constraints: ['Keep existing links'] } },
    { id: 'B', title: 'Check link', details: { acceptance: [] }, dependsOn: ['A'] },
  ]
  await command('start')
  await run('plan_submit', { ...shortPlan, tasks, decisions })
  await command('approve')
  await command('implement')
  const index = JSON.parse(fire('before_agent_start').message.content.split('\n')[1])
  assert.equal(index.body, shortPlan.body)
  assert.deepEqual(index.decisions, decisions)
  assert.deepEqual(index.tasks[1].dependsOn, ['A'])
})

test('an oversized standalone body directs the model to retrieve it or pause if the reader is unavailable', async () => {
  const { command, run, names, fire } = runtime()
  const body = 'Do not truncate this requirement. '.repeat(120).trim()
  await command('start')
  await run('plan_submit', { ...shortPlan, body })
  await command('approve')
  assert.equal((await run('plan_read', { view: 'plan' })).body, body)
  names.splice(names.indexOf('plan_read'), 1)
  await command('implement')
  const note = fire('before_agent_start').message.content
  assert.ok(note.length < 3000)
  const overview = JSON.parse(note.split('\n')[1])
  assert.equal(overview.taskCount, 0)
  assert.equal(overview.body, undefined)
  assert.match(overview.next, /plan_read.*unavailable.*pause/)
  assert.doesNotMatch(overview.next, /taskId/)
})

test('large launch notes are bounded, complete or explicit about retrieval, and deduplicated after compaction', async () => {
  const tasks = Array.from({ length: 100 }, (_, i) => ({ id: 'T' + i, title: 'task ' + i }))
  for (const constraints of [['保留'], ['x'.repeat(1500), 'y'.repeat(1500)]]) {
    const { command, run, sm, fire } = runtime()
    await command('start')
    await run('plan_submit', { ...shortPlan, tasks, constraints, acceptance: ['验收'] })
    await command('approve')
    await command('implement')
    const note = fire('before_agent_start').message
    assert.ok(note.content.length < 3000)
    const summary = JSON.parse(note.content.split('\n')[1])
    assert.equal(summary.taskCount, 100)
    assert.equal(summary.independentTaskCount, 100)
    assert.match(summary.next, /plan_read/)
    assert.equal(summary.tasks, undefined)
    if (constraints.length === 1) {
      assert.deepEqual(summary.constraints, constraints)
      assert.deepEqual(summary.acceptance, ['验收'])
      assert.equal(summary.body, shortPlan.body)
      assert.equal(summary.sampleIndependentTasks.length, 3)
    } else assert.equal(summary.constraints, undefined)
    const index = await run('plan_read')
    assert.deepEqual(index.constraints, constraints)
    assert.ok(index.tasks.every((t) => t.ref))
    sm.appendCustomMessageEntry(note.customType, note.content, false, note.details)
    assert.equal(fire('before_agent_start'), undefined)
    sm.appendMessage({ role: 'user', content: '继续', timestamp: Date.now() })
    sm.appendCompaction('摘要', sm.getLeafId(), 100)
    fire('session_compact')
    assert.equal(sm.buildSessionProjection().messages.at(-1).content, note.content)
    assert.equal(fire('before_agent_start'), undefined)
  }
})
