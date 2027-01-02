import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { RunnerOptions } from '../src/contracts.ts'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { participants, publishGroup, workRef } from '../src/work-refs.ts'
import { Manager } from '../src/manager.ts'
import { handoff } from '../src/handoff.ts'

function fixture(test: TestContext, persistent = true, mode = 'tui') {
  const dir = mkdtempSync(join(tmpdir(), 'sub-test-'))
  const root = join(dir, 'subagents')
  const branch: any[] = []
  const reports: any[] = []
  const warnings: string[] = []
  const jobs: {
    o: RunnerOptions
    prompt: string
    finish: (v: string) => void
    fail: (e: Error) => void
    pending: string[]
    stuck: boolean
  }[] = []
  const managers = new Set<Manager>()
  const bus = new EventEmitter()
  const pi = {
    events: {
      emit: bus.emit.bind(bus),
      on(channel: string, listener: (data: unknown) => void) {
        bus.on(channel, listener)
        return () => bus.off(channel, listener)
      },
    },
    appendEntry: (customType: string, data: unknown) => branch.push({ type: 'custom', customType, data }),
    sendMessage: (v: any) => reports.push(v),
  } as unknown as ExtensionAPI
  const ctx = {
    mode,
    cwd: dir,
    sessionManager: {
      getSessionId: () => 'test',
      getSessionFile: () => (persistent ? join(dir, 'file') : undefined),
      getBranch: () => branch,
    },
  } as unknown as ExtensionContext
  async function create(o: RunnerOptions) {
    const { promise, resolve, reject } = Promise.withResolvers<string>()
    const j = { o, prompt: '', finish: resolve, fail: reject, pending: [] as string[], stuck: false }
    jobs.push(j)
    return {
      id: o.childId ?? 'child-' + jobs.length,
      model: 'fake',
      thinking: 'low',
      run(prompt: string) {
        j.prompt = prompt
        o.onDelivered?.(prompt)
        return promise
      },
      async steer(text: string) {
        j.pending.push(text)
      },
      async abort() {
        if (!j.stuck) reject(new Error('cancelled'))
      },
      async dispose() {},
      pending() {
        return j.pending
      },
    }
  }
  function start() {
    const m = new Manager({ agentDir: dir, ctx, pi, create, update: () => {}, warn: (v) => warnings.push(v) })
    managers.add(m)
    return m
  }
  test.after(async () => {
    for (const j of jobs) j.finish('cleanup')
    for (const m of managers) await m.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { pi, ctx, m: start(), root, start, branch, reports, warnings, jobs }
}

test('capacity, eligible FIFO, draining and live settings', async (t) => {
  const { m, jobs, root } = fixture(t)
  const limit = (total: number) => ({ concurrency: { total, roles: { Reviewer: 1 } }, widget: false })
  m.configure(limit(2))
  const first = m.spawn('Reviewer', 'one')
  const second = m.spawn('Reviewer', 'two')
  m.spawn('Explorer', 'three')
  const last = m.spawn('Executor', 'four')
  await tick()
  assert.deepEqual(
    jobs.map((j) => j.prompt),
    ['one', 'three'],
  )
  assert.equal(second.state, 'queued')
  jobs[0].stuck = true
  assert.equal((await m.stop(first.id)).state, 'stopping')
  m.configure(limit(1))
  jobs[1].finish('ok')
  await tick()
  assert.equal(jobs.length, 2)
  writeFileSync(join(root, 'settings.json'), JSON.stringify(limit(3)))
  await delay(1150)
  assert.equal(jobs[2].prompt, 'four')
  assert.equal(jobs.length, 3)
  jobs[0].finish('cancelled')
  await tick()
  assert.equal(jobs[3].prompt, 'two')
  assert.equal(m.list()[0].state, 'stopped')
  await m.stop(last.id)
  await assert.rejects(m.send(first.id, 'no'))
  await m.resume(first.id)
  assert.equal(m.list()[0].run, 2)
})

test('wait binds to a run, cancels independently and consumes notices', async (t) => {
  const { m, jobs, reports } = fixture(t)
  const { id } = m.spawn('Executor', 'inspect')
  const signal = new AbortController()
  const wait = m.wait([id], 'all', undefined, signal.signal)
  signal.abort()
  assert.equal((await wait).cancelled, true)
  assert.equal((await m.wait([id], 'any', 5)).timedOut, true)
  const pinned = m.wait([id])
  jobs[0].finish('first')
  assert.equal((await pinned).results[0].result, 'first')
  m.flush()
  assert.equal(reports.length, 0)
  assert.equal((await m.send(id, 'review')).run, 2)
  await tick()
  assert.equal(jobs[1].o.childId, 'child-1')
  assert.match(jobs[1].prompt, /review/)
  jobs[1].finish('next')
  await tick()
  m.flush()
  m.flush()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].details[0].run, 2)
  assert.equal((m.inspect(id, 1) as any).result, 'first')
})

