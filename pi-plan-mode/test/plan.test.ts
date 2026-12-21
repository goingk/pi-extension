import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import {
  saveState,
  loadState,
  readDetail,
  readDocument,
  detailPath,
  restoreCopies,
} from '../src/common/storage.ts'
import { PLAN, begin, submit, revise, history, toMarkdown } from '../src/model.ts'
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
  assert.throws(() => readDetail(ctx, t.detail), /缺失/)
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
  assert.throws(() => submit(ctx, b, { tasks: [patch] }), /已更新/)
  assert.match(toMarkdown(ctx, b, true), /新增测试/)
  assert.doesNotMatch(toMarkdown(ctx, b, false), /新增测试/)
  assert.doesNotMatch(readDetail(ctx, b.tasks[0].detail, 'suggestions'), /新增测试/)
  assert.throws(() => submit(ctx, b, { decisions: [{ id: 'D1', remove: true }] }), /引用/)
  assert.throws(() => submit(ctx, b, { decisions: [{ id: 'D1', ref: 'D2' }] }), /引用/)
  assert.throws(() => submit(ctx, b, { tasks: [{ id: 'T1', dependsOn: ['T3'] }] }), /循环/)
  assert.throws(() => submit(ctx, b, { tasks: [{ id: 'T1', dependsOn: ['unknown'] }] }), /不存在/)
  assert.throws(() => submit(ctx, b, { status: 'ready', open: ['待确认'] }), /未决/)
  writeFileSync(detailPath(ctx, t.detail), 'tampered')
  assert.throws(() => readDetail(ctx, t.detail), /校验/)
  assert.throws(() => detailPath(ctx, { hash: '../../abc' }), /无效/)
})
test('questionnaire answer references stay scoped to active branch', () => {
  const { sm, ctx } = makeCtx()
  const leaf = sm.getLeafId()
  sm.appendMessage({
    role: 'toolResult',
    toolCallId: 'call_X',
    toolName: 'ask_user_question',
    content: [],
    details: { status: 'answered', answers: [{ answer: '7 天', questionIndex: 0 }] },
    isError: false,
    timestamp: 1,
  })
  const edit = { decisions: [{ id: 'D3', ref: 'Qcall_X#1' }] }
  assert.equal(submit(ctx, begin(ctx), edit).decisions[0].text, '7 天')
  sm.branch(leaf)
  assert.throws(() => submit(ctx, begin(ctx), edit), /引用/)
})
