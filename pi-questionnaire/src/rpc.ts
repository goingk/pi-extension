import {
  type AnswerDetail,
  type AnswerValue,
  type ExecutionOutcome,
  type QuestionData,
  type QuestionnaireDetails,
  CUSTOM_OPTION_LABEL,
  displayAnswer,
  sanitizeInline,
  sanitizeMultiline,
} from './types.ts'
import { allUnanswered, buildAbortedDetails, buildUnavailableDetails } from './state.ts'

export interface DialogUI {
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>
  input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>
}

export function hasDialogUI(ui: unknown): ui is DialogUI {
  const candidate = ui as Partial<Record<'select' | 'input', unknown>> | null | undefined
  return typeof candidate?.select === 'function' && typeof candidate?.input === 'function'
}

const MAX_RPC_PREVIEW_CHARS = 800

function dialogOptions(signal?: AbortSignal): { signal?: AbortSignal } | undefined {
  return signal ? { signal } : undefined
}

function optionLine(q: QuestionData, index: number, withDescription = true): string {
  const option = q.options[index]
  const description = withDescription && option.description ? ` — ${option.description}` : ''
  return `${index + 1}. ${option.label}${description}`
}

function previewBlock(q: QuestionData): string {
  const blocks: string[] = []
  for (let i = 0; i < q.options.length; i++) {
    const preview = q.options[i].preview
    if (!preview) continue
    const body =
      preview.length > MAX_RPC_PREVIEW_CHARS ? `${preview.slice(0, MAX_RPC_PREVIEW_CHARS)}…` : preview
    blocks.push(`--- ${i + 1}. ${q.options[i].label} 预览 ---\n${body}`)
  }
  return blocks.length > 0 ? `\n\n${blocks.join('\n\n')}` : ''
}

function cancelledOutcome(questions: readonly QuestionData[]): ExecutionOutcome {
  return {
    details: {
      status: 'cancelled',
      answers: [],
      unanswered: allUnanswered(questions),
      cancelled: true,
    },
    reason: 'cancelled',
  }
}

function abortedOutcome(questions: readonly QuestionData[]): ExecutionOutcome {
  return { details: buildAbortedDetails(questions), reason: 'aborted' }
}

type AskResult =
  { kind: 'answer'; answer: AnswerValue } | { kind: 'skip' } | { kind: 'cancel' } | { kind: 'abort' }

function resolveSingleChoice(
  chosen: string,
  reply: string,
  lines: readonly string[],
  q: QuestionData,
): number | undefined {
  const lineIndex = lines.indexOf(chosen)
  if (lineIndex >= 0) return lineIndex
  if (/^\d+\.?$/.test(reply)) {
    const index = Number.parseInt(reply, 10) - 1
    if (index >= 0 && index < lines.length) return index
  }
  const labelIndex = q.options.findIndex((option) => option.label === reply || option.label === chosen)
  if (labelIndex >= 0) return labelIndex
  if (chosen === CUSTOM_OPTION_LABEL || reply === CUSTOM_OPTION_LABEL) return q.options.length
  if (chosen === 'Type something.' || reply === 'Type something.') return q.options.length
  return undefined
}

async function askSingle(ui: DialogUI, q: QuestionData, signal: AbortSignal | undefined): Promise<AskResult> {
  const lines = q.options.map((_, i) => optionLine(q, i))
  lines.push('暂不回答')
  lines.push(`${q.options.length + 1}. ${CUSTOM_OPTION_LABEL}`)
  const title = `[${q.header}] ${q.question}（单选）${previewBlock(q)}`
  for (;;) {
    if (signal?.aborted) return { kind: 'abort' }
    const chosen = await ui.select(title, lines, dialogOptions(signal))
    if (signal?.aborted) return { kind: 'abort' }
    if (chosen == null) return { kind: 'cancel' }
    if (chosen === '暂不回答') return { kind: 'skip' }
    const reply = sanitizeInline(chosen)
    if (!reply) return { kind: 'cancel' }
    const index = resolveSingleChoice(chosen, reply, lines, q)
    if (index === undefined) return { kind: 'answer', answer: reply }
    if (index < q.options.length) return { kind: 'answer', answer: q.options[index].label }

    const typed = await ui.input(
      `[${q.header}] ${q.question}\n\n${lines.map((line) => sanitizeInline(line)).join('\n')}\n\n请输入自定义回答：`,
      '',
      dialogOptions(signal),
    )
    if (signal?.aborted) return { kind: 'abort' }
    if (typed == null) continue
    const custom = sanitizeMultiline(typed)
    if (custom) return { kind: 'answer', answer: custom }
  }
}

