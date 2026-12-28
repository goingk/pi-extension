import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { applyChanges, ensureTodo, STATE_KEY } from '../src/core.ts'
import { todoCommand } from '../src/menu.ts'
import type { TaskChange } from '../src/types.ts'

function host() {
  const sm = SessionManager.inMemory(process.cwd())
  const notes: string[] = []
  const ctx: any = {
    sessionManager: sm, hasUI: true,
    ui: { notify: (text: string) => notes.push(text) },
  }
  const pi: any = {
    appendEntry: (key: string, data: unknown) => ctx.sessionManager.appendCustomEntry(key, data),
    events: { emit() {} },
  }
  const read = () => ensureTodo(pi, ctx)
  const apply = (...changes: TaskChange[]) => applyChanges(pi, ctx, { version: read().version, changes })
  apply({ op: 'add', id: 'T1', title: '原任务' })
  const run = (command: string, choices: string[] = []) => {
    ctx.ui.select = async (_title: string, options: string[]) => {
      const next = choices.shift()
      return next && options.find(option => option.includes(next))
    }
    return todoCommand(pi, ctx, command)
  }
  const stale = () => assert.match(notes.join('\n'), /已变化.*未保存/)
  return { pi, sm, ctx, apply, read, run, stale, notes }
}

for (const command of ['archive', 'clear', 'history']) {
  test(command + ' 确认时切换活动清单，不能归档、清空或覆盖新清单', async () => {
    const { ctx, apply, read, run, stale } = host()
    if (command === 'history')
      apply({ op: 'archive' }, { op: 'add', id: 'T1', title: '当前清单' })
    let expected: ReturnType<typeof read> | undefined
    ctx.ui.confirm = async () => {
      apply({ op: 'archive' }, { op: 'add', id: 'T1', title: '切换后的清单' })
      expected = read()
      return true
    }
    await run(command, ['1.', '恢复为当前清单'])
    stale()
    assert.deepEqual(read(), expected)
  })
}

test('选择清单或任务期间切换分支，版本和清单编号相同也不能操作另一项 T1', async () => {
  const { pi, sm, ctx, apply, read, stale, notes } = host()
  const root = sm.getLeafId()!
  const replace = (title: string) => apply({ op: 'remove', id: 'T1' }, { op: 'add', id: 'T1', title })
  replace('分支甲')
  const left = sm.getLeafId()!
  const first = read()
  sm.branch(root)
  replace('分支乙')
  const right = sm.getLeafId()!
  const second = read()
  assert.equal(first.version, second.version)
  assert.equal(first.active!.listId, second.active!.listId)
  assert.notEqual(first.active!.tasks[0].workId, second.active!.tasks[0].workId)
  for (const [command, steps, switchAt] of [
    ['menu', ['清空当前清单'], 0],
    ['done', ['分支甲'], 0],
    ['show', ['分支甲', '开始执行'], 0],
    ['show', ['分支甲', '开始执行'], 1],
  ] as const) {
    sm.branch(left)
    notes.length = 0
    let i = 0
    ctx.ui.confirm = async () => true
    ctx.ui.select = async (_title: string, options: string[]) => {
      const choice = steps[i]
      if (i++ === switchAt) sm.branch(right)
      return choice && options.find(option => option.includes(choice))
    }
    await todoCommand(pi, ctx, command)
    stale()
    assert.deepEqual(read(), second)
    assert.equal(sm.getLeafId(), right)
  }
})

for (const action of ['移除任务', '取消任务', '添加子任务', '标记阻塞', '编辑标题', '追加详情条目', '更新完成结果', '新任务标题']) {
  test(action + ' 等待输入或确认期间发生其他待办写入，旧操作不合并', async () => {
    const { ctx, apply, read, run, stale } = host()
    if (action === '更新完成结果') apply({ op: 'complete', id: 'T1', evidence: '原结果' })
    let expected: ReturnType<typeof read> | undefined
    const compete = () => {
      if (expected) return
      apply({ op: 'add', id: 'T2', title: '刚刚添加' })
      expected = read()
    }
    ctx.ui.input = async () => { compete(); return '不应写入' }
    ctx.ui.confirm = async () => { compete(); return true }
    await run(action === '新任务标题' ? 'add' : 'show', ['原任务', action, '必须遵守'])
    stale()
    assert.deepEqual(read(), expected)
  })
}

test('空清单等待输入时切换会话，不能在另一空会话提交', async () => {
  const { ctx, run, stale } = host()
  ctx.sessionManager = SessionManager.inMemory(process.cwd())
  const target = SessionManager.inMemory(process.cwd())
  ctx.ui.input = async () => {
    ctx.sessionManager = target
    return '不应添加'
  }
  await run('add')
  stale()
  assert.equal(target.getBranch().length, 0)
})

test('无关消息不使菜单失效，子菜单每次成功写入后可继续操作', async () => {
  const { sm, ctx, run, read } = host()
  const before = read()
  ctx.ui.input = async () => {
    sm.appendCustomEntry('unrelated', {})
    return '等待确认'
  }
  await run('show', ['原任务', '标记阻塞', '解除阻塞', '开始执行'])
  assert.equal(read().version, before.version + 3)
  assert.equal(read().active!.tasks[0].status, 'in_progress')
})

test('历史清单和详情不展示旧版本字段，主清单仍展示当前状态版本', async () => {
  const { sm, ctx, pi, read } = host()
  const state = read()
  const list = state.active!
  const legacy = { ...list, version: 111, planRevision: 222, listId: 'older', source: 'plan' }
  list.tasks[0].detail = {
    revision: 333, hash: 'a'.repeat(64), counts: { constraints: 1, suggestions: 0, acceptance: 0 }, refs: [],
  }
  sm.appendCustomEntry(STATE_KEY, { pw: 1, owner: sm.getSessionId(), value: { ...state, history: [legacy] } })
  const screens: string[] = []
  const choices = ['1.', '查看任务摘要', '返回', '原任务', '查看任务详情', '折叠查看', '返回']
  ctx.ui.select = async (title: string, options: string[]) => {
    screens.push(title, ...options)
    const choice = choices.shift()
    return choice && options.find(option => option.includes(choice))
  }
  await todoCommand(pi, ctx, 'history')
  await todoCommand(pi, ctx, 'show')
  const output = screens.join('\n')
  assert.match(output, /历史清单 · /)
  assert.match(output, /详情索引（折叠）/)
  assert.match(output, /待办 · .* · v1 · 完成/)
  assert.doesNotMatch(output, /v(?:111|222|333|undefined)/)
})
