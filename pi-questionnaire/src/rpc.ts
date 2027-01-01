import {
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

const digits = (text: string) => text.replace(/[０-９]/g, ch => String(ch.charCodeAt(0) - 0xff10))

async function askSingle(ui: DialogUI, q: QuestionData, signal: AbortSignal | undefined, close: string): Promise<AskResult> {
  const lines = q.options.map((_, i) => optionLine(q, i))
  lines.push('暂不回答')
  lines.push(`${q.options.length + 1}. ${CUSTOM_OPTION_LABEL}`)
  const title = `[${q.header}] ${q.question}（单选，${close}）${previewBlock(q)}`
  let hint = ''
  for (;;) {
    if (signal?.aborted) return { kind: 'abort' }
    const chosen = await ui.select(hint + title, lines, dialogOptions(signal))
    if (signal?.aborted) return { kind: 'abort' }
    if (chosen == null) return { kind: 'cancel' }
    const reply = sanitizeInline(chosen)
    if (!reply) return { kind: 'cancel' }
    if (reply === '暂不回答') return { kind: 'skip' }
    const number = digits(reply)
    if (/^\d+\.?$/.test(number)) {
      const index = Number.parseInt(number, 10) - 1
      if (q.options[index]) return { kind: 'answer', answer: q.options[index].label }
      if (q.options.some(option => option.label === reply)) return { kind: 'answer', answer: reply }
      if (index !== q.options.length) {
        hint = '编号无效，请选择列表中的选项。\n'
        continue
      }
    } else if (reply !== CUSTOM_OPTION_LABEL && reply !== 'Type something.' && reply !== lines.at(-1)) {
      const option = q.options[lines.indexOf(chosen)]
      return { kind: 'answer', answer: option?.label ?? reply }
    }

    hint = ''
    const typed = await ui.input(
      `[${q.header}] ${q.question}\n请输入自定义回答，留空返回选项。`,
      '',
      dialogOptions(signal),
    )
    if (signal?.aborted) return { kind: 'abort' }
    if (typed == null) continue
    const custom = sanitizeMultiline(typed)
    if (custom) return { kind: 'answer', answer: custom }
  }
}

function parseMultiReply(q: QuestionData, raw: string): string[] | 'skip' | 'invalid' {
  const trimmed = sanitizeMultiline(raw)
  if (!trimmed) return 'skip'
  const separator = trimmed.search(/[;；]/)
  const selection = separator < 0 ? trimmed : trimmed.slice(0, separator).trim()
  const custom = separator < 0 ? '' : trimmed.slice(separator + 1).trim()
  if (!selection) return custom ? [custom] : 'invalid'
  const tokens = digits(selection).split(/[\s,，、]+/).filter(Boolean)
  if (!tokens.length) return 'invalid'
  // Plain text remains a custom answer. Never silently reinterpret a mistyped list.
  if (!tokens.some(token => /^[+-]?\d/.test(token))) return [trimmed]
  const out = new Set<string>()
  for (const token of tokens) {
    if (!/^\d+\.?$/.test(token)) return 'invalid'
    const option = q.options[Number.parseInt(token, 10) - 1]
    if (!option) return 'invalid'
    out.add(option.label)
  }
  if (custom) out.add(custom)
  return [...out]
}

async function askMulti(ui: DialogUI, q: QuestionData, signal: AbortSignal | undefined, close: string): Promise<AskResult> {
  const list = q.options.map((_, i) => optionLine(q, i)).join('\n')
  const title =
    `[${q.header}] ${q.question}（多选）\n\n${list}\n\n` +
    `编号 1 至 ${q.options.length}，用逗号分隔。可追加“; 自定义回答”或直接输入文字。留空跳过，${close}。` +
    previewBlock(q)
  let hint = ''
  for (;;) {
    if (signal?.aborted) return { kind: 'abort' }
    const value = await ui.input(hint + title, '1,2; 自定义回答', dialogOptions(signal))
    if (signal?.aborted) return { kind: 'abort' }
    if (value == null) return { kind: 'cancel' }
    const parsed = parseMultiReply(q, value)
    if (parsed === 'skip') return { kind: 'skip' }
    if (parsed !== 'invalid') return { kind: 'answer', answer: parsed }
    hint = `请输入 1 至 ${q.options.length} 的编号。纯自定义内容可在开头加“;”。\n`
  }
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

  const answers = new Map<number, AnswerValue>()
  const notes = new Map<number, string>()
  const edits = questions.map((_, i) => '修改 · 第 ' + (i + 1) + ' 题')
  const remarks = questions.map((_, i) => '备注 · 第 ' + (i + 1) + ' 题')
  const global = -1

  async function ask(i: number, editing = false) {
    const q = questions[i]
    const close = editing ? '关闭保留原回答' : '关闭取消问卷'
    const result = await (q.multiSelect ? askMulti : askSingle)(ui, q, signal, close)
    if (result.kind === 'answer') answers.set(i, result.answer)
    if (result.kind === 'skip') answers.delete(i)
    return result.kind
  }

  try {
    for (let i = 0; i < questions.length; i++) {
      const result = await ask(i)
      if (result === 'abort') return abortedOutcome(questions)
      if (result === 'cancel') return cancelledOutcome(questions)
    }
    for (;;) {
      if (signal?.aborted) return abortedOutcome(questions)
      const canSubmit = answers.size > 0 || notes.size > 0
      const summary = questions.map((q, i) => {
        const answer = answers.get(i)
        const note = notes.get(i)
        const title = q.header === 'Q' + (i + 1) ? sanitizeInline(q.question) : q.header
        return (i + 1) + '. ' + title + ' · ' + (answer ? displayAnswer(answer) : '未回答') +
          (note ? '（' + note + '）' : '')
      })
      if (notes.has(global)) summary.push('全局备注 · ' + notes.get(global))
      const selection = await ui.select(
        ['审阅问卷', ...summary].join('\n'),
        [...(canSubmit ? ['提交回答'] : []), ...edits, '全局备注', ...remarks, '取消问卷'],
        dialogOptions(signal),
      )
      if (signal?.aborted) return abortedOutcome(questions)
      if (selection === '提交回答' && canSubmit) break
      if (!selection || selection === '取消问卷') return cancelledOutcome(questions)
      const edit = edits.indexOf(selection)
      if (edit >= 0) {
        // Closing an edit keeps the previous answer. Skipping explicitly clears it.
        if (await ask(edit, true) === 'abort') return abortedOutcome(questions)
        continue
      }
      const index = remarks.indexOf(selection)
      if (index < 0 && selection !== '全局备注') return cancelledOutcome(questions)
      const raw = await ui.input(selection, '留空清除备注', dialogOptions(signal))
      if (signal?.aborted) return abortedOutcome(questions)
      if (raw == null) continue
      const text = sanitizeMultiline(raw)
      if (text) notes.set(index, text)
      else notes.delete(index)
    }
  } catch (error) {
    if (signal?.aborted) return abortedOutcome(questions)
    throw error
  }

  const details: QuestionnaireDetails = { status: 'answered', answers: [], unanswered: [], cancelled: false }
  if (notes.has(global)) details.globalNote = notes.get(global)
  questions.forEach(({ question }, questionIndex) => {
    const answer = answers.get(questionIndex)
    const note = notes.get(questionIndex)
    if (answer !== undefined) {
      details.answers.push({ questionIndex, question, answer, ...(note && { notes: note }) })
    } else {
      details.unanswered.push(questionIndex)
      if (note) (details.unansweredNotes ??= {})[questionIndex] = note
    }
  })
  return { details, reason: 'submitted' }
}