function parseMultiReply(q: QuestionData, raw: string): AnswerValue | undefined {
  const trimmed = sanitizeMultiline(raw)
  if (!trimmed) return undefined
  const separator = trimmed.search(/[;；]/)
  const selection = separator < 0 ? trimmed : trimmed.slice(0, separator).trim()
  const custom = separator < 0 ? '' : trimmed.slice(separator + 1).trim()
  const tokens = selection.split(/[\s,，、]+/).filter((token) => token.length > 0)
  const indexes = tokens.map((token) => {
    if (!/^\d+\.?$/.test(token)) return null
    const idx = Number.parseInt(token, 10) - 1
    return idx >= 0 && idx < q.options.length ? idx : null
  })
  if (indexes.every((index): index is number => index !== null)) {
    const out: string[] = []
    for (const idx of indexes) {
      const label = q.options[idx].label
      if (!out.includes(label)) out.push(label)
    }
    if (custom) out.push(custom)
    return out.length > 0 ? out : undefined
  }
  // 不是合法的编号列表时，把整段输入当作自定义回答。
  return [selection.length === 0 && custom ? custom : trimmed]
}

async function askMulti(ui: DialogUI, q: QuestionData, signal: AbortSignal | undefined): Promise<AskResult> {
  const list = q.options.map((_, i) => optionLine(q, i)).join('\n')
  const title =
    `[${q.header}] ${q.question}（多选）\n\n${list}\n\n` +
    '请输入要选择的选项编号（逗号分隔）；可追加“; 自定义回答”，也可只输入自定义回答。留空表示本题不回答。' +
    previewBlock(q)
  if (signal?.aborted) return { kind: 'abort' }
  const value = await ui.input(title, '1,3; 自定义回答', dialogOptions(signal))
  if (signal?.aborted) return { kind: 'abort' }
  if (value == null) return { kind: 'cancel' }
  const parsed = parseMultiReply(q, value)
  if (parsed === undefined) return { kind: 'skip' }
  return { kind: 'answer', answer: parsed }
}

/** RPC 模式：用宿主原生 select/input 逐题询问，不调用 custom()。 */
export async function runRpcQuestionnaire(
  ui: DialogUI,
  questions: readonly QuestionData[],
  signal?: AbortSignal,
): Promise<ExecutionOutcome> {
  if (!hasDialogUI(ui)) {
    return {
      details: buildUnavailableDetails(questions),
      reason: 'ui-error',
      message: '宿主缺少 select/input 对话能力',
    }
  }
  if (signal?.aborted) return abortedOutcome(questions)

  const answers: AnswerDetail[] = []
  try {
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i]
      if (signal?.aborted) return abortedOutcome(questions)
      const result = q.multiSelect ? await askMulti(ui, q, signal) : await askSingle(ui, q, signal)
      if (result.kind === 'abort') return abortedOutcome(questions)
      if (result.kind === 'cancel') return cancelledOutcome(questions)
      if (result.kind === 'answer') {
        answers.push({ questionIndex: i, question: q.question, answer: result.answer })
      }
    }
  } catch (error) {
    if (signal?.aborted) return abortedOutcome(questions)
    throw error
  }
  if (answers.length === 0) return cancelledOutcome(questions)
  const answeredIndexes = new Set(answers.map((answer) => answer.questionIndex))
  const details: QuestionnaireDetails = {
    status: 'answered',
    answers,
    unanswered: questions.map((_, i) => i).filter((i) => !answeredIndexes.has(i)),
    cancelled: false,
  }
  // One local review step. Notes never count as an answer.
  for (;;) {
    if (signal?.aborted) return abortedOutcome(questions)
    const summary = questions.map((q, i) => {
      const a = answers.find((x) => x.questionIndex === i)
      const note = a?.notes ?? details.unansweredNotes?.[i]
      return (
        i +
        1 +
        '. ' +
        q.header +
        ' · ' +
        (a ? displayAnswer(a.answer) : '未回答') +
        (note ? '（' + note + '）' : '')
      )
    })
    if (details.globalNote) summary.push('全局备注 · ' + details.globalNote)
    const edits = questions.map((_, i) => '备注 · 第 ' + (i + 1) + ' 题')
    const selection = await ui.select(
      ['审阅问卷', ...summary].join('\n'),
      ['提交回答', '全局备注', ...edits, '取消问卷'],
      dialogOptions(signal),
    )
    if (signal?.aborted) return abortedOutcome(questions)
    if (selection === '提交回答') return { details, reason: 'submitted' }
    if (!selection || selection === '取消问卷') return cancelledOutcome(questions)
    const index = edits.indexOf(selection)
    const target = answers.find((a) => a.questionIndex === index)
    if (index < 0 && selection !== '全局备注') return cancelledOutcome(questions)
    const raw = await ui.input(selection, '留空清除备注', dialogOptions(signal))
    if (signal?.aborted) return abortedOutcome(questions)
    if (raw == null) continue
    const text = sanitizeMultiline(raw)
    if (target) {
      if (text) target.notes = text
      else delete target.notes
    } else if (index >= 0) {
      if (text) (details.unansweredNotes ??= {})[index] = text
      else if (details.unansweredNotes) delete details.unansweredNotes[index]
    } else if (text) details.globalNote = text
    else delete details.globalNote
  }
}
