import { Type } from 'typebox'
import type { Static } from 'typebox'

export const MAX_QUESTIONS = 4
export const MIN_OPTIONS = 2
export const MAX_OPTIONS = 4
export const MAX_HEADER_LENGTH = 16
export const MAX_LABEL_LENGTH = 60
export const CUSTOM_OPTION_LABEL = '自定义回答…'
export const RESERVED_LABELS = ['Other', 'Type something.', 'Next', CUSTOM_OPTION_LABEL] as const

const label = Type.String({ maxLength: MAX_LABEL_LENGTH })
export const OptionSchema = Type.Union([label, Type.Object({
  label,
  description: Type.Optional(Type.String()),
  preview: Type.Optional(Type.String()),
}, { additionalProperties: false })])

export const QuestionSchema = Type.Object({
  question: Type.String(),
  header: Type.Optional(Type.String({ maxLength: MAX_HEADER_LENGTH })),
  options: Type.Array(OptionSchema, {
    minItems: MIN_OPTIONS,
    maxItems: MAX_OPTIONS,
  }),
  multiSelect: Type.Optional(Type.Boolean()),
}, { additionalProperties: false })

export const QuestionParamsSchema = Type.Object({
  questions: Type.Array(QuestionSchema, {
    minItems: 1,
    maxItems: MAX_QUESTIONS,
  }),
}, { additionalProperties: false })

export type QuestionParams = Static<typeof QuestionParamsSchema>

export interface NormalizedOption {
  label: string
  description?: string
  preview?: string
}

export interface QuestionData {
  question: string
  header: string
  options: NormalizedOption[]
  multiSelect: boolean
}

export type AnswerValue = string | string[]

export interface AnswerDetail {
  questionIndex: number
  question: string
  answer: AnswerValue
  notes?: string
}

export type QuestionnaireStatus = 'answered' | 'cancelled' | 'unavailable'

export interface QuestionnaireDetails {
  status: QuestionnaireStatus
  answers: AnswerDetail[]
  unanswered: number[]
  globalNote?: string
  unansweredNotes?: Record<number, string>
  uiMessage?: string
  cancelled: boolean
}

export type OutcomeReason = 'submitted' | 'cancelled' | 'aborted' | 'no-ui' | 'invalid' | 'ui-error'

export interface ExecutionOutcome {
  details: QuestionnaireDetails
  reason: OutcomeReason
  message?: string
  error?: QuestionnaireError
}

export type QuestionnaireError =
  | 'invalid_root'
  | 'invalid_field'
  | 'no_questions'
  | 'too_many_questions'
  | 'duplicate_question'
  | 'empty_question'
  | 'empty_options'
  | 'too_many_options'
  | 'invalid_option'
  | 'reserved_label'
  | 'duplicate_option_label'
  | 'header_too_long'
  | 'label_too_long'

export type ValidationResult =
  | { ok: true; questions: QuestionData[]; args: QuestionParams }
  | { ok: false; error: QuestionnaireError; message: string; questions: QuestionData[] }

// CSI/OSC/DCS/APC/SOS 及 8-bit 控制序列；先整体移除，避免 ESC 被删后残留 "[31m" 之类的文本。
const TERMINAL_SEQUENCE_RE =
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[PX^_][^\u001B]*(?:\u001B\\)?|[@-Z\\-_])|\u009B[0-?]*[ -/]*[@-~]|\u009D[^\u0007\u009C]*(?:\u0007|\u009C)?|\u0090[^\u009C]*(?:\u009C)?/g

/** 去掉终端控制序列与控制字符；multiline=false 时把换行和制表符压成空格。 */
export function sanitizeText(value: unknown, multiline = false): string {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const withoutSequences = normalized.replace(TERMINAL_SEQUENCE_RE, '')
  let out = ''
  for (const ch of withoutSequences) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\n') {
      out += multiline ? '\n' : ' '
      continue
    }
    if (ch === '\t') {
      out += multiline ? '    ' : ' '
      continue
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue
    out += ch
  }
  return out
}

