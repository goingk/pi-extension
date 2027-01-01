import { test } from 'node:test'
import assert from 'node:assert/strict'
import { visibleWidth } from '@earendil-works/pi-tui'
import { runTuiQuestionnaire } from '../src/tui.ts'

function survey(count = 2, long = false) {
  const terminal = { rows: 24, columns: 36 }
  const plain = (s: string) => s
  const theme = { fg: (_, s) => s, bg: (_, s) => s, bold: plain }
  const questions = Array.from({ length: count }, (_, i) => ({
    header: '较长的题目标题' + (i + 1),
    question: long ? '长问题'.repeat(25) + '结尾' + (i + 1) : '怎么选？',
    options: [{ label: '甲' }, { label: '乙' }],
    multiSelect: i === 1,
  }))
  let view
  let settled = false
  const result = runTuiQuestionnaire({
    custom(factory) {
      return new Promise(resolve => {
        view = factory({ terminal, requestRender() {} }, theme, {}, outcome => {
          settled = true
          resolve(outcome)
        })
      })
    },
  }, questions)
  const key = (...keys: string[]) => keys.forEach(k => view.handleInput(k))
  const screen = () => {
    const lines = view.render(terminal.columns)
    assert.ok(lines.every(line => visibleWidth(line) <= terminal.columns))
    return lines.join('\n')
  }
  return { result, terminal, key, screen, done: () => settled }
}

test('数字键按题型选择，审阅按题号返回且不会提交', async () => {
  const { result, key, screen, done } = survey()
  key('2', '1', '2', '1', '\t')
  assert.match(screen(), /审阅并提交/)
  assert.equal(done(), false)
  key('1')
  assert.match(screen(), /✓ 2. 乙/)
  key('1', '\t')
  assert.equal(done(), false)
  key('\r')
  assert.deepEqual((await result).details.answers.map(a => a.answer), ['甲', ['乙']])
})

test('审阅去重，回改时退格只清空本题回答并保留备注', async () => {
  const { result, key, screen } = survey()
  key('n', 'a', '\r', '1', '2', '\x1b[B', '\r', '乙', '\r')
  assert.equal(screen().split('乙').length, 2)
  key('1', '\x7f', '\t', '\t', '\r')
  const { details } = await result
  assert.deepEqual(details.answers.map(a => a.answer), [['乙']])
  assert.deepEqual(details.unansweredNotes, { 0: 'a' })
})

test('长审阅可以翻页和调整高度，始终保留提交操作', async () => {
  const { result, key, screen, terminal } = survey(4, true)
  key('1', '\t', '2', '1')
  const first = screen()
  assert.match(first, /PgUp\/PgDn/)
  assert.ok(first.split('\n').length <= terminal.rows)
  for (let i = 0; i < 12; i++) key('\x1b[6~')
  assert.match(screen(), /结尾4/)
  assert.match(screen(), /提交回答/)
  terminal.rows = 120
  assert.doesNotMatch(screen(), /PgUp\/PgDn/)
  assert.match(screen(), /未答 1 题/)
  key('\r')
  assert.deepEqual((await result).details.unanswered, [1])
})

test('取消不携带单题备注、答案或全局备注', async () => {
  for (const exit of [['\x1b'], ['\x1b[B', '\r']]) {
    const { result, key, screen } = survey(1)
    key('n', 'a', '\r', '1', 'n', 'b', '\r')
    assert.match(screen(), /全局备注：b/)
    key(...exit)
    assert.deepEqual((await result).details, { status: 'cancelled', answers: [], unanswered: [0], cancelled: true })
  }
})