test('queued, steered, late and delivered messages', async (t) => {
  const { m, jobs } = fixture(t)
  const { id } = m.spawn('Executor', 'first')
  await m.send(id, 'extra')
  await tick()
  assert.match(jobs[0].prompt, /extra/)
  await m.send(id, 'delivered')
  jobs[0].o.onDelivered!(jobs[0].pending.shift()!)
  await m.send(id, 'late')
  jobs[0].finish('done')
  await tick()
  assert.equal(jobs.length, 2)
  assert.match(jobs[1].prompt, /late/)
  assert.doesNotMatch(jobs[1].prompt, /delivered|extra/)
  assert.equal(m.list()[0].run, 2)
})

test('lock, branch isolation, pause, stop and role deletion', async (t) => {
  const { m, start, branch, jobs, root } = fixture(t)
  const a = m.spawn('Explorer', 'a'),
    b = m.spawn('Executor', 'b')
  await tick()
  assert.throws(() => start(), /window/)
  await m.stop(b.id)
  await m.close()
  const refs = branch.splice(0)
  const next = start()
  await tick()
  assert.equal(next.list().length, 0)
  branch.push(...refs)
  await next.tree()
  await tick()
  assert.equal(jobs.length, 3)
  assert.equal(jobs[2].o.childId, 'child-1')
  assert.equal(next.list()[1].state, 'stopped')
  await next.close()
  unlinkSync(join(root, 'Explorer.md'))
  const last = start()
  await tick()
  assert.equal(last.list()[0].state, 'blocked')
  assert.equal(last.list()[0].id, a.id)
  assert.equal(jobs.length, 3)
})

test('crash claims, passive recovery and uncertain writes', async (t) => {
  const { m, start, jobs, root } = fixture(t)
  m.spawn('Executor', 'write')
  m.spawn('Explorer', 'read')
  await tick()
  jobs[0].o.onTool!('call', 'write', true)
  await m.close()
  const dir = join(root, 'state', 'test')
  const path = join(dir, 'tasks.json')
  const data = JSON.parse(readFileSync(path, 'utf8'))
  for (const task of data.tasks) task.rounds[0].state = 'running'
  writeFileSync(path, JSON.stringify(data))
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 2147483646, token: 'a'.repeat(36) }))
  const next = start()
  await tick()
  assert.deepEqual(
    next.list().map((r) => r.state),
    ['blocked', 'running'],
  )
  assert.equal(jobs.length, 3)
  next.stopAll()
  await next.close()
  assert.equal(start().list()[1].state, 'stopped')
})

test('print mode waits for children and emits a single boundary message', async (t) => {
  const { m, jobs, reports } = fixture(t, false, 'print')
  m.spawn('Reviewer', 'a')
  m.spawn('Reviewer', 'b')
  const promise = m.boundary()
  await tick()
  jobs[0].finish('ok')
  await tick()
  jobs[1].finish('ok')
  const result = await promise
  assert.equal(result?.entries[0].details.length, 2)
  assert.equal(await m.boundary(), undefined)
  assert.equal(reports.length, 0)
})

test('invalid initial settings retain queue and last valid limits survive bad edits', async (t) => {
  const { m, start, root, warnings, jobs } = fixture(t)
  await m.close()
  const path = join(root, 'settings.json')
  writeFileSync(path, '{}x')
  const next = start()
  const paused = next.spawn('Explorer', 'check')
  assert.equal(paused.state, 'queued')
  assert.equal(paused.queuePaused, true)
  assert.ok(warnings.length)
  writeFileSync(path, '{}')
  next.configure({ widget: false, concurrency: { total: 1, roles: {} } })
  await tick()
  writeFileSync(path, '{"concurrency":{"total":0}}')
  const limited = next.spawn('Explorer', 'check2')
  assert.equal(limited.state, 'queued')
  assert.equal(limited.queuePaused, undefined)
  jobs[0].finish('ok')
  await tick()
  assert.equal(jobs.length, 2)
})