export function sanitizeInline(value: unknown): string {
  return sanitizeText(value, false).trim()
}

export function sanitizeMultiline(value: unknown): string {
  return sanitizeText(value, true).trim()
}

export function displayChoices(values: string[]): string {
  return values.map((value) => JSON.stringify(sanitizeMultiline(value))).join('、')
}

export function displayAnswer(value: AnswerValue): string {
  return Array.isArray(value) ? '多选：' + displayChoices(value) : '单选：' + sanitizeMultiline(value)
}

export function safeCallId(toolCallId: unknown): string {
  return sanitizeInline(toolCallId) || 'call'
}

/** 第 1 题对应 #1。 */
export function questionRef(toolCallId: unknown, questionIndex: number): string {
  return `Q${safeCallId(toolCallId)}#${questionIndex + 1}`
}

function charLength(value: string): number {
  return Array.from(value).length
}

function fail(
  error: QuestionnaireError,
  message: string,
  questions: QuestionData[] = [],
): Extract<ValidationResult, { ok: false }> {
  return { ok: false, error, message, questions }
}

export function validationHint(error: QuestionnaireError, index: number): string {
  if (error === 'invalid_root') return 'Only questions is allowed at the top level.'
  if (error === 'no_questions' || error === 'too_many_questions') return 'Use 1-4 questions.'
  const hints = {
    invalid_field: 'Use question, options, optional header and boolean multiSelect.',
    duplicate_question: 'Remove the duplicate question.',
    empty_question: 'Supply question text.',
    empty_options: 'Use 2-4 choices.',
    too_many_options: 'Use 2-4 choices.',
    invalid_option: 'Use strings or {label, description?, preview?} with nonempty labels.',
    reserved_label: 'Remove Other, Next and custom input placeholders.',
    duplicate_option_label: 'Use distinct labels.',
    header_too_long: 'Omit header or use at most 16 characters.',
    label_too_long: 'Keep labels within 60 characters. Put details in description.',
  }
  return `Question ${index + 1}. ${hints[error]}`
}

// Accept a single question without the array wrapper. Only fold an exact
// trailing write-in placeholder when it cannot renumber any real choice.
export function questionArgs(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const root = raw as Record<string, unknown>
  const value = Object.hasOwn(root, 'questions') ? root.questions : root
  const list = Array.isArray(value) ? value : [value]
  if (list.length > MAX_QUESTIONS) return raw
  if (!Array.isArray(value) && (!value || typeof value !== 'object' ||
      !Object.hasOwn(value, 'question') || !Object.hasOwn(value, 'options'))) return raw
  const questions = list.map(q => {
    if (!Array.isArray(q?.options) || q.options.length <= MIN_OPTIONS || q.options.length > MAX_OPTIONS + 1) return q
    const last = q.options.at(-1)
    const label = last && typeof last === 'object' && Object.keys(last).length === 1 ? last.label : last
    if (label !== 'Other' && label !== 'Type something.' && label !== CUSTOM_OPTION_LABEL) return q
    return { ...q, options: q.options.slice(0, -1) }
  })
  return value === root ? { questions } : { ...root, questions }
}

