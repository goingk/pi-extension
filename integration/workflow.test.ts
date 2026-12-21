import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import planMode from '../pi-plan-mode/src/index.ts'
import questionnaire from '../pi-questionnaire/src/index.ts'
import { registerDelegation } from '../pi-todo-list/src/delegate.ts'
import { detailPath, makeDetail, readDetail, storeDir } from '../pi-plan-mode/src/common/storage.ts'
import { home, harness, sample } from './harness.ts'

test('native SDK callbacks enforce read-only planning, optional questionnaire, compaction and append-only notes', async () => {
  const a = await harness([planMode, questionnaire])
  const { sm, command, fire, tool } = a
  sm.appendMessage({ role: 'user', content: '前缀标记', timestamp: Date.now() })
  const before = structuredClone(sm.buildSessionProjection().messages)
  await command('plan', 'start')
  const note = (await fire('before_agent_start'))[0].message
  assert.match(note.content, /ask_user_question/)
  a.append(note)
  assert.deepEqual(await fire('before_agent_start'), [])
  assert.deepEqual(sm.buildSessionProjection().messages.slice(0, before.length), before)
  for (const name of [
    'bash',
    'write',
    'edit',
    'Agent',
    'todo_update',
    'todo_delegate',
    'shell',
    'evaluate',
    'grep',
  ]) {
    assert.ok((await fire('tool_call', { toolName: name }))[0].block)
  }
  assert.equal((await fire('tool_call', { toolName: 'read' })).length, 0)
  assert.ok((await fire('tool_call', { toolName: 'read', parentToolCallId: 'nested' }))[0].block)
  assert.equal((await fire('tool_call', { toolName: 'ask_user_question' })).length, 0)
  await command('plan', 'settings')
  assert.ok((await fire('tool_call', { toolName: 'ask_user_question' }))[0].block)
  assert.match((await fire('before_agent_start'))[0].message.content, /普通文字/)
  await tool('plan_submit', sample)
  const index = await tool('plan_read')
  assert.doesNotMatch(JSON.stringify(index), /独有标记/)
  const body = await tool('plan_read', { view: 'task', taskId: 'T1', section: 'constraints' })
  assert.match(JSON.stringify(body), /独有标记1/)
  assert.doesNotMatch(JSON.stringify(body), /独有标记2|并发10/)
  sm.appendMessage({ role: 'user', content: '继续', timestamp: Date.now() })
  sm.appendCompaction('测试压缩', sm.getLeafId(), 4096)
  await fire('session_compact')
  const tail = sm.buildSessionProjection().messages.at(-1)
  assert.match(tail.content, /等待审批/)
  assert.doesNotMatch(JSON.stringify(tail), /独有标记/)
  await command('plan', 'approve')
  assert.equal(a.plan().status, 'saved')
  assert.equal(a.messages.length, 0)
  await assert.rejects(tool('plan_submit', sample), /规划或修订/)
  await command('plan', 'implement')
  assert.equal(a.plan().status, 'saved')
  a.ctx.ui.confirm = async () => true
  await command('plan', 'implement')
  assert.equal(a.plan().direct, true)
  assert.equal(a.plan().status, 'running')
  assert.equal(a.messages.length, 1)
  assert.equal((await fire('tool_call', { toolName: 'write' })).length, 0)
  assert.deepEqual(a.errors(), [])
})

test('failed handoff retains approval, retries once, display/export are local, no silent confirmation', async () => {
  const a = await harness([planMode])
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  const req = { ctx: a.ctx }
  a.events.emit('pw:plan:implement', req)
  assert.equal(req.handled, true)
  assert.equal(a.plan().approved, false)
  await a.command('plan', 'implement')
  await a.command('plan', 'fresh')
  assert.equal(a.plan().approved, false)
  assert.equal(a.messages.length, 0)
  const output = join(home, 'export.md')
  await a.command('plan', 'export ' + output)
  assert.match(readFileSync(output, 'utf8'), /独有标记1/)
  await a.command('plan', 'export ' + output)
  assert.match(a.errors().at(-1).text, /已存在/)
  await a.command('plan', 'approve')
  let n = 0
  a.events.on('pw:todo:probe', ({ accept }) =>
    accept({
      version: 1,
      importPlan: (ctx, plan) => {
        n++
        assert.equal(plan.tasks.length, 3)
        assert.doesNotMatch(JSON.stringify(plan), /独有标记/)
        if (n === 1) throw Error('模拟导入失败')
        return { listId: 'a' }
      },
    }),
  )
  await a.command('plan', 'implement')
  assert.equal(a.plan().status, 'saved')
  assert.equal(a.messages.length, 0)
  const approval = a.plan().approvalId
  await a.command('plan', 'implement')
  await a.command('plan', 'implement')
  assert.equal(a.plan().approvalId, approval)
  assert.equal(a.plan().status, 'running')
  assert.equal(n, 2)
  assert.equal(a.messages.length, 1)
})