test('wait(all) reserves early results and cancellation releases them', async (t) => {
  const { m, jobs, reports } = fixture(t)
  const a = m.spawn('Explorer', 'a'),
    b = m.spawn('Reviewer', 'b')
  const wait = m.wait([a.id, b.id], 'all')
  await tick()
  jobs[0].finish('early')
  await delay(180)
  assert.equal(reports.length, 0)
  jobs[1].finish('later')
  assert.equal((await wait).results.length, 2)
  m.flush()
  assert.equal(reports.length, 0)
  const c = m.spawn('Explorer', 'c'),
    d = m.spawn('Reviewer', 'd')
  const abort = new AbortController()
  const cancelled = m.wait([c.id, d.id], 'all', undefined, abort.signal)
  await tick()
  jobs[2].finish('report c')
  await tick()
  abort.abort()
  assert.equal((await cancelled).cancelled, true)
  m.flush()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].details[0].id, c.id)
})

test('missing notification replays after reopening, confirmed notification does not', async (t) => {
  const { m, start, jobs, branch, reports } = fixture(t)
  m.spawn('Executor', 'job')
  await tick()
  jobs[0].finish('result')
  await tick()
  m.flush()
  assert.equal(reports.length, 1)
  await m.close()
  const again = start()
  again.flush()
  assert.equal(reports.length, 2)
  branch.push({ type: 'custom_message', ...reports[1] })
  await again.close()
  start().flush()
  assert.equal(reports.length, 2)
})

test('shutdown still aborts and drains the child if the index cannot be replaced', async (t) => {
  const { m, jobs, root } = fixture(t)
  m.spawn('Explorer', 'fault')
  await tick()
  const path = join(root, 'state', 'test', 'tasks.json')
  unlinkSync(path)
  mkdirSync(path)
  await assert.rejects(m.close())
  assert.equal(jobs[0].o.signal.aborted, true)
})

test('passive interruptions resume together, stopped jobs stay stopped', async (t) => {
  const { m, jobs, start } = fixture(t)
  const a = m.spawn('Explorer', 'one')
  m.spawn('Executor', 'two')
  const c = m.spawn('Reviewer', 'three')
  await tick()
  await m.send(a.id, 'additional requirement')
  await m.stop(c.id)
  for (const job of jobs.slice(0, 2)) job.fail(new DOMException('lost', 'AbortError'))
  await tick()
  assert.deepEqual(
    m.list().map((r) => r.state),
    ['interrupted', 'interrupted', 'stopped'],
  )
  await m.close()
  const next = start()
  await tick()
  assert.equal(jobs.length, 5)
  assert.match(jobs[3].prompt, /additional requirement/)
  assert.deepEqual(
    next.list().map((r) => r.state),
    ['running', 'running', 'stopped'],
  )
})

