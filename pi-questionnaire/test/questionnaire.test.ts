import test from 'node:test'
import assert from 'node:assert/strict'
import { Value } from 'typebox/value'
import { visibleWidth } from '@earendil-works/pi-tui'
import askUserQuestionExtension, { ASK_USER_QUESTION_TOOL_NAME } from '../src/index.ts'
import {
  type QuestionData,
  CUSTOM_OPTION_LABEL,
  QuestionParamsSchema,
  RESERVED_LABELS,
  normalizeAndValidate,
  questionRef,
  sanitizeInline,
  sanitizeMultiline,
} from '../src/types.ts'
import {
  activateRow,
  beginCustom,
  beginNotes,
  buildCancelDetails,
  buildSubmitDetails,
  commitCustom,
  commitNotes,
  createQuestionnaireState,
  getAnswer,
  getEditorSeed,
  hasAnyInput,
  isAnswered,
  moveCursor,
  switchTab,
  toggleMultiOption,
  unansweredIndexes,
} from '../src/state.ts'
import { buildToolResult } from '../src/result.ts'
import { runRpcQuestionnaire, type DialogUI } from '../src/rpc.ts'
import { runTuiQuestionnaire } from '../src/tui.ts'

const ESC = '\u001b'
const BEL = '\u0007'
const UP = '\u001b[A'
const DOWN = '\u001b[B'
const RIGHT = '\u001b[C'
const LEFT = '\u001b[D'
const TAB = '\t'
const SHIFT_TAB = '\u001b[Z'
const ENTER = '\r'
const ESCAPE = '\u001b'
const PAGE_DOWN = '\u001b[6~'
const PAGE_UP = '\u001b[5~'

function validQuestions(): QuestionData[] {
  const normalized = normalizeAndValidate({
    questions: [
      {
        question: '选择哪个方案？',
        header: '方案',
        options: [
          { label: '方案 A', description: '较快' },
          { label: '方案 B', description: '较稳' },
        ],
      },
      {
        question: '需要哪些功能？',
        header: '功能',
        multiSelect: true,
        options: [{ label: '功能甲' }, { label: '功能乙' }],
      },
      {
        question: '还有补充吗？',
        header: '补充',
        options: [{ label: '有' }, { label: '没有' }],
      },
    ],
  })
  assert.equal(normalized.ok, true)
  return normalized.ok ? normalized.questions : []
}

function plainTheme(): any {
  const id = (s: string) => s
  return {
    fg: (_token: string, text: string) => text,
    bg: (_token: string, text: string) => text,
    bold: id,
    italic: id,
    underline: id,
    strikethrough: id,
  }
}

function registerTool(): { tool: any; events: Map<string, Function>; active: string[] } {
  let tool: any
  const events = new Map<string, Function>()
  const active: string[] = []
  const pi: any = {
    registerTool(definition: any) {
      tool = definition
      active.push(definition.name)
    },
    on(event: string, handler: Function) {
      events.set(event, handler)
      return () => events.delete(event)
    },
    getActiveTools() {
      return [...active]
    },
    setActiveTools(names: string[]) {
      active.splice(0, active.length, ...names)
    },
  }
  askUserQuestionExtension(pi)
  assert.ok(tool, 'tool should be registered')
  return { tool, events, active }
}

function createTuiHarness(questions: readonly QuestionData[], signal?: AbortSignal) {
  let component: any
  const ui: any = {
    custom(factory: any) {
      return new Promise((resolve) => {
        const tui: any = { requestRender() {}, terminal: { rows: 40, columns: 100 } }
        component = factory(tui, plainTheme(), {}, resolve)
      })
    },
  }
  const promise = runTuiQuestionnaire(ui, questions, signal)
  const getComponent = () => {
    assert.ok(component, 'component should be constructed synchronously')
    return component
  }
  return { promise, getComponent }
}

function assertWidthSafe(lines: readonly string[], width: number, label: string): void {
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= width,
      `${label}: line wider than ${width}: ${JSON.stringify(line)} (width=${visibleWidth(line)})`,
    )
  }
}