test('fresh handoff only copies the approved plan, not parent conversation; ticket is single-use', async () => {
  const a = await harness([planMode])
  a.sm.appendMessage({ role: 'user', content: '旧历史', timestamp: Date.now() })
  await a.command('plan', 'start')
  await a.tool('plan_submit', sample)
  await a.command('plan', 'approve')
  let b, ticket
  a.ctx.ui.confirm = async () => true
  a.ctx.newSession = async (opts) => {
    const sm = SessionManager.inMemory(home)
    await opts.setup(sm)
    b = await harness([planMode], sm)
    await opts.withSession({
      sendUserMessage: async (m, options) => {
        assert.equal(options.expandPromptTemplates, true)
        ticket = m.slice('/plan '.length)
        await b.command('plan', ticket)
      },
    })
    return { cancelled: false }
  }
  await a.command('plan', 'fresh')
  assert.deepEqual(a.errors(), [])
  assert.equal(a.plan().status, 'saved')
  assert.equal(b.plan().status, 'running')
  assert.notEqual(a.plan().owner, b.plan().owner)
  assert.equal(b.messages.length, 1)
  assert.doesNotMatch(JSON.stringify(b.sm.getBranch()), /旧历史|独有标记/)
  const detail = b.plan().tasks[0].detail
  assert.match(readDetail(b.ctx, detail), /独有标记1/)
  assert.notEqual(detailPath(a.ctx, detail), detailPath(b.ctx, detail))
  assert.equal(existsSync(join(storeDir(b.plan().owner), 'handoff.json')), false)
  await b.command('plan', ticket)
  assert.equal(b.messages.length, 1)
  assert.match(b.errors()[0].text, /交接标记无效/)
})

test('subagents RPC receives an isolated prompt, same-count changes get steered, late old replies require verification', async () => {
  const reports = [],
    steers = []
  let job, payload, release
  const a = await harness([
    (pi) =>
      registerDelegation(pi, {
        get: () => job,
        bind: (_, id, agentId) => {
          job.task.agentId = agentId
        },
        report: (...args) => reports.push(args.slice(1)),
      }),
  ])
  a.sm.appendMessage({ role: 'user', content: '父会话标记', timestamp: Date.now() })
  const make = (text) => makeDetail(a.ctx, { acceptance: [text] }, {}, job?.task.detail)
  const parent = {
    id: 'P1',
    title: '父任务',
    detail: makeDetail(a.ctx, { constraints: ['父任务细节'] }),
    dependsOn: [],
  }
  job = {
    listId: 'L1',
    goal: '登录',
    constraints: ['兼容 API'],
    parents: [parent],
    task: { id: 'T3', title: '刷新', status: 'pending', dependsOn: [], detail: make('标记100') },
  }
  a.mock('list', () => ({ agents: [] }))
  a.mock('spawn', (req) => {
    payload = req
    return { id: 'worker' }
  })
  a.mock('get', () => ({ agent: { id: 'worker', status: 'running' } }))
  a.mock('steer', (req) => {
    steers.push(req)
    return new Promise((resolve) => {
      release = resolve
    })
  })
  await a.tool('todo_delegate', { id: 'T3' })
  assert.equal(payload.type, 'WorkflowExecutor')
  assert.equal(payload.options.inheritContext, false)
  assert.equal(payload.options.isolated, true)
  assert.doesNotMatch(JSON.stringify(payload), /父会话标记|标记100|父任务细节/)
  const data = JSON.parse(payload.prompt.split('\n').at(-1))
  assert.match(readFileSync(data.task.path, 'utf8'), /标记100/)
  assert.equal(data.parentIndexes.length, 1)
  job.task.detail = make('标记200')
  a.events.emit('pw:todo:changed', { ctx: a.ctx, task: job.task })
  assert.equal(steers.length, 1)
  assert.match(steers[0].message, /"changed":\["acceptance"\]/)
  assert.doesNotMatch(steers[0].message, /标记200|标记100|父任务细节/)
  a.events.emit('subagents:completed', { id: 'worker', status: 'completed', result: '旧结果' })
  release({})
  a.events.emit('subagents:completed', { id: 'worker', status: 'completed' })
  assert.equal(reports.length, 1)
  assert.equal(reports[0][2], false)
  assert.match(reports[0][3], /复验/)
})
