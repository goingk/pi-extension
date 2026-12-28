import { SessionManager } from '@earendil-works/pi-coding-agent'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { harness, home } from './harness.ts'
import { makeDetail, detailPath, digest, publish, storeDir } from '../pi-plan-mode/src/common/storage.ts'
import * as planStorage from '../pi-plan-mode/src/common/storage.ts'
import * as todoStorage from '../pi-todo-list/src/common/storage.ts'
import { publishGroup, registerSource, workRef } from '../pi-plan-mode/src/work-refs.ts'
import { resolveWork, readWork, registerSource as bindReader } from '../pi-todo-list/src/work-refs.ts'
import { expandWork } from '../pi-subagents/src/work-refs.ts'
import { applyChanges, ensureTodo, readTodo, STATE_KEY } from '../pi-todo-list/src/core.ts'

test('one session entry commits list changes, publication and retirement together', async () => {
  const a = await harness([])
  const writes = []
  let fault = false
  const pi = {
    events: a.events,
    appendEntry(key, value) {
      writes.push(key)
      if (fault) throw Error('write failed')
      a.sm.appendCustomEntry(key, value)
    },
  }
  const old = { constraints: ['Keep the original'] }
  applyChanges(pi, a.ctx, { changes: [{ op: 'add', id: 'T', title: 'Before', detail: old }] })
  const dir = storeDir(a.sm.getSessionId())
  const previous = readdirSync(dir)
  const ref = readTodo(pi, a.ctx, { id: 'T' }).item.ref
  const state = ensureTodo(pi, a.ctx)
  assert.deepEqual(writes, [STATE_KEY])
  const changes = [
    { op: 'archive' },
    { op: 'add', id: 'T', title: 'After', detail: { acceptance: ['New version'] } },
    { op: 'add', id: 'U', title: 'Shared', detail: old },
  ]
  fault = true
  assert.throws(() => applyChanges(pi, a.ctx, { version: state.version, changes }), /write failed/)
  assert.deepEqual(ensureTodo(pi, a.ctx), state)
  assert.deepEqual(readdirSync(dir), previous)
  assert.equal(expandWork(a.ctx, [ref])[0].title, 'Before')
  fault = false
  applyChanges(pi, a.ctx, { version: state.version, changes })
  assert.deepEqual(writes, [STATE_KEY, STATE_KEY, STATE_KEY])
  const next = readTodo(pi, a.ctx, { id: 'T' }).item.ref
  assert.notEqual(ref, next)
  assert.throws(() => expandWork(a.ctx, [ref]), /removed/)
  assert.equal(expandWork(a.ctx, [next])[0].title, 'After')
})

test('standalone packages implement the same branch-local reference format', () => {
  const files = ['pi-plan-mode', 'pi-todo-list', 'pi-subagents'].map((p) =>
    readFileSync('../' + p + '/src/work-refs.ts', 'utf8'),
  )
  assert.equal(new Set(files).size, 1)
})