test('multiple participants track acknowledged versions independently across wait, push and reload', async (t) => {
  const { pi, ctx, m, jobs, reports, start } = fixture(t)
  const ref = workRef('source', 'A')
  const root = workRef('group', 'B')
  const publish = (revision: number) =>
    publishGroup(pi, ctx, 'source', [
      { id: 'A', title: 'version-' + revision, revision, globalGoal: 'global', constraints: ['required'] },
    ])
  publish(1)
  publishGroup(pi, ctx, 'group', [{ id: 'B', title: 'wrapper', revision: 1, refs: [ref] }])
  assert.throws(() => m.spawn('Explorer', 'bad', ['missing']), /missing/)
  const a = m.spawn('Explorer', 'inspect', [root, ref, root])
  const b = m.spawn('Executor', 'fix', [root])
  await tick()
  assert.equal(jobs[0].prompt.match(/version-1/g)?.length, 1)
  assert.match(jobs[0].prompt, /global.*required/)
  const rows = () => participants(pi, ctx, ref)
  assert.equal(rows().length, 2)
  const old = rows()[0].versions[ref]
  publish(2)
  pi.events.emit('work:changed', { sessionId: 'test', refs: [ref] })
  for (const j of jobs) {
    assert.equal(j.pending.length, 1)
    assert.match(j.pending[0], /^\[message [^\]]+\]\nWork revision\nWork index/)
    assert.match(j.pending[0], /version-2/)
    assert.doesNotMatch(j.pending[0], /wrapper/)
  }
  jobs[1].o.onDelivered!(jobs[1].pending.shift()!)
  const wait = m.wait([a.id])
  jobs[0].finish('investigation')
  const first = (await wait).results[0]
  assert.equal(first.versions?.[ref], old)
  assert.match(first.workWarning!, /Undelivered/)
  assert.equal(rows()[1].state, 'running')
  assert.notEqual(rows()[1].versions[ref], old)
  jobs[1].finish('fixed')
  await tick()
  m.flush()
  assert.equal(reports.length, 1)
  assert.match(reports[0].content, new RegExp(rows()[1].versions[ref]))
  publish(3)
  await tick()
  assert.equal(jobs.length, 2)
  await m.send(b.id, 'follow up')
  await tick()
  assert.match(jobs[2].prompt, /version-3/)
  await m.stop(b.id)
  await tick()
  publish(4)
  await m.close()
  start()
  await tick()
  assert.equal(jobs.length, 3)
  assert.deepEqual(
    rows().map((r) => [r.run, r.state, r.result]),
    [
      [1, 'completed', 'investigation'],
      [1, 'completed', 'fixed'],
      [2, 'stopped', undefined],
    ],
  )
  assert.equal(rows()[0].versions[ref], old)
})

test('resuming a record check never asks the child to inspect project files', async t => {
  const { pi, ctx, m, jobs } = fixture(t)
  const ref = workRef('source', 'A')
  publishGroup(pi, ctx, 'source', [{ id: 'A', title: 'record', revision: 1 }])
  const { id } = m.spawn('Explorer', 'verify', [ref], true)
  await tick()
  await m.stop(id)
  await tick()
  await m.resume(id)
  await tick()
  assert.equal(jobs[1].o.refsOnly, true)
  assert.match(jobs[1].prompt, /current work index only.*missing evidence\.[\s\S]*Original task: verify/)
  assert.doesNotMatch(jobs[1].prompt, /files|prior effects/)
  assert.ok(jobs[1].prompt.includes(ref))
})