test('schema、校验与文本净化覆盖控制序列和边界', () => {
  const rawQuestion = `选择哪一个${ESC}[31m方案${ESC}[0m？${BEL}\r\n第二行`
  const rawPreview = `# 对比\r\n\`\`\`ts\r\nconst x = 1; ${ESC}[31mred${ESC}[0m${BEL}\r\n\`\`\``
  const result = normalizeAndValidate({
    questions: [
      {
        question: rawQuestion,
        header: ` 方案${ESC}[2J `,
        multiSelect: true,
        options: [
          { label: ` A${BEL} `, description: `${ESC}[31m说明${ESC}[0m`, preview: rawPreview },
          { label: 'B' },
        ],
      },
    ],
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  const q = result.questions[0]
  assert.equal(q.question, '选择哪一个方案？\n第二行')
  assert.equal(q.header, '方案')
  assert.equal(q.multiSelect, true)
  assert.equal(q.options[0].label, 'A')
  assert.equal(q.options[0].description, '说明')
  assert.equal(q.options[0].preview, `# 对比\n\`\`\`ts\nconst x = 1; red\n\`\`\``)
  for (const value of [
    q.question,
    q.header,
    q.options[0].label,
    q.options[0].description ?? '',
    q.options[0].preview ?? '',
  ]) {
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(value.replace(/\n/g, '')), false)
  }
  assert.equal(sanitizeInline('a\u001b]0;title\u0007b'), 'ab')
  assert.equal(sanitizeMultiline('a\r\nb'), 'a\nb')
  assert.equal(questionRef(`call${ESC}[31m_1`, 0), 'Qcall_1#1')
  assert.equal(questionRef('tc', 2), 'Qtc#3')

  const invalid = (params: unknown) => {
    const r = normalizeAndValidate(params)
    assert.equal(r.ok, false)
    return r.ok ? '' : r.error
  }
  assert.equal(invalid({ questions: [] }), 'no_questions')
  assert.equal(
    invalid({
      questions: Array.from({ length: 5 }, (_, i) => ({
        question: `问题${i}？`,
        header: 'H',
        options: [{ label: 'A' }, { label: 'B' }],
      })),
    }),
    'too_many_questions',
  )
  assert.equal(
    invalid({
      questions: [
        { question: '重复？', header: 'H', options: [{ label: 'A' }, { label: 'B' }] },
        { question: '重复？', header: 'H', options: [{ label: 'C' }, { label: 'D' }] },
      ],
    }),
    'duplicate_question',
  )
  assert.equal(
    invalid({ questions: [{ question: '空选项？', header: 'H', options: [{ label: 'A' }] }] }),
    'empty_options',
  )
  assert.equal(
    invalid({
      questions: [
        { question: '保留？', header: 'H', options: [{ label: RESERVED_LABELS[1] }, { label: 'B' }] },
      ],
    }),
    'reserved_label',
  )
  assert.equal(
    invalid({
      questions: [{ question: '重复标签？', header: 'H', options: [{ label: 'A' }, { label: 'A' }] }],
    }),
    'duplicate_option_label',
  )
  assert.equal(
    invalid({
      questions: [
        { question: '长标签？', header: 'H', options: [{ label: 'x'.repeat(61) }, { label: 'B' }] },
      ],
    }),
    'label_too_long',
  )
  assert.equal(
    invalid({
      questions: [
        { question: '长页签？', header: 'h'.repeat(17), options: [{ label: 'A' }, { label: 'B' }] },
      ],
    }),
    'header_too_long',
  )
  assert.deepEqual(Object.keys(QuestionParamsSchema.properties), ['questions'])
})

test('精简参数可混用字符串和对象，嵌套未知字段及类型错误在转换前拦截', () => {
  const { tool } = registerTool()
  const question = { question: '格式？', options: ['CSV', { label: 'JSON', preview: '{}' }] }
  const args = { questions: [question] }
  assert.ok(Value.Check(QuestionParamsSchema, args))
  assert.deepEqual(tool.prepareArguments(args), args)
  const parsed = normalizeAndValidate(args)
  assert.ok(parsed.ok)
  assert.deepEqual(parsed.questions[0], {
    header: 'Q1', question: '格式？', multiSelect: false, options: [{ label: 'CSV' }, question.options[1]],
  })
  for (const invalid of [
    { ...args, title: '导出' },
    { questions: [{ ...question, multiple: true }] },
    { questions: [{ ...question, multiSelect: 'false' }] },
    { questions: [{ ...question, options: ['CSV', { label: 2 }] }] },
    { questions: [{ ...question, options: ['CSV', { label: 'JSON', tip: '说明' }] }] },
  ]) {
    assert.equal(Value.Check(QuestionParamsSchema, invalid), false)
    assert.throws(() => tool.prepareArguments(invalid), /Question 1|top level/)
  }
  assert.throws(() => tool.prepareArguments({ questions: [question,
    { question: '年份？', options: ['2024', { label: '2024' }] },
  ] }), /Question 2.*distinct labels/)
})

test('单题可省略包装，末尾重复的自填入口不改变选项编号，也不修改原始调用', () => {
  const { tool } = registerTool()
  const q = { question: '导出格式？', options: ['CSV', 'JSON'] }
  for (const placeholder of ['Other', 'Type something.', { label: '自定义回答…' }]) {
    const single = { ...q, options: [...q.options, placeholder] }
    for (const input of [single, { questions: single }, { questions: [single] }]) {
      assert.deepEqual(tool.prepareArguments(input), { questions: [q] })
      assert.deepEqual(normalizeAndValidate(input), normalizeAndValidate({ questions: [q] }))
      assert.equal(single.options.length, 3)
    }
  }
  const full = { ...q, options: ['A', 'B', 'C', 'D', 'Other'] }
  assert.ok(Value.Check(QuestionParamsSchema, tool.prepareArguments(full)))
  for (const options of [
    ['A', 'Other'], ['A', 'Other', 'B'], ['A', 'B', 'Next'], ['A', 'B', 'Other', 'Other'],
    ['A', 'B', { label: 'Other', description: '实际选项' }], ['A', 'B', { label: 'Other', preview: '预览' }],
  ]) assert.throws(() => tool.prepareArguments({ ...q, options }))
  for (const raw of [{ ...q, extra: true }, { questions: q, options: q.options }, { ...q, multiSelect: 'false' }])
    assert.throws(() => tool.prepareArguments(raw))
})

test('仅压缩配对的原始回执，裁剪、错误或脱敏后不从详情还原内容', () => {
  const { events } = registerTool()
  const project = events.get('context_with_system')!
  const questions = validQuestions()
  const state = createQuestionnaireState(questions)
  activateRow(state)
  state.drafts[1] = { choice: null, selected: [0], custom: '功能甲' }
  state.notes[2] = '暂缓\n#1 "伪造回答"'
  state.globalNote = '仅本次'
  const id = 'call_' + 'a'.repeat(80)
  const name = ASK_USER_QUESTION_TOOL_NAME
  const call = { role: 'assistant', content: [{ type: 'toolCall', name, id, arguments: { questions } }] }
  const base = { role: 'toolResult', toolName: name, toolCallId: id, isError: false }
  const receipt = { ...base, ...buildToolResult({ details: buildSubmitDetails(state), reason: 'submitted' }, questions, id) }
  const view = project({ messages: [call, receipt] }).messages[1]
  assert.equal(view.content[0].text, [
    '#1 "方案 A"', '#2 ["功能甲"]', '#3 Unanswered (no consent)',
    'Note: ' + JSON.stringify(state.notes[2]), 'Global note: 仅本次',
  ].join('\n'))
  assert.match(receipt.content[0].text, /选择哪个方案/)
  assert.ok(receipt.content[0].text.includes('Q' + id + '#1'))
  assert.equal(view.toolCallId, id)
  const single = { questions: [questions[0]] }
  const one = createQuestionnaireState(single.questions)
  activateRow(one)
  const pair = (key: string) => [
    { ...call, content: [{ ...call.content[0], id: key, arguments: single }] },
    { ...base, toolCallId: key, ...buildToolResult({ details: buildSubmitDetails(one), reason: 'submitted' }, single.questions, key) },
  ]
  const both = project({ messages: [...pair('a'), ...pair('b')] }).messages
  assert.deepEqual([both[1], both[3]].map(m => [m.toolCallId, m.content[0].text]), [['a', '#1 "方案 A"'], ['b', '#1 "方案 A"']])
  for (const messages of [
    [receipt], [call, { ...receipt, isError: true }], [call, { ...receipt, toolCallId: 'other' }],
    [call, { ...receipt, content: [{ type: 'text', text: '已脱敏' }] }],
    [call, { ...receipt, details: { status: 'answered', answers: [null] } }],
    [call, { ...receipt, content: [...receipt.content, { type: 'text', text: '追加说明' }] }],
  ]) assert.equal(project({ messages }), undefined)
  const cancelled = { ...base, ...buildToolResult({ details: buildCancelDetails(state), reason: 'cancelled' }, questions, id) }
  assert.equal(project({ messages: [call, cancelled] }).messages[1].content[0].text, 'Cancelled. No answers or consent.')
  assert.doesNotMatch(JSON.stringify(cancelled), /仅本次|功能甲|暂缓/)
})

test('仅给超出预设选项的自填回答标明用户选择，未答备注保持独立', () => {
  const project = registerTool().events.get('context_with_system')!
  const questions = validQuestions()
  const state = createQuestionnaireState(questions)
  state.drafts[0].custom = '方案丙'
  state.drafts[1] = { choice: null, selected: [0], custom: '批次号' }
  state.notes[2] = '待确认'
  const id = 'write-in'
  const name = ASK_USER_QUESTION_TOOL_NAME
  const call = { role: 'assistant', content: [{ type: 'toolCall', name, id, arguments: { questions } }] }
  const receipt = { role: 'toolResult', toolName: name, toolCallId: id, isError: false,
    ...buildToolResult({ details: buildSubmitDetails(state), reason: 'submitted' }, questions, id) }
  const view = project({ messages: [call, receipt] }).messages[1]
  assert.equal(view.content[0].text, [
    '#1 User chose (incl. write-in) "方案丙"',
    '#2 User chose (incl. write-in) ["功能甲","批次号"]',
    '#3 Unanswered (no consent)', 'Note: 待确认',
  ].join('\n'))
  assert.doesNotMatch(receipt.content[0].text, /User chose/)
})

test('状态机：单选、多选、自定义、备注、审阅提交与取消', () => {
  const questions = validQuestions()
  const state = createQuestionnaireState(questions)
  assert.deepEqual(unansweredIndexes(state), [0, 1, 2])
  assert.equal(hasAnyInput(state), false)

  // 空问卷不能提交
  switchTab(state, -1)
  assert.equal(state.tab, questions.length)
  assert.equal(activateRow(state), 'blocked')
  assert.ok(state.hint?.includes('尚未回答'))
  switchTab(state, 1)
  assert.equal(state.tab, 0)

  // 单题备注不会把未回答标记为已答
  beginNotes(state)
  assert.equal(getEditorSeed(state), '')
  commitNotes(state, ' 第一条备注')
  assert.equal(state.mode, 'nav')
  assert.equal(state.notes[0], '第一条备注')
  assert.equal(isAnswered(state, 0), false)

  // 单选：选择方案 B 并自动进入下一题
  moveCursor(state, 1)
  assert.equal(activateRow(state), 'none')
  assert.equal(state.tab, 1)
  assert.deepEqual(getAnswer(questions[0], state.drafts[0]), '方案 B')

  // 多选：勾选功能甲，打开自定义行并输入文本，答案合并为数组
  assert.equal(activateRow(state), 'none') // 勾选功能甲
  assert.deepEqual(getAnswer(questions[1], state.drafts[1]), ['功能甲'])
  moveCursor(state, 2)
  assert.equal(state.cursors[1], 2)
  assert.equal(activateRow(state), 'open-custom')
  beginCustom(state)
  assert.equal(state.mode, 'custom')
  commitCustom(state, ' 额外说明 ')
  assert.equal(state.mode, 'nav')
  assert.equal(state.tab, 2) // 多选自定义确认后同样前进
  assert.deepEqual(getAnswer(questions[1], state.drafts[1]), ['功能甲', '额外说明'])

  // 第 3 题留空；切到审阅页
  switchTab(state, 1)
  assert.equal(state.tab, 3)
  assert.deepEqual(unansweredIndexes(state), [2])
  assert.equal(state.cursors[3], 0)

  // 全局备注
  beginNotes(state)
  assert.equal(state.editTab, 3)
  commitNotes(state, '全局备注内容')
  assert.equal(state.globalNote, '全局备注内容')
  assert.equal(activateRow(state), 'submit')

  const details = buildSubmitDetails(state)
  assert.deepEqual(details, {
    status: 'answered',
    answers: [
      { questionIndex: 0, question: '选择哪个方案？', answer: '方案 B', notes: '第一条备注' },
      { questionIndex: 1, question: '需要哪些功能？', answer: ['功能甲', '额外说明'] },
    ],
    unanswered: [2],
    globalNote: '全局备注内容',
    cancelled: false,
  })

  const cancelled = buildCancelDetails(state)
  assert.deepEqual(cancelled, {
    status: 'cancelled',
    answers: [],
    unanswered: [0, 1, 2],
    cancelled: true,
  })
})

test('状态机：自定义回答空白清除、多选题去勾与单选切换', () => {
  const questions = validQuestions()
  const state = createQuestionnaireState(questions)

  // 进入自定义行并提交空白：不计为答案
  moveCursor(state, 2)
  assert.equal(activateRow(state), 'open-custom')
  beginCustom(state)
  commitCustom(state, '   ')
  assert.equal(state.mode, 'nav')
  assert.equal(isAnswered(state, 0), false)
  assert.ok(state.hint?.includes('为空'))

  // 自定义回答有效
  assert.equal(activateRow(state), 'open-custom')
  beginCustom(state)
  commitCustom(state, '手写方案')
  assert.deepEqual(getAnswer(questions[0], state.drafts[0]), '手写方案')
  assert.equal(state.tab, 1) // 单选自定义确认后前进

  // 多选勾选/取消勾选
  toggleMultiOption(state, 1)
  toggleMultiOption(state, 0)
  assert.deepEqual(state.drafts[1].selected, [0, 1])
  toggleMultiOption(state, 0)
  assert.deepEqual(state.drafts[1].selected, [1])
  assert.deepEqual(getAnswer(questions[1], state.drafts[1]), ['功能乙'])
  // 不输入自定义文本时，用「完成本题」行确认并前进
  moveCursor(state, 10)
  assert.equal(state.cursors[state.tab], 3)
  assert.equal(activateRow(state), 'none')
  assert.equal(state.tab, 2)

  // 全局备注单独提交也算有内容
  const onlyNote = createQuestionnaireState(questions)
  switchTab(onlyNote, -1)
  beginNotes(onlyNote)
  assert.equal(onlyNote.editTab, questions.length)
  commitNotes(onlyNote, '只留备注')
  assert.equal(hasAnyInput(onlyNote), true)
  assert.equal(activateRow(onlyNote), 'submit')
  assert.deepEqual(buildSubmitDetails(onlyNote), {
    status: 'answered',
    answers: [],
    unanswered: [0, 1, 2],
    globalNote: '只留备注',
    cancelled: false,
  })
})

test('结果 envelope：pi-fold 兼容 details、稳定编号与未回答标记', () => {
  const questions = validQuestions()
  const state = createQuestionnaireState(questions)
  beginNotes(state)
  commitNotes(state, '备注一')
  activateRow(state) // 选方案 A
  toggleMultiOption(state, 0) // 功能甲
  switchTab(state, 2) // 从第 2 题切到审阅页
  assert.equal(state.tab, questions.length)
  beginNotes(state)
  commitNotes(state, `全局${ESC}[31m备注${ESC}[0m`)
  const outcome = { details: buildSubmitDetails(state), reason: 'submitted' as const }
  const result = buildToolResult(outcome, questions, 'tc-1')
  const text = result.content[0].text
  for (const ref of ['Qtc-1#1', 'Qtc-1#2', 'Qtc-1#3']) assert.ok(text.includes(ref), `missing ${ref}`)
  assert.ok(text.includes('选择哪个方案？'))
  assert.ok(text.includes('需要哪些功能？'))
  assert.ok(text.includes('方案 A'))
  assert.ok(text.includes('功能甲'))
  assert.ok(text.includes('Note: 备注一'))
  assert.ok(text.includes('Global note: 全局备注'))
  assert.ok(text.includes('Unanswered'))
  assert.ok(text.includes('Qtc-1#3'))
  assert.equal(text.includes(ESC), false)
  assert.equal(text.includes(BEL), false)
  assert.deepEqual(result.details, {
    status: 'answered',
    answers: [
      { questionIndex: 0, question: '选择哪个方案？', answer: '方案 A', notes: '备注一' },
      { questionIndex: 1, question: '需要哪些功能？', answer: ['功能甲'] },
    ],
    unanswered: [2],
    globalNote: '全局备注',
    cancelled: false,
  })

  const cancelledOutcome = {
    details: buildCancelDetails(createQuestionnaireState(questions)),
    reason: 'cancelled' as const,
  }
  const cancelled = buildToolResult(cancelledOutcome, questions, 'tc-1')
  assert.equal(cancelled.details.status, 'cancelled')
  assert.equal(cancelled.details.cancelled, true)
  assert.deepEqual(cancelled.details.answers, [])
  assert.deepEqual(cancelled.details.unanswered, [0, 1, 2])
  assert.match(cancelled.content[0].text, /^Cancelled\. No answers or consent\.\nUnanswered: Qtc-1#1/)
  assert.equal(cancelled.content[0].text.includes('方案 A'), false)

  const aborted = buildToolResult(
    {
      details: { status: 'cancelled', answers: [], unanswered: [0, 1, 2], cancelled: true },
      reason: 'aborted',
    },
    questions,
    'tc-1',
  )
  assert.match(aborted.content[0].text, /^Aborted\. No answers or consent\.\nUnanswered: Qtc-1#1/)
  assert.equal(aborted.content[0].text.includes('已回答：'), false)
})

test('RPC：原生 select/input 完成单选、自定义与多选', async () => {
  const questions = validQuestions()
  const calls: Array<{ method: string; title: string; options?: string[] }> = []
  let selectStep = 0
  const ui: DialogUI = {
    async select(title, options) {
      calls.push({ method: 'select', title, options })
      if (title.startsWith('审阅问卷')) return '提交回答'
      selectStep += 1
      if (selectStep === 1) return options[0] // 方案 A
      if (selectStep === 2) return options[options.length - 1] // 自定义行
      return options[1] // 第 3 题：选项 2
    },
    async input(title, placeholder) {
      calls.push({ method: 'input', title })
      assert.ok(placeholder !== undefined)
      const count = calls.filter((call) => call.method === 'input').length
      if (count === 1) return '多选自定义'
      return '手写补充'
    },
  }
  const outcome = await runRpcQuestionnaire(ui, questions)
  assert.equal(outcome.details.status, 'answered')
  assert.deepEqual(outcome.details, {
    status: 'answered',
    answers: [
      { questionIndex: 0, question: '选择哪个方案？', answer: '方案 A' },
      { questionIndex: 1, question: '需要哪些功能？', answer: ['多选自定义'] },
      { questionIndex: 2, question: '还有补充吗？', answer: '手写补充' },
    ],
    unanswered: [],
    cancelled: false,
  })
  assert.ok(calls[0].title.includes('选择哪个方案？'))
  assert.ok(calls[0].options?.some((line) => line.includes('方案 A')))
  assert.ok(calls[0].options?.some((line) => line.includes(CUSTOM_OPTION_LABEL)))
  assert.ok(calls[1].title.includes('需要哪些功能？'))
  assert.ok(calls[1].title.includes('多选'))
  assert.ok(calls[2].title.includes('还有补充吗？'))
  assert.equal(calls[2].options?.length, 4)
  assert.ok(calls[3].title.includes('自定义回答'))
})

test('RPC 在提交前支持逐题、全局备注，并保留未答题号', async () => {
  const picks = ['1', '暂不回答', '备注 · 第 1 题', '备注 · 第 2 题', '全局备注', '提交回答']
  const notes = ['单题说明', '仍需核实', '总体说明']
  const qs = validQuestions()
  const result = await runRpcQuestionnaire(
    { select: async () => picks.shift(), input: async () => notes.shift() },
    [qs[0], qs[2]],
  )
  assert.equal(result.details.answers[0].notes, '单题说明')
  assert.equal(result.details.unansweredNotes?.[1], '仍需核实')
  assert.match(buildToolResult(result, [qs[0], qs[2]], 'case').content[0].text, /Qcase#2[\s\S]*Unanswered.*\nNote: 仍需核实/)
  assert.equal(result.details.globalNote, '总体说明')
  assert.deepEqual(result.details.unanswered, [1])
  const cancel = await runRpcQuestionnaire(
    {
      select: async (title) => (title.startsWith('审阅问卷') ? undefined : '1'),
      input: async () => undefined,
    },
    [qs[0]],
  )
  assert.equal(cancel.details.status, 'cancelled')
  assert.equal(cancel.details.answers.length, 0)
})

test('RPC：多选解析、跳过、取消、缺 UI 与 signal 中止', async () => {
  const qs = validQuestions()
  // 多选：勾选 2 并附自定义
  const multiInput = async (_title: string, placeholder?: string) => {
    assert.equal(placeholder, '1,2; 自定义回答')
    return '2; 额外'
  }
  const multiUi: DialogUI = {
    select: async (_title, options) => options[0],
    input: async (title, placeholder) => {
      if (title.includes('多选')) return multiInput(title, placeholder)
      return '补充'
    },
  }
  const multiOutcome = await runRpcQuestionnaire(multiUi, [qs[1]])
  assert.deepEqual(multiOutcome.details.answers, [
    { questionIndex: 0, question: '需要哪些功能？', answer: ['功能乙', '额外'] },
  ])

  // 空多选 → 未回答，关闭审阅视为取消
  const skipUi: DialogUI = {
    select: async () => undefined,
    input: async () => '   ',
  }
  const skipped = await runRpcQuestionnaire(skipUi, [qs[1]])
  assert.equal(skipped.details.status, 'cancelled')
  assert.equal(skipped.details.cancelled, true)
  assert.deepEqual(skipped.details.answers, [])
  assert.deepEqual(skipped.details.unanswered, [0])

  // select 返回 undefined → 取消
  const cancelUi: DialogUI = { select: async () => undefined, input: async () => '不要读到' }
  const cancelled = await runRpcQuestionnaire(cancelUi, [qs[0], qs[2]])
  assert.equal(cancelled.details.status, 'cancelled')
  assert.equal(cancelled.details.cancelled, true)
  assert.deepEqual(cancelled.details.answers, [])
  assert.deepEqual(cancelled.details.unanswered, [0, 1])

  // select 直接输入自定义文本（部分宿主支持）
  const directUi: DialogUI = {
    select: async (title) => (title.startsWith('审阅问卷') ? '提交回答' : '直接写的答案'),
    input: async () => {
      throw new Error('should not input')
    },
  }
  const direct = await runRpcQuestionnaire(directUi, [qs[0]])
  assert.deepEqual(direct.details.answers, [
    { questionIndex: 0, question: '选择哪个方案？', answer: '直接写的答案' },
  ])

  // 预中止
  const controller = new AbortController()
  controller.abort()
  const preAborted = await runRpcQuestionnaire(multiUi, qs, controller.signal)
  assert.equal(preAborted.reason, 'aborted')
  assert.deepEqual(preAborted.details.answers, [])
  assert.deepEqual(preAborted.details.unanswered, [0, 1, 2])

  // 对话过程中中止
  const midController = new AbortController()
  let asked = 0
  const abortUi: DialogUI = {
    select: async () => {
      asked += 1
      midController.abort()
      return '方案 A'
    },
    input: async () => {
      throw new Error('should not input')
    },
  }
  const midAborted = await runRpcQuestionnaire(abortUi, qs, midController.signal)
  assert.equal(asked, 1)
  assert.equal(midAborted.reason, 'aborted')
  assert.equal(midAborted.details.status, 'cancelled')
  assert.deepEqual(midAborted.details.answers, [])

  // 缺 UI
  const missing = await runRpcQuestionnaire({} as DialogUI, qs)
  assert.equal(missing.details.status, 'unavailable')
  assert.equal(missing.details.cancelled, true)
  assert.deepEqual(missing.details.unanswered, [0, 1, 2])
})

test('工具注册为 model-only，并按 mode/no-ui/signal 分流', async () => {
  const { tool, events, active } = registerTool()
  assert.equal(tool.name, ASK_USER_QUESTION_TOOL_NAME)
  assert.equal(tool.exposure, 'model-only')
  assert.equal(typeof tool.description, 'string')
  assert.equal(tool.promptGuidelines, undefined)
  assert.equal(tool.promptSnippet, undefined)
  const instructions = tool.description
  assert.doesNotMatch(JSON.stringify(tool.parameters) + instructions, /[一-龥]/)
  assert.match(instructions, /1-4/)
  assert.match(instructions, /2-4/)
  assert.match(instructions, /global notes/)
  assert.match(instructions, /no consent/)
  assert.doesNotMatch(instructions, /plan_submit|plan_write|plan_edit|plan_read|todo_update|todo_create|todo_edit|todo_status|spawn_agent/)
  assert.ok(tool.parameters.properties.questions)

  // Respect the host's disabled tools, including after a headless run.
  const event = events.get('before_agent_start')
  assert.ok(event)
  event!({}, { hasUI: false })
  assert.deepEqual(tool.prepareLoadout().hiddenDeclarations, [ASK_USER_QUESTION_TOOL_NAME])
  assert.equal(active.includes(ASK_USER_QUESTION_TOOL_NAME), true)
  const interactive = { hasUI: true, mode: 'rpc', ui: { select() {}, input() {} } }
  event!({}, interactive)
  assert.deepEqual(tool.prepareLoadout().hiddenDeclarations, [])
  active.splice(active.indexOf(ASK_USER_QUESTION_TOOL_NAME), 1)
  event!({}, interactive)
  assert.equal(active.includes(ASK_USER_QUESTION_TOOL_NAME), false)

  const params = {
    questions: [
      { question: '选哪个？', header: '选择', options: [{ label: 'A', description: '甲' }, { label: 'B' }] },
      {
        question: '需要哪些？',
        header: '多选',
        multiSelect: true,
        options: [{ label: 'X' }, { label: 'Y' }],
      },
    ],
  }

  // no-ui
  const noUi = await tool.execute('tc-no-ui', params, undefined, undefined, {
    hasUI: false,
    mode: 'print',
    ui: {},
  })
  assert.equal(noUi.details.status, 'unavailable')
  assert.equal(noUi.details.cancelled, true)
  assert.deepEqual(noUi.details.answers, [])
  assert.deepEqual(noUi.details.unanswered, [0, 1])
  assert.ok(noUi.content[0].text.includes('No answers'))

  // 预先 aborted 的 signal
  const abortController = new AbortController()
  abortController.abort()
  let customCalled = false
  const aborted = await tool.execute('tc-abort', params, abortController.signal, undefined, {
    hasUI: true,
    mode: 'tui',
    ui: {
      custom() {
        customCalled = true
        return Promise.resolve(undefined)
      },
    },
  })
  assert.equal(customCalled, false)
  assert.equal(aborted.details.status, 'cancelled')
  assert.equal(aborted.details.cancelled, true)
  assert.deepEqual(aborted.details.answers, [])
  assert.deepEqual(aborted.details.unanswered, [0, 1])
  assert.ok(aborted.content[0].text.includes('Aborted'))

  // 非法参数返回 unavailable 而不是伪造回答
  const invalid = await tool.execute('tc-bad', { questions: [] }, undefined, undefined, {
    hasUI: true,
    mode: 'rpc',
    ui: {},
  })
  assert.equal(invalid.details.status, 'unavailable')
  assert.equal(invalid.details.cancelled, true)
  assert.deepEqual(invalid.details.answers, [])
  assert.ok(invalid.content[0].text.includes('Invalid input'))
})

test('TUI：多题切换、备注、自定义回答、审阅提交完整流程', async () => {
  const { tool } = registerTool()
  let component: any
  const ctx: any = {
    hasUI: true,
    mode: 'tui',
    ui: {
      custom(factory: any) {
        return new Promise((resolve) => {
          const tui: any = { requestRender() {}, terminal: { rows: 40, columns: 100 } }
          component = factory(tui, plainTheme(), {}, resolve)
        })
      },
    },
  }
  const params = {
    questions: [
      {
        question: `问题一${ESC}[31m红色${ESC}[0m${BEL}？`,
        header: '第一题',
        options: [{ label: '选项一', description: '说明一' }, { label: '选项二' }],
      },
      {
        question: '问题二？',
        header: '第二题',
        options: [{ label: '甲' }, { label: '乙' }],
      },
    ],
  }
  const promise = tool.execute('tc-tui', params, undefined, undefined, ctx)
  assert.ok(component)
  let lines: readonly string[] = component.render(72)
  let screen = lines.join('\n')
  assert.ok(screen.includes('第 1/2 题'))
  assert.ok(screen.includes('选项一'))
  assert.ok(screen.includes(CUSTOM_OPTION_LABEL))
  assert.ok(screen.includes('Enter 确认'))
  assert.equal(screen.includes(`${ESC}[31m`), false, 'TUI 不应输出任务文字里的颜色序列')
  assert.equal(screen.includes(BEL), false)
  assertWidthSafe(lines, 72, 'initial')

  // 单题备注
  component.handleInput('n')
  component.handleInput('备')
  component.handleInput('注')
  component.handleInput(ENTER)
  screen = component.render(72).join('\n')
  assert.ok(screen.includes('备注已保存'))

  // 选择第一题选项一 → 自动进入第二题
  component.handleInput(ENTER)
  lines = component.render(72)
  screen = lines.join('\n')
  assert.ok(screen.includes('第 2/2 题'))
  assertWidthSafe(lines, 72, 'question2')

  // 第二题：下移到自定义行，输入自定义文本并确认 → 进入审阅页
  component.handleInput(DOWN)
  component.handleInput(DOWN)
  component.handleInput(ENTER)
  lines = component.render(72)
  screen = lines.join('\n')
  assert.ok(screen.includes('自定义回答'))
  assert.ok(screen.includes('Enter 确认自定义回答'))
  component.handleInput('自')
  component.handleInput('定')
  component.handleInput('义')
  component.handleInput(ENTER)
  lines = component.render(72)
  screen = lines.join('\n')
  assert.ok(screen.includes('审阅并提交'))
  assert.ok(screen.includes('选项一'))
  assert.ok(screen.includes('自定义：自定义'))
  assert.ok(screen.includes('未答 0 题'))
  assertWidthSafe(lines, 72, 'review')

  // 审阅页按 n 写全局备注
  component.handleInput('n')
  component.handleInput('全')
  component.handleInput('局')
  component.handleInput(ENTER)
  lines = component.render(72)
  assert.ok(lines.join('\n').includes('全局备注：全局'))

  // 提交
  component.handleInput(ENTER)
  const result = await promise
  assert.equal(result.details.status, 'answered')
  assert.equal(result.details.cancelled, false)
  assert.deepEqual(result.details.unanswered, [])
  assert.deepEqual(result.details.answers, [
    { questionIndex: 0, question: '问题一红色？', answer: '选项一', notes: '备注' },
    { questionIndex: 1, question: '问题二？', answer: '自定义' },
  ])
  assert.equal(result.details.globalNote, '全局')
  const text = result.content[0].text
  assert.ok(text.includes('Qtc-tui#1'))
  assert.ok(text.includes('Qtc-tui#2'))
  assert.ok(text.includes('Note: 备注'))
  assert.ok(text.includes('Global note: 全局'))
})

test('TUI：多选、未回答保留、空提交阻止、取消与 signal 中止', async () => {
  const questions = validQuestions()

  // 多选题：勾选一个 + 自定义 + 留空第三题，审阅页阻止空内容前提交
  const multiState = createQuestionnaireState(questions)
  assert.equal(activateRow(multiState), 'none') // 单选默认选第一项 → tab1
  assert.equal(multiState.tab, 1)
  assert.equal(activateRow(multiState), 'none') // 多选勾选功能甲
  assert.deepEqual(multiState.drafts[1].selected, [0])
  switchTab(multiState, 1) // tab2 (第 3 题)
  switchTab(multiState, 1) // tab3 审阅
  assert.equal(hasAnyInput(multiState), true)
  const partial = buildSubmitDetails(multiState)
  assert.deepEqual(partial.unanswered, [2])

  // TUI 取消
  const cancelledHarness = createTuiHarness(questions)
  cancelledHarness.getComponent().handleInput(ESCAPE)
  const cancelled = await cancelledHarness.promise
  assert.equal(cancelled.reason, 'cancelled')
  assert.deepEqual(cancelled.details, {
    status: 'cancelled',
    answers: [],
    unanswered: [0, 1, 2],
    cancelled: true,
  })

  // TUI 中 signal 中止
  const controller = new AbortController()
  const abortHarness = createTuiHarness(questions, controller.signal)
  controller.abort()
  const aborted = await abortHarness.promise
  assert.equal(aborted.reason, 'aborted')
  assert.equal(aborted.details.status, 'cancelled')
  assert.equal(aborted.details.cancelled, true)
  assert.deepEqual(aborted.details.answers, [])
  assert.deepEqual(aborted.details.unanswered, [0, 1, 2])
})

test('TUI：长预览、窄宽度、中英文混排与滚动安全', async () => {
  const longPreview = Array.from(
    { length: 24 },
    (_, i) => `第 ${i + 1} 行：这是一个很长的中文预览 with EnglishWordsAndAVeryLongUnbrokenToken_${i} 结束`,
  ).join('\n\n')
  const questions: QuestionData[] = [
    {
      question: `请比较以下方案${ESC}[31m（恶意颜色${ESC}[0m）`,
      header: '超长页签中英文混合Header',
      multiSelect: false,
      options: [
        {
          label: '方案 A：中文与English混合的很长很长的选项标签',
          description: `说明 ${ESC}[31m红色${ESC}[0m 与 veryLongUnbrokenWordThatShouldWrapSafely`,
          preview: longPreview,
        },
        { label: '方案 B', description: '第二项' },
      ],
    },
  ]
  const harness = createTuiHarness(questions)
  const component = harness.getComponent()
  for (const width of [16, 24, 40, 72, 87, 88, 120]) {
    const lines = component.render(width)
    assertWidthSafe(lines, width, `width ${width}`)
    const joined = lines.join('\n')
    assert.equal(joined.includes(`${ESC}[31m`), false, `width ${width} 泄漏恶意颜色序列`)
    assert.equal(joined.includes(BEL), false)
  }
  const wide = component.render(100).join('\n')
  assert.ok(wide.includes('预览 ·'))
  assert.ok(wide.includes('方案 A'))
  assert.ok(wide.includes('PgUp/PgDn 滚动'))
  const beforeScroll = component.render(100).join('\n')
  component.handleInput(PAGE_DOWN)
  const linesAfter = component.render(100)
  assertWidthSafe(linesAfter, 100, 'after scroll')
  assert.notEqual(linesAfter.join('\n'), beforeScroll)
  component.handleInput(PAGE_UP)
  assert.equal(component.render(100).join('\n'), beforeScroll)
})

test('中文简介可选，问卷错误和未答备注分开呈现', async () => {
  let tool: any
  let info
  askUserQuestionExtension({
    registerTool(def) { tool = def },
    events: { on(name, handler) {
      assert.equal(name, 'pi:tool-info:zh')
      handler({ reply: (data) => { info = data } })
    } },
  } as any)
  assert.match(info.ask_user_question, /用户/)
  const render = (result) => tool.renderResult(result, {}, plainTheme(), { toolCallId: 'survey' }).render(100).join(' ')
  const questions = validQuestions()
  const state = createQuestionnaireState(questions)
  beginNotes(state)
  commitNotes(state, '暂缓决定')
  const result = buildToolResult({ details: buildSubmitDetails(state), reason: 'submitted' }, questions, 'survey')
  assert.equal(result.details.answers.length, 0)
  assert.match(render(result), /Qsurvey#1.*未回答.*暂缓决定/)
  assert.match(result.content[0].text, /Unanswered.*no consent.*\nNote: 暂缓决定/)
  const bad = await tool.execute('x', { questions: [] }, undefined, undefined, { hasUI: true })
  assert.match(render(bad), /输入无效/)
  assert.match(bad.content[0].text, /no_questions/)
  const failed = await tool.execute('x', { questions }, undefined, undefined, {
    hasUI: true, mode: 'rpc', ui: { select() { throw Error('私密外部错误') }, input() {} },
  })
  assert.doesNotMatch(JSON.stringify(failed), /私密外部错误/)
  assert.match(render(failed), /界面不可用/)
  assert.match(render({ content: [{ type: 'text', text: 'Role denied' }] }), /权限/)
})

test('同一串文本在单选和多选中保留不同类型，RPC 只解析首个分号', async () => {
  const questions = [
    { header: '甲', question: '单选？', multiSelect: false, options: [{ label: 'A, B' }, { label: 'C' }] },
    { header: '乙', question: '多选？', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    { header: '丙', question: '备注内容？', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    { header: '丁', question: '补充内容？', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
  ]
  const inputs = ['1,2', '1;alpha；beta', '2；甲;乙；丙']
  let review = ''
  const result = await runRpcQuestionnaire({
    async select(title, options) {
      if (title.startsWith('审阅问卷')) {
        review = title
        return '提交回答'
      }
      return options[0]
    },
    async input() { return inputs.shift() },
  }, questions)
  const expected = ['A, B', ['A', 'B'], ['A', 'alpha；beta'], ['B', '甲;乙；丙']]
  assert.deepEqual(result.details.answers.map((item) => item.answer), expected)
  const output = buildToolResult(result, questions, 'quoted')
  const answers = output.content[0].text.split('\n').filter((line) => line.startsWith('Answer: '))
  assert.deepEqual(answers.map((line) => JSON.parse(line.slice(8))), expected)
  const rendered = registerTool().tool.renderResult(output, {}, plainTheme(), { toolCallId: 'quoted' })
  for (const text of [review, rendered.render(100).join(' ')]) {
    assert.match(text, /单选：A, B/)
    assert.match(text, /多选："A"、"B"/)
    assert.match(text, /alpha；beta/)
    assert.match(text, /甲;乙；丙/)
  }
})