test('legacy detail files keep their fingerprints, language and section boundaries', async () => {
  let api
  const a = await harness([(pi) => { api = pi }])
  const raw = '# 任务详情\n\n## 必须遵守\n\n- **C1** · 原文\n  ## 验收细节\n\n## 实现建议\n\n（无）\n\n## 验收细节\n\n- **A1** · old\n'
  const detail = { revision: 4, hash: digest(raw), counts: { constraints: 1, suggestions: 0, acceptance: 1 }, refs: [] }
  publish(storeDir(a.sm.getSessionId()), detail.hash + '.md', raw)
  for (const storage of [planStorage, todoStorage]) {
    assert.equal(storage.readDetail(a.ctx, detail), raw)
    assert.match(storage.readModelDetail(a.ctx, detail), /^# Task details\n\n## Constraints/)
    const patch = { op: 'replace', section: 'acceptance', id: 'A1', text: 'old' } as const
    assert.equal(storage.patchDetail(a.ctx, detail, [patch]), detail)
    const next = storage.patchDetail(a.ctx, detail, [{ ...patch, text: 'new\u2028line\u2029paragraph' }])
    if (storage === planStorage) assert.equal(next.revision, 5)
    else assert.equal(Object.hasOwn(next, 'revision'), false)
    assert.equal(storage.readDocument(a.ctx, next).acceptance[0].text, 'new\u2028line\u2029paragraph')
    assert.match(readFileSync(detailPath(a.ctx, next), 'utf8'), /^# Task details[\s\S]*new/)
    assert.equal(readFileSync(detailPath(a.ctx, detail), 'utf8'), raw)
  }
  const item = {
    id: 'T1', title: 'Example', globalGoal: '独立任务清单', constraints: ['全局验收：Verify'], detail, revision: 1,
  }
  a.sm.appendCustomEntry('work:index:v1', {
    pw: 1, owner: a.sm.getSessionId(), value: { group: 'todo:legacy', items: [item] },
  })
  const ref = workRef('todo:legacy', 'T1')
  assert.equal(readWork(a.ctx, ref), planStorage.readModelDetail(a.ctx, detail))
  assert.equal(readWork(a.ctx, ref, 'acceptance').trim(), '## Acceptance\n\n- **A1** · old')
  const [handoff] = expandWork(a.ctx, [ref])
  assert.equal(handoff.globalGoal, 'Independent tasks')
  assert.deepEqual(handoff.constraints, ['Global acceptance: Verify'])
  const leaf = a.sm.getLeafId()
  publishGroup(api, a.ctx, 'todo:legacy', [{
    ...item, defaultGoal: true, globalGoal: 'Independent tasks',
    constraints: ['Global acceptance: Verify'], acceptanceCount: 1,
  }])
  assert.equal(a.sm.getLeafId(), leaf)
  assert.equal(resolveWork(a.ctx, ref).version, handoff.version)
  const { offset, limit } = handoff.ranges.constraints
  const segment = raw.split('\n').slice(offset - 1, offset - 1 + limit).join('\n')
  assert.match(segment, /原文\n  ## 验收细节/)
  assert.doesNotMatch(segment, /必须遵守|A1|实现建议/)
})

test('offline references support per-section reads, deduplication, branch isolation and removal', async () => {
  let api
  const source = (pi) => {
    api = pi
    registerSource(pi, 'fixture')
  }
  const consumer = (pi) => bindReader(pi, '')
  const a = await harness([source, consumer])
  const info = {
    id: 'A',
    title: 'one',
    revision: 1,
    detail: makeDetail(a.ctx, {
      constraints: ['constraint\ncontinued'],
      suggestions: ['suggestion'],
      acceptance: ['verification'],
    }),
  }
  const ref = workRef('fixture:abc', 'A')
  const child = workRef('fixture:abc', 'B')
  const branch = a.sm.getLeafId()
  const changes = []
  a.events.on('work:changed', (e) => changes.push(e))
  const group = [info, { id: 'B', title: 'two', revision: 1, refs: [ref] }]
  publishGroup(api, a.ctx, 'fixture:abc', group)
  const leaf = a.sm.getLeafId()
  publishGroup(api, a.ctx, 'fixture:abc', group)
  assert.equal(changes.length, 1)
  assert.equal(a.sm.getLeafId(), leaf)
  assert.equal(resolveWork(a.ctx, ref).offline, false)
  assert.doesNotMatch(JSON.stringify(a.sm.buildSessionProjection().messages), /continued|work:index:v1/)
  assert.deepEqual(
    expandWork(a.ctx, [child, ref]).map((t) => t.ref),
    [child, ref],
  )
  const b = await harness([consumer], a.sm)
  const item = resolveWork(b.ctx, ref)
  assert.equal(item.offline, true)
  assert.doesNotMatch(JSON.stringify(item), /continued|verification/)
  const section = readWork(b.ctx, ref, 'constraints')
  assert.match(section, /continued/)
  assert.doesNotMatch(section, /suggestion|verification/)
  assert.equal(item.path, detailPath(a.ctx, info.detail))
  const other = await harness([])
  assert.throws(() => resolveWork(other.ctx, ref), /removed|branch/)
  publishGroup(api, a.ctx, 'fixture:abc', [])
  assert.throws(() => resolveWork(b.ctx, ref), /removed/)
  a.sm.branch(leaf)
  assert.equal(resolveWork(b.ctx, ref).version, item.version)
  publishGroup(api, a.ctx, 'fixture:abc', [{ ...info, refs: [child] }, group[1]])
  assert.throws(() => expandWork(a.ctx, [ref]), /Cyclic/)
  a.sm.branch(leaf)
  writeFileSync(item.path, 'damaged')
  assert.throws(() => resolveWork(a.ctx, ref), /checksum|verification/)
  if (branch) {
    a.sm.branch(branch)
    assert.throws(() => resolveWork(a.ctx, ref))
  }
})

test('a native fork can materialize a verified index using the consumer alone', async () => {
  const sm = SessionManager.create(home, home)
  sm.appendMessage({ role: 'user', content: 'parent', timestamp: Date.now() })
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ready' }], timestamp: Date.now() })
  let api
  const a = await harness(
    [
      (pi) => {
        api = pi
        registerSource(pi, 'test')
      },
    ],
    sm,
  )
  const detail = makeDetail(a.ctx, { constraints: ['isolated'] })
  publishGroup(api, a.ctx, 'test:fork', [{ id: 'one', title: 'fork', revision: 1, detail }])
  const ref = workRef('test:fork', 'one')
  const fork = SessionManager.forkFrom(sm.getSessionFile(), home, home)
  const [child] = expandWork({ sessionManager: fork }, [ref])
  assert.equal(child.offline, true)
  assert.notEqual(child.path, detailPath(a.ctx, detail))
  assert.match(readFileSync(child.path, 'utf8'), /isolated/)
  writeFileSync(child.path, 'bad')
  assert.throws(() => expandWork({ sessionManager: fork }, [ref]), /checksum|verification/)
  assert.match(readFileSync(detailPath(a.ctx, detail), 'utf8'), /isolated/)
})