test('refsOnly stays restricted across reload and follow-up, without granting read', async t => {
  const { pi, ctx, m, jobs, start, root } = fixture(t)
  const ref = workRef('source', 'A')
  publishGroup(pi, ctx, 'source', [{ id: 'A', title: 'record', revision: 1 }])
  assert.throws(() => m.spawn('Explorer', 'check', [], true), /nonempty refs/)
  const { id } = m.spawn('Explorer', 'check', [ref], true)
  await tick()
  assert.equal(jobs[0].o.refsOnly, true)
  assert.deepEqual(m.list()[0].tools, ['read'])
  jobs[0].finish('ok')
  await tick()
  await m.close()
  const restored = start()
  await restored.send(id, 'again')
  await tick()
  assert.equal(jobs[1].o.refsOnly, true)
  assert.equal(restored.list()[0].refsOnly, true)
  jobs[1].finish('ok')
  await tick()
  const file = join(root, 'Explorer.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^tools: .*$/m, 'tools: [ls]'))
  assert.throws(() => restored.spawn('Explorer', 'check', [ref], true), /role with read/)
  await restored.send(id, 'recheck')
  await tick()
  assert.equal(restored.list()[0].state, 'blocked')
  assert.equal(jobs.length, 2)
})

test('queue, reload and tree revalidate nested refs before running and isolate invalid work', async (t) => {
  const { pi, ctx, m, jobs, start, branch } = fixture(t)
  m.configure({ concurrency: { total: 1, roles: {} }, widget: false })
  const ref = workRef('source', 'A')
  const publish = (revision: number) =>
    publishGroup(pi, ctx, 'source', revision ? [{ id: 'A', title: 'version-' + revision, revision }] : [])
  publish(1)
  m.spawn('Explorer', 'first')
  const task = m.spawn('Executor', 'second', [ref])
  await tick()
  publish(2)
  jobs[0].finish('ok')
  await tick()
  assert.match(jobs[1].prompt, /version-2/)
  await m.close()
  publish(3)
  const restored = start()
  await tick()
  assert.match(jobs[2].prompt, /version-3/)
  const hidden = branch.splice(2)
  await restored.tree()
  assert.deepEqual(participants(pi, ctx, ref), [])
  branch.push(...hidden)
  publish(4)
  await restored.tree()
  await tick()
  assert.match(jobs[3].prompt, /version-4/)
  const queued = restored.spawn('Executor', 'queued', [ref])
  restored.spawn('Explorer', 'ordinary')
  publish(0)
  await tick()
  for (const id of [task.id, queued.id]) {
    const row = restored.list().find((r) => r.id === id)!
    assert.equal(row.state, 'blocked')
    assert.match(row.error!, new RegExp(ref))
  }
  assert.equal(jobs[4].prompt, 'ordinary')
})

test('handoff omits empty fields and retains explicit withdrawals in incremental updates', () => {
  const item = { id: 'A', title: 'same', goal: 'same', constraints: [], dependsOn: [], refs: [],
    revision: 3, version: 'current', ref: 'source', offline: false }
  const full = handoff([item], ['read'])
  assert.match(full, /replaces prior index/)
  assert.deepEqual(JSON.parse(full.split('\n')[1]), {
    index: [{ id: 'A', title: 'same', revision: 3, version: 'current', ref: 'source' }],
  })
  const removed = handoff([], ['read'], ['source'])
  assert.match(removed, /changes only, replace each listed ref/)
  assert.deepEqual(JSON.parse(removed.split('\n')[1]), { index: [], removed: ['source'] })
})

test('handoffs share identical requirements only when shorter and only for this batch', () => {
  const shared = { globalGoal: 'Keep customer exports private', constraints: ['Export name and city only.'], acceptanceCount: 1 }
  const items = ['A', 'B', 'C'].map(id => ({
    id, title: 'Task ' + id, ref: 'source-' + id, version: 'v' + id, revision: 1,
    offline: true, ...structuredClone(shared),
  }))
  const before = structuredClone(items)
  const payload = handoff(items, ['read']).split('\n')[1]
  assert.ok(payload.length < JSON.stringify({ index: items }).length)
  const { index, sharedForListedRefs } = JSON.parse(payload)
  assert.deepEqual(sharedForListedRefs, shared)
  assert.deepEqual(index.map((row: object) => ({ ...row, ...sharedForListedRefs })), before)
  assert.deepEqual(items, before)
  assert.deepEqual(JSON.parse(handoff(items.slice(0, 1), ['read']).split('\n')[1]), { index: items.slice(0, 1) })

  const short = items.slice(0, 2).map(({ globalGoal, constraints, acceptanceCount, ...rest }) => ({ ...rest, globalGoal: 'x' }))
  assert.deepEqual(JSON.parse(handoff(short, ['read']).split('\n')[1]), { index: short })
  const changed = [{ ...items[0], constraints: [], acceptanceCount: undefined }, items[1]]
  const delta = handoff(changed, ['read'], [items[2].ref])
  assert.match(delta, /replace each listed ref including shared fields/)
  const update = JSON.parse(delta.split('\n')[1])
  assert.deepEqual(update.sharedForListedRefs, { globalGoal: shared.globalGoal })
  assert.deepEqual(update.removed, ['source-C'])
  assert.equal(update.index[0].constraints, undefined)
  assert.deepEqual(update.index[1].constraints, shared.constraints)
  const different = [{ ...items[0], globalGoal: 'Different', acceptanceCount: 0 }, items[1]]
  assert.equal(JSON.parse(handoff(different, ['read']).split('\n')[1]).sharedForListedRefs, undefined)
})

test('offline handoff resolves verified section ranges without exposing raw paths or extra tools', async (t) => {
  const { pi, ctx, m, jobs } = fixture(t)
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = ctx.cwd
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  })
  const dir = join(ctx.cwd, 'task-details', 'test')
  mkdirSync(dir, { recursive: true })
  const raw = '## 必须遵守\nSECRET\n## 实现建议\n## 验收细节\n'
  const hash = createHash('sha256').update(raw).digest('hex')
  const file = join(dir, hash + '.md')
  writeFileSync(file, raw)
  const ref = workRef('source', 'A')
  const counts = { constraints: 1, suggestions: 0, acceptance: 0 }
  publishGroup(pi, ctx, 'source', [
    { id: 'A', title: 'index', revision: 1, detail: { revision: 1, hash, counts, refs: [] } },
  ])
  m.spawn('Explorer', 'inspect', [ref])
  await tick()
  assert.doesNotMatch(jobs[0].prompt, /"path"|"ranges"|"offset"/)
  assert.ok(jobs[0].prompt.includes(`Read only needed sections, e.g. read({path:"${ref}/constraints"})`))
  const resolve = jobs[0].o.currentWork!
  assert.equal(resolve(ref)?.path, file)
  assert.deepEqual(resolve(ref)?.ranges?.constraints, { offset: 2, limit: 1 })
  assert.match(jobs[0].prompt, /"offline":true/)
  assert.match(jobs[0].prompt, /"counts":\{"constraints":1\}/)
  assert.doesNotMatch(jobs[0].prompt, /"removed"|"suggestions"|"acceptance"/)
  assert.doesNotMatch(jobs[0].prompt, /SECRET/)
  assert.deepEqual(jobs[0].o.role.tools, ['read', 'grep', 'find', 'ls'])
  writeFileSync(file, 'changed')
  assert.throws(() => resolve(ref), /verification failed/)
  assert.throws(() => m.spawn('Explorer', 'bad', [ref]), new RegExp(ref))
})

