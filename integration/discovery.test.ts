import { test } from 'node:test'
import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { cpSync } from 'node:fs'
import { harness, home, sample } from './harness.ts'

function launches(app) {
  assert.deepEqual(app.messages, [])
  return app.sm.getBranch().filter((e) => e.customType === 'pw:plan:action:v2')
}

const plugins = ['pi-plan-mode', 'pi-todo-list', 'pi-questionnaire', 'pi-ui-zh', 'pi-subagents']
for (let mask = 0; mask < 2 ** plugins.length; mask++) {
  const enabled = plugins.map((_, i) => !!(mask & (1 << i)))
  const [plan, todo, ask, zh, agents] = enabled
  test(
    'Pi discovery ' +
      ['plan', 'todo', 'ask', 'zh', 'agents'].map((name, i) => (enabled[i] ? name : '-')).join(' / '),
    async (t) => {
      const dir = join(home, 'matrix' + mask)
      for (const [i, name] of plugins.entries()) {
        if (enabled[i]) {
          cpSync(join('..', name), join(dir, 'extensions', name), {
            recursive: true,
            filter: (path) => !['node_modules', 'tests', 'test', 'assets'].includes(basename(path)),
          })
        }
      }
      const a = await harness([], undefined, true, dir)
      let active = a
      t.after(async () => {
        await active.fire('session_shutdown', { reason: 'quit' })
      })
      assert.equal(a.commands.has('plan'), plan)
      assert.equal(a.commands.has('todo'), todo)
      assert.equal(a.commands.has('ui-zh'), zh)
      assert.equal(a.commands.has('agents'), agents)
      for (const [name, on] of Object.entries({
        plan_submit: false,
        plan_write: plan,
        plan_edit: false,
        plan_read: plan,
        ask_user_question: ask,
        spawn_agent: agents,
        list_agents: agents,
        wait_agent: agents,
        followup_agent: agents,
        send_message: false,
        stop_agent: agents,
        resume_agent: agents,
      }))
        assert.equal(a.tools.has(name), on, name)
      assert.deepEqual(
        [...a.tools.keys()].filter(name => name.startsWith('todo_')).sort(),
        todo ? ['todo_create', 'todo_edit', 'todo_get', 'todo_list', 'todo_status'] : [],
      )
      for (const { definition } of a.tools.values()) {
        assert.equal(definition.promptSnippet, undefined, definition.name)
        assert.equal(definition.promptGuidelines, undefined, definition.name)
        assert.doesNotMatch(definition.description + JSON.stringify(definition.parameters), /[一-龥]/)
      }
      if (agents) assert.deepEqual((await a.tool('list_agents')).details.tasks, [])
      if (ask) {
        a.ctx.hasUI = false
        const result = await a.tool('ask_user_question', {
          questions: [{ question: '选择', header: '选择', options: [{ label: '甲' }, { label: '乙' }] }],
        })
        assert.equal(result.details.status, 'unavailable')
        assert.match(result.content[0].text, /No answers or consent/)
        const theme = { fg: (_, text) => text }
        const ui = a.tools.get('ask_user_question').definition.renderResult(result, {}, theme, {})
        assert.match(ui.render(100).join(' '), /无法交互.*未提交回答/)
        a.ctx.hasUI = true
      }
      if (todo) {
        const update = await a.tool('todo_create', { tasks: [{ id: 'L1', title: '原有记录' }] })
        assert.equal(JSON.parse(update.content[0].text).applied[0].id, 'L1')
        const ui = a.tools.get('todo_create').definition.renderResult(update, {}, {}, {})
        assert.match(ui.render(120).join(' '), /已应用 1 项变更.*新增 L1/)
        assert.equal((await a.tool('todo_list')).details.items[0].id, 'L1')
      }
      if (plan) {
        await a.command('plan', 'start')
        const note = (await a.fire('before_agent_start'))[0].message
        assert.doesNotMatch(note.content, /ask_user_question|todo_|spawn_agent|Explorer/)
        if (todo) {
          for (const [name, args] of [
            ['todo_list', {}],
            ['todo_get', { id: 'L1' }],
            ['todo_status', { id: 'L1', status: 'completed' }],
            ['todo_create', { tasks: [{ title: '越界' }] }],
            ['todo_edit', { version: 1, changes: [{ op: 'remove', id: 'L1' }] }],
          ]) await assert.rejects(a.tool(name, args), /Tool denied during planning/)
        }
        await a.tool('plan_write', sample)
        await a.command('plan', 'approve')
        assert.equal(a.plan()?.status, 'saved')
        assert.equal(launches(a).length, 0)
        await a.fire('session_shutdown', { reason: 'reload' })
        const b = await harness([], a.sm, true, dir)
        active = b
        if (todo) assert.equal(b.sm.getBranch().filter((e) => e.customType === 'pw:todo:v1').length, 1)
        assert.equal(b.plan().body, sample.body)
        assert.equal(b.plan().approvalId, a.plan().approvalId)
        assert.equal(launches(b).length, 0)
        b.ctx.ui.confirm = async () => true
        await b.command('plan', 'implement')
        assert.deepEqual(b.errors(), [])
        assert.equal(b.plan().status, 'running')
        assert.equal(launches(b).length, 1)
        const [action] = launches(b)
        assert.equal(action.content, 'Start approved plan v1.')
        assert.equal(action.display, true)
        assert.match(action.details.label, /开始执行已批准的方案/)
        if (todo) {
          const out = await b.tool('todo_list')
          assert.deepEqual(
            out.details.items.map((t) => t.id),
            ['L1'],
          )
          assert.equal(out.details.history, undefined)
          const model = JSON.parse(out.content[0].text)
          assert.deepEqual(model.items.map((task) => task.title), ['原有记录'])
          assert.equal(model.history, undefined)
        }
        await b.command('plan', 'implement')
        assert.equal(launches(b).length, 1)
        await b.command('plan', 'exit')
        assert.equal(b.plan().status, 'archived')
        await assert.rejects(b.tool('plan_read'), /Tool unavailable in this phase/)
        assert.match(b.notices.at(-1).text, /当前阶段不可用/)
        assert.deepEqual(await b.fire('tool_call', { toolName: 'write' }), [])
      }
    },
  )
}
