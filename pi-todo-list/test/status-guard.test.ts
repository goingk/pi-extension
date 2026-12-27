import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { applyChanges, ensureTodo } from '../src/core.ts'
import { errorZh } from '../src/render.ts'
import type { TaskChange } from '../src/types.ts'

function host() {
  const sessionManager = SessionManager.inMemory(process.cwd())
  const ctx = { sessionManager }
  const pi: any = {
    appendEntry: (key: string, data: unknown) => sessionManager.appendCustomEntry(key, data),
    events: { emit() {} },
  }
  const apply = (changes: TaskChange[], version?: number) => applyChanges(pi, ctx, { version, changes })
  const { version } = apply([{ op: 'add', id: 'T', title: '原任务' }])
  return { apply, version, read: () => ensureTodo(pi, ctx) }
}

const update = { op: 'update', id: 'T', title: '新标题' }

for (const status of ['pending', 'in_progress', 'blocked']) {
  test('更新保持本步状态 ' + status, () => {
    const { apply, version, read } = host()
    const prior = status === 'pending' ? [] : [
      status === 'blocked' ? { op: 'block', id: 'T', reason: '等待' } : { op: 'start', id: 'T' },
    ]
    const result = apply([...prior, { ...update, status }], version)
    const task = read().active!.tasks[0]
    assert.equal(task.title, update.title)
    assert.equal(task.status, status)
    if (status === 'blocked') assert.equal(task.blockReason, '等待')
    const before = read()
    const noop = apply([{ op: 'update', id: 'T', status }], result.version)
    assert.equal(noop.applied[0].result, 'unchanged')
    assert.deepEqual(read(), before)
  })
}

test('按前序变更后的状态比较，冲突时回滚整批', () => {
  const { apply, version, read } = host()
  const before = read()
  assert.throws(() => apply([
    { op: 'add', id: 'X', title: '临时任务' },
    { op: 'start', id: 'T' },
    { ...update, status: 'pending' },
  ], version), (error: Error) => {
    assert.equal(error.message, 'Change 3 (T): Status mismatch: expected pending, current in_progress')
    assert.equal(errorZh(error), '第 3 项变更（T），任务状态不符，预期为待办，当前为执行中，整批未保存')
    return true
  })
  assert.deepEqual(read(), before)
})

test('非法断言一律拒绝', () => {
  const { apply, version, read } = host()
  const before = read()
  for (const status of ['completed', 'cancelled', '', 'invalid', null, 1, ['pending']]) {
    assert.throws(() => apply([{ ...update, status: status as string }], version), (error: Error) => {
      assert.match(error.message, /Invalid update status$/)
      assert.match(errorZh(error), /更新时只能核对/)
      return true
    })
    assert.deepEqual(read(), before)
  }
})

for (const status of ['completed', 'cancelled']) {
  test('旧 status 可关闭任务，断言不能绕过关闭限制 ' + status, () => {
    const { apply, read } = host()
    const { version } = apply([{ op: 'status', id: 'T', status }])
    const before = read()
    assert.equal(before.active!.tasks[0].status, status)
    for (const expected of [status, 'pending', undefined])
      assert.throws(() => apply([{ ...update, status: expected }], version), /Reopen before editing/)
    assert.deepEqual(read(), before)
  })
}

test('保留版本检查、无断言更新和旧状态迁移', () => {
  const { apply, version, read } = host()
  const guarded = { ...update, status: 'pending' }
  assert.throws(() => apply([guarded]), /Missing version/)
  assert.throws(() => apply([guarded], version - 1), /Stale version/)
  apply([update, { op: 'status', id: 'T', status: 'in_progress' }], version)
  const task = read().active!.tasks[0]
  assert.equal(task.title, update.title)
  assert.equal(task.status, 'in_progress')
})

for (const together of [false, true]) {
  test('直接依赖顺序可独立保存，去重后重复提交不增加版本' + (together ? '（同批其他操作）' : ''), () => {
    const h = host()
    const seed = h.apply([
      { op: 'add', id: 'A', title: '甲' }, { op: 'add', id: 'B', title: '乙' },
      { op: 'update', id: 'T', dependsOn: ['A', 'B'] },
    ], h.version)
    const order = { op: 'update', id: 'T', dependsOn: ['B', 'A', 'B'] }
    const updated = h.apply([order, ...(together ? [{op:'add', id:'X', title:'旁项'}] : [])], seed.version)
    assert.equal(updated.version, seed.version + 1)
    assert.equal(updated.applied[0].result, 'updated')
    assert.deepEqual(h.read().active!.tasks.find(t => t.id === 'T')!.dependsOn, ['B', 'A'])
    const copy = h.apply([order], updated.version)
    assert.equal(copy.version, updated.version)
    assert.equal(copy.applied[0].result, 'unchanged')
    const before = h.read()
    assert.throws(() => h.apply([{ ...order, dependsOn: ['A','B'] }, { ...update, status:'blocked' }], updated.version), /Status mismatch/)
    assert.deepEqual(h.read(), before)
  })
}
