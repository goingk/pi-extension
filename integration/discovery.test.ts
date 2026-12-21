import { test } from 'node:test'
import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { cpSync } from 'node:fs'
import { harness, home, sample } from './harness.ts'

for (let mask = 0; mask < 16; mask++) {
  const plan = !!(mask & 1),
    todo = !!(mask & 2),
    ask = !!(mask & 4),
    zh = !!(mask & 8)
  test(
    'Pi discovery ' + [plan ? 'plan' : '-', todo ? 'todo' : '-', ask ? 'ask' : '-', zh ? 'zh' : '-'].join(' / '),
    async () => {
      const dir = join(home, 'matrix' + mask)
      for (const [i, name] of ['pi-plan-mode', 'pi-todo-list', 'pi-questionnaire', 'pi-ui-zh'].entries()) {
        if (mask & (1 << i)) {
          cpSync(join('..', name), join(dir, 'extensions', name), {
            recursive: true,
            filter: (path) => !['node_modules', 'tests', 'test', 'assets'].includes(basename(path)),
          })
        }
      }
      const a = await harness([], undefined, true, dir)
      assert.equal(a.commands.has('plan'), plan)
      assert.equal(a.commands.has('todo'), todo)
      assert.equal(a.commands.has('ui-zh'), zh)
      for (const [name, on] of Object.entries({
        plan_submit: plan,
        plan_read: plan,
        todo_read: todo,
        todo_update: todo,
        todo_delegate: todo,
        ask_user_question: ask,
      }))
        assert.equal(a.tools.has(name), on, name)
      if (ask) {
        a.ctx.hasUI = false
        const result = await a.tool('ask_user_question', {
          questions: [{ question: '选择', header: '选择', options: [{ label: '甲' }, { label: '乙' }] }],
        })
        assert.equal(result.details.status, 'unavailable')
        a.ctx.hasUI = true
      }
      if (todo) {
        await a.tool('todo_update', { changes: [{ op: 'add', id: 'L1', title: '原有记录' }] })
        assert.equal((await a.tool('todo_read')).details.items[0].id, 'L1')
      }
      if (plan) {
        await a.command('plan', 'start')
        const note = (await a.fire('before_agent_start'))[0].message
        assert.equal(note.content.includes('ask_user_question'), ask)
        if (todo)
          await assert.rejects(a.tool('todo_update', { changes: [{ op: 'add', title: '越界' }] }), /只读/)
        await a.tool('plan_submit', sample)
        await a.command('plan', 'approve')
        assert.equal(a.plan()?.status, 'saved')
        assert.equal(a.messages.length, 0)
        await a.fire('session_shutdown', { reason: 'reload' })
        const b = await harness([], a.sm, true, dir)
        if (todo) assert.equal(b.sm.getBranch().filter((e) => e.customType === 'pw:todo:v1').length, 1)
        assert.equal(b.plan().approvalId, a.plan().approvalId)
        assert.equal(b.messages.length, 0)
        b.ctx.ui.confirm = async () => true
        await b.command('plan', 'implement')
        assert.deepEqual(b.errors(), [])
        assert.equal(b.plan().status, 'running')
        assert.equal(b.messages.length, 1)
        assert.equal(!!b.plan().direct, !todo)
        if (todo) {
          const out = await b.tool('todo_read', { includeHistory: true })
          assert.equal(out.details.items.length, 3)
          assert.equal(out.details.history.length, 1)
          assert.deepEqual(out.details.items[2].dependsOn, ['T1'])
          assert.equal(out.details.items[2].detail.hash, b.plan().tasks[2].detail.hash)
          assert.doesNotMatch(JSON.stringify(out), /独有标记/)
          await b.command('plan', 'implement')
          assert.equal((await b.tool('todo_read')).details.listId, out.details.listId)
          assert.equal(b.messages.length, 1)
          assert.match(
            (await b.tool('todo_read', { id: 'T3', section: 'acceptance' })).content[0].text,
            /独有标记3/,
          )
        }
        await b.fire('session_shutdown', { reason: 'quit' })
      }
      assert.deepEqual(a.errors(), [])
    },
  )
}