/** 清洗并校验工具参数；不信任直接调用 execute 时传入的对象。 */
export function normalizeAndValidate(raw: unknown): ValidationResult {
  raw = questionArgs(raw)
  const input = raw && typeof raw === 'object' ? (raw as { questions?: unknown }) : {}
  const rawQuestions = Array.isArray(input.questions) ? input.questions : []
  if (rawQuestions.length === 0) return fail('no_questions', '问题列表不能为空（至少需要 1 题）')
  if (rawQuestions.length > MAX_QUESTIONS)
    return fail('too_many_questions', `一次最多询问 ${MAX_QUESTIONS} 题`)
  if (Object.keys(input).some(key => key !== 'questions'))
    return fail('invalid_root', '顶层只接受 questions 数组')

  const questions: QuestionData[] = []
  for (let i = 0; i < rawQuestions.length; i++) {
    const rawQ = rawQuestions[i]
    if (!rawQ || typeof rawQ !== 'object') {
      return fail('empty_question', `第 ${i + 1} 题格式无效`, questions)
    }
    const q = rawQ as { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown }
    if (Object.keys(q).some(k => !Object.hasOwn(QuestionSchema.properties, k)) ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        (q.header !== undefined && typeof q.header !== 'string'))
      return fail('invalid_field', `请检查第 ${i + 1} 题的字段名和类型，multiSelect 须为布尔值`, questions)
    const question = sanitizeMultiline(q.question)
    if (!question) return fail('empty_question', `第 ${i + 1} 题的问题文本不能为空`, questions)
    const header = sanitizeInline(q.header) || `Q${i + 1}`
    if (charLength(header) > MAX_HEADER_LENGTH) {
      return fail(
        'header_too_long',
        `第 ${i + 1} 题的页签标签不能超过 ${MAX_HEADER_LENGTH} 个字符`,
        questions,
      )
    }
    if (!Array.isArray(q.options) || q.options.length < MIN_OPTIONS) {
      return fail('empty_options', `第 ${i + 1} 题至少需要 ${MIN_OPTIONS} 个选项`, questions)
    }
    if (q.options.length > MAX_OPTIONS) {
      return fail('too_many_options', `第 ${i + 1} 题最多允许 ${MAX_OPTIONS} 个选项`, questions)
    }

    const options: NormalizedOption[] = []
    const labels: string[] = []
    for (let j = 0; j < q.options.length; j++) {
      const rawO = typeof q.options[j] === 'string' ? { label: q.options[j] } : q.options[j]
      if (!rawO || typeof rawO !== 'object') {
        return fail('invalid_option', `第 ${i + 1} 题的第 ${j + 1} 个选项格式无效`, questions)
      }
      const o = rawO as { label?: unknown; description?: unknown; preview?: unknown }
      if (Object.keys(o).some(key => !['label', 'description', 'preview'].includes(key)) ||
          (o.description !== undefined && typeof o.description !== 'string') ||
          (o.preview !== undefined && typeof o.preview !== 'string'))
        return fail('invalid_option', `请检查第 ${i + 1} 题第 ${j + 1} 个选项的字段名和类型`, questions)
      const label = sanitizeInline(o.label)
      if (!label) return fail('invalid_option', `第 ${i + 1} 题的第 ${j + 1} 个选项缺少标签`, questions)
      if (charLength(label) > MAX_LABEL_LENGTH) {
        return fail(
          'label_too_long',
          `第 ${i + 1} 题的选项标签不能超过 ${MAX_LABEL_LENGTH} 个字符`,
          questions,
        )
      }
      labels.push(label)
      const description = sanitizeMultiline(o.description)
      const preview = sanitizeText(o.preview, true).replace(/^\n+|\n+$/g, '')
      options.push({
        label,
        ...(description ? { description } : {}),
        ...(preview.trim() ? { preview } : {}),
      })
    }

    // 保留标签优先于重名检查（与旧 rpiv 约定一致）。
    const reserved = new Set<string>(RESERVED_LABELS)
    if (labels.some((label) => reserved.has(label))) {
      return fail(
        'reserved_label',
        `第 ${i + 1} 题使用了保留标签（${RESERVED_LABELS.join('、')}）`,
        questions,
      )
    }
    if (new Set(labels).size !== labels.length) {
      return fail('duplicate_option_label', `第 ${i + 1} 题的选项标签不能重复`, questions)
    }

    if (questions.some((existing) => existing.question === question)) {
      return fail('duplicate_question', '同一问卷内的问题文本不能重复', questions)
    }
    questions.push({ question, header, options, multiSelect: q.multiSelect === true })
  }
  return { ok: true, questions, args: raw as QuestionParams }
}
