import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureTodo, STATE_KEY } from '../src/core.ts'
import { describeWork, publishList, refEditor } from '../src/links.ts'
import { publishGroup, resolveWork, workRef } from '../src/work-refs.ts'

function host() {
  const branch = []
  const ctx = { sessionManager: { getSessionId: () => 'fixture', getBranch: () => branch } }
  const pi = {
    appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }),
    events: { emit() {} },
  }
  return { branch, ctx, pi }
}

test('重新发布未变的旧详情时保留工作指纹，新详情只在发布边界补协议字段', () => {
  const { pi, ctx, branch } = host()
  const counts = { constraints: 1, suggestions: 0, acceptance: 0 }
  const detail = { revision: 7, hash: 'a'.repeat(64), counts, refs: [] }
  const task = { id: 'A', title: '联调', dependsOn: [], detail }
  const list = { listId: 'L', goal: '发布', constraints: [], tasks: [task] }
  publishGroup(pi, ctx, 'todo:L', [{ ...task, revision: 9, constraints: [], globalGoal: list.goal }])
  const baseline = { 'work:old': { version: 'old-content', constraintsHash: 'legacy', detail } }
  pi.appendEntry(STATE_KEY, {
    pw: 1, owner: 'fixture',
    value: { schema: 1, ownerSessionId: 'fixture', active: { ...list, tasks: [{ ...task, baseline }] } },
  })
  const restored = ensureTodo(pi, ctx).active
  assert.deepEqual(restored.tasks[0].baseline, { 'work:old': 'old-content' })
  const before = branch.length
  publishList(pi, ctx, restored)
  assert.equal(branch.length, before)

  task.detail = { hash: 'b'.repeat(64), counts, refs: [] }
  publishList(pi, ctx, list)
  assert.equal(branch.length, before + 1)
  assert.equal(branch.at(-1).data.value.items[0].detail.revision, 1)
  assert.equal('revision' in task.detail, false)
  publishList(pi, ctx, list)
  assert.equal(branch.length, before + 1)
})

test('间接来源只保存内容指纹，跨来源按参与者和轮次去重', () => {
  const { pi, ctx } = host()
  const direct = workRef('plan:L', 'A')
  const child = workRef('plan:L', 'B')
  const publish = title => publishGroup(pi, ctx, 'plan:L', [
    { id: 'A', title: '目录', revision: 1, refs: [child] },
    { id: 'B', title, revision: 1 },
  ])
  publish('初稿')
  const task = { id: 'T', title: '联调' }
  refEditor(ctx, new Set())(task, [direct])
  const baseline = { [direct]: resolveWork(ctx, direct).version, [child]: resolveWork(ctx, child).version }
  assert.deepEqual(task.baseline, baseline)
  publish('修订')
  const runs = [
    { id: 'worker', role: 'Executor', state: 'done', run: 1 },
    { id: 'worker', role: 'Executor', state: 'running', run: 2 },
  ]
  pi.events.emit = (name, event) => {
    if (name === 'work:participants') event.reply(runs.map(row => ({ ...row, versions: baseline, result: 'private' })))
  }
  const out = {}
  describeWork(pi, ctx, { listId: 'L' }, task, out)
  assert.deepEqual(out.participants, runs)
  assert.deepEqual(out.refs.map(r => [r.ref, r.indirect, r.changed]), [
    [direct, undefined, undefined], [child, true, true],
  ])
  assert.deepEqual(out.warnings.filter(w => w.startsWith('Changed ')), ['Changed ' + child])
  assert.ok(out.warnings.includes('Active participants worker#2'))
  assert.deepEqual(task.baseline, baseline)
})
