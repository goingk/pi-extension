import assert from 'node:assert/strict'
import test from 'node:test'
import { runRpcQuestionnaire, type DialogUI } from '../src/rpc.ts'

const single = { header: '方案', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }], multiSelect: false }
const multi = { ...single, header: '功能', question: '需要哪些？', multiSelect: true }

function dialogs(...steps: (string | undefined)[]) {
  const calls: { title: string; options?: string[] }[] = []
  const ui: DialogUI = {
    async select(title, options) { calls.push({ title, options }); return steps.shift() },
    async input(title) { calls.push({ title }); return steps.shift() },
  }
  return { calls, ui }
}

test('多选错号和混合输入留在原题，支持全角编号、去重和纯数字自定义', async () => {
  const { ui, calls } = dialogs('1,3', '2,错号', '0', '２、１，２；甲', '; 123', '提交回答')
  const result = await runRpcQuestionnaire(ui, [multi, { ...multi, question: '再选？' }])
  assert.deepEqual(result.details.answers.map(a => a.answer), [['乙', '甲'], ['123']])
  for (const call of calls.slice(1, 4)) assert.match(call.title, /^请输入 1 至 2/)
  assert.equal(calls.length, 6)
})

test('单选按显示编号进入自定义，越界编号不能意外成为回答', async () => {
  const { ui, calls } = dialogs('8', '3', '补充', '提交回答')
  const result = await runRpcQuestionnaire(ui, [single])
  assert.match(calls[1].title, /编号无效/)
  assert.equal(result.details.answers[0].answer, '补充')
})

test('宿主返回纯数字标签时保留原值', async () => {
  const { ui } = dialogs('2024', '提交回答')
  const result = await runRpcQuestionnaire(ui, [{ ...single, options: [{ label: '2023' }, { label: '2024' }] }])
  assert.equal(result.details.answers[0].answer, '2024')
})

test('全部跳过时允许回改或仅提交备注，不提交空问卷', async () => {
  const { ui, calls } = dialogs('', '全局备注', '暂缓', '提交回答')
  const result = await runRpcQuestionnaire(ui, [multi])
  assert.ok(!calls[1].options?.includes('提交回答'))
  assert.deepEqual(result.details.answers, [])
  assert.deepEqual(result.details.unanswered, [0])
  assert.equal(result.details.globalNote, '暂缓')
})

test('审阅改单题保留备注，跳过清空回答，关闭修改不覆盖旧值', async () => {
  const { ui, calls } = dialogs('1', '', '备注 · 第 1 题', '待定', '修改 · 第 1 题', '暂不回答',
    '修改 · 第 2 题', '2', '修改 · 第 2 题', undefined, '提交回答')
  const result = await runRpcQuestionnaire(ui, [single, multi])
  assert.match(calls[6].title, /未回答（待定）/)
  assert.match(calls[9].title, /关闭保留原回答/)
  assert.deepEqual(result.details.answers, [{ questionIndex: 1, question: multi.question, answer: ['乙'] }])
  assert.deepEqual(result.details.unansweredNotes, { 0: '待定' })
})

test('重试中关闭或审阅取消都丢弃草稿', async () => {
  for (const input of [['1', '3', undefined], ['1', '1', '取消问卷']]) {
    const result = await runRpcQuestionnaire(dialogs(...input).ui, [single, multi])
    assert.equal(result.reason, 'cancelled')
    assert.deepEqual(result.details.answers, [])
  }
})