test('work lookup checks branch ownership, nested reachability and acknowledged versions', async t => {
  const { pi, ctx, m, jobs, branch } = fixture(t)
  const child = workRef('source', 'child')
  const parent = workRef('source', 'root')
  const other = workRef('source', 'other')
  const publish = (refs: string[]) => publishGroup(pi, ctx, 'source', [
    { id: 'root', title: 'parent', revision: 1, refs },
    { id: 'child', title: 'nested', revision: 1 },
    { id: 'other', title: 'not assigned', revision: 1 },
  ])
  publish([child])
  m.spawn('Explorer', 'inspect', [parent])
  await tick()
  const lookup = jobs[0].o.currentWork!
  assert.equal(lookup(child)?.title, 'nested')
  assert.equal(lookup(other), undefined)
  const owner = branch.pop()
  assert.equal(lookup(child), undefined)
  branch.push(owner)
  publish([])
  assert.equal(lookup(child), undefined)
  assert.match(jobs[0].pending[0], new RegExp('"removed":\\["' + child + '"\\]'))
})

test('partial delivery of consecutive revisions only advances acknowledged sources', async (t) => {
  const { pi, ctx, m, jobs } = fixture(t)
  const refs = ['A', 'B'].map((id) => workRef('source', id))
  const publish = (a: number, b: number) =>
    publishGroup(pi, ctx, 'source', [
      { id: 'A', revision: a, title: 'one-' + a },
      { id: 'B', revision: b, title: 'two-' + b },
    ])
  publish(1, 1)
  const { id } = m.spawn('Explorer', 'investigate', refs)
  await tick()
  const old = participants(pi, ctx, refs[0])[0].versions
  publish(2, 1)
  publish(2, 2)
  const job = jobs[0]
  assert.equal(job.o.currentWork!(refs[0]), undefined)
  assert.equal(job.o.currentWork!(refs[1]), undefined)
  assert.equal(job.pending.length, 2)
  assert.doesNotMatch(job.pending[1], /one-2/)
  job.o.onDelivered!(job.pending.pop()!)
  assert.equal(job.o.currentWork!(refs[1])?.title, 'two-2')
  assert.equal(job.o.currentWork!(refs[0]), undefined)
  pi.events.emit('work:changed', { sessionId: 'test', refs })
  assert.equal(job.pending.length, 1)
  job.finish('partial')
  const row = (await m.wait([id])).results[0]
  assert.equal(job.o.currentWork!(refs[1]), undefined)
  assert.equal(row.versions![refs[0]], old[refs[0]])
  assert.notEqual(row.versions![refs[1]], old[refs[1]])
  assert.match(row.workWarning!, /Undelivered/)
  assert.equal(jobs.length, 1)
})

test('automatic and wait reports share bounded previews, with full text in detail and UI', async t => {
  const { m, jobs, reports } = fixture(t, false)
  const exact = '文'.repeat(4000)
  const long = exact.slice(1) + '🌏原文'
  const a = m.spawn('Explorer', '一')
  const b = m.spawn('Explorer', '二')
  await tick()
  jobs[0].finish(exact)
  jobs[1].finish(long)
  await tick()
  m.flush()
  const content = reports[0].content
  assert.match(content, /4000 characters/)
  assert.doesNotMatch(content, /list_agents/)
  const [first, second] = JSON.parse(content.split('\n')[1])
  assert.equal(first.truncated, undefined)
  assert.equal(first.report, exact)
  assert.equal(second.truncated, true)
  assert.equal(second.report, exact.slice(1))
  const { results } = await m.wait([a.id, b.id])
  assert.deepEqual(results, [first, second].map(({ report, ...row }) => ({ ...row, result: report })))
  const detail = m.inspect(b.id, 1)
  assert.ok('result' in detail)
  assert.equal(detail.result, long)
  assert.equal(m.list().find(r => r.id === b.id)!.result, long)
})

test('overview omits runtime details, preserves failure context and keeps full errors on demand', async t => {
  const { m, jobs, reports } = fixture(t, false)
  const task = '文'.repeat(158) + '🌏详细任务'
  const error = 'Runner failed: ' + 'x'.repeat(4100)
  const { id } = m.spawn('Explorer', task)
  await tick()
  const overview = m.inspect()
  assert.ok('tasks' in overview)
  assert.deepEqual(overview.tasks, [{ id, run: 1, state: 'running', role: 'Explorer', task: '文'.repeat(158) + '…' }])
  assert.deepEqual(overview.concurrency, m.settings().concurrency)
  const explorer = overview.roles.find(r => r.name === 'Explorer')
  assert.ok(explorer?.description)
  assert.deepEqual(explorer.tools, jobs[0].o.role.tools)
  assert.equal(explorer.model, jobs[0].o.role.model)
  assert.equal(explorer.thinking, jobs[0].o.role.thinking)
  assert.ok(!('prompt' in explorer))
  jobs[0].fail(new Error(error))
  await tick()
  m.flush()
  const [automatic] = JSON.parse(reports[0].content.split('\n')[1])
  const [waited] = (await m.wait([id])).results
  assert.deepEqual(waited, { id, run: 1, state: 'failed', role: 'Explorer', error: error.slice(0, 4000), truncated: true })
  assert.equal(automatic.report, waited.error)
  assert.equal(automatic.truncated, true)
  const failed = m.inspect()
  assert.ok(failed.tasks)
  assert.equal(failed.tasks[0].error, error.slice(0, 159) + '…')
  const detail = m.inspect(id)
  assert.ok('error' in detail)
  assert.equal(detail.error, error)
})

test('follow-up and recovery have disjoint states, including after completion', async t => {
  const { m, jobs } = fixture(t, false)
  const { id } = m.spawn('Explorer', 'find')
  await tick()
  assert.equal(m.controls().get('resume_agent'), false)
  await assert.rejects(m.resume(id, 'wrong tool'), /Cannot resume/)
  jobs[0].finish('done')
  await tick()
  await assert.rejects(m.resume(id, 'wrong tool'), /completed/)
  assert.equal((await m.send(id, 'more')).run, 2)
  await tick()
  await m.stop(id)
  await tick()
  assert.equal(m.controls().get('resume_agent'), true)
  await assert.rejects(m.send(id, 'wrong tool'), /stopped/)
  assert.equal((await m.resume(id, 'retry')).run, 3)
  assert.equal(m.controls().get('resume_agent'), false)
})

test('stopping a follow-up preserves the pending report of the prior run', async t => {
  const { m, jobs, reports } = fixture(t)
  const { id } = m.spawn('Explorer', 'one')
  await tick()
  jobs[0].finish('first report')
  await tick()
  await m.send(id, 'two')
  await m.stop(id)
  await tick()
  m.flush()
  assert.equal(reports.length, 1)
  assert.match(reports[0].content, /first report/)
  assert.equal(reports[0].details[0].run, 1)
})
