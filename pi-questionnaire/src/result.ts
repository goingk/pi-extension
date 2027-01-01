import {
  type AnswerDetail,
  type ExecutionOutcome,
  type QuestionData,
  type QuestionnaireDetails,
  sanitizeMultiline,
  normalizeAndValidate,
  validationHint,
  questionRef,
  safeCallId,
} from './types.ts'

export interface ToolResult {
  content: [{ type: 'text'; text: string }]
  details: QuestionnaireDetails
}

function formatAnswer(answer: AnswerDetail['answer']): string {
  return JSON.stringify(Array.isArray(answer) ? answer.map(sanitizeMultiline) : sanitizeMultiline(answer))
}

function formatNote(note: string): string {
  const text = sanitizeMultiline(note)
  return text.includes('\n') ? JSON.stringify(text) : text
}

function submittedText(
  details: QuestionnaireDetails, questions: readonly QuestionData[], toolCallId: string, compact = false,
): string {
  const sharedId = compact && questions.length > 1
  const lines: string[] = sharedId ? ['Q' + safeCallId(toolCallId)] : []
  const answers = new Map(details.answers.map(answer => [answer.questionIndex, answer]))
  questions.forEach((q, i) => {
    const answer = answers.get(i)
    const notes = answer?.notes ?? details.unansweredNotes?.[i]
    const ref = sharedId ? '#' + (i + 1) + ' ' : '[' + questionRef(toolCallId, i) + '] '
    const value = answer ? formatAnswer(answer.answer) : 'Unanswered (no consent)'
    if (compact) lines.push(ref + value)
    else lines.push(ref + sanitizeMultiline(q.question), answer ? 'Answer: ' + value : value)
    if (notes) lines.push('Note: ' + formatNote(notes))
  })
  if (details.globalNote) lines.push('Global note: ' + formatNote(details.globalNote))
  return lines.join('\n')
}

function unansweredRefs(questions: readonly QuestionData[], id: string) {
  return 'Unanswered: ' + questions.map((_, i) => questionRef(id, i)).join(', ')
}

// Only replace a canonical receipt paired with its visible call. Never restore redacted text.
export function compactAnswer(raw: unknown, id: string, data: unknown, text: string): string | undefined {
  const details = data as QuestionnaireDetails | undefined
  if (!Array.isArray(details?.answers)) return
  try {
    const parsed = normalizeAndValidate(raw)
    if (!parsed.ok) return
    if (details.status !== 'answered') {
      const statuses = details.status === 'cancelled' ? ['Aborted', 'Cancelled']
        : details.status === 'unavailable' ? ['No interactive UI', 'Questionnaire UI unavailable'] : []
      for (const status of statuses) {
        const summary = status + '. No answers or consent.'
        if (text === summary + '\n' + unansweredRefs(parsed.questions, id)) return summary
      }
      return
    }
    if (submittedText(details, parsed.questions, id) === text)
      return submittedText(details, parsed.questions, id, true)
  } catch {
    // Malformed records from other extensions must not interrupt the session.
  }
}

export function buildToolResult(
  outcome: ExecutionOutcome,
  questions: readonly QuestionData[],
  toolCallId: string,
): ToolResult {
  const { details, reason } = outcome
  const lines: string[] = []
  let uiMessage: string | undefined
  if (details.status === 'answered') {
    lines.push(submittedText(details, questions, toolCallId))
  } else {
    let status: string
    if (reason === 'invalid') {
      status = 'Invalid input: ' + (outcome.error ?? 'invalid parameters')
      if (outcome.error) status += '. ' + validationHint(outcome.error, questions.length).replace(/\.$/, '')
      uiMessage = '输入无效 · ' + (outcome.message ?? '请检查问卷参数')
    } else if (details.status === 'unavailable') {
      status = reason === 'no-ui' ? 'No interactive UI' : 'Questionnaire UI unavailable'
      uiMessage = reason === 'no-ui' ? '当前模式无法交互' : '问卷界面不可用'
    } else {
      status = reason === 'aborted' ? 'Aborted' : 'Cancelled'
      uiMessage = reason === 'aborted' ? '已中止' : '已取消'
    }
    lines.push(status + '. No answers or consent.')
    if (questions.length) lines.push(unansweredRefs(questions, toolCallId))
  }
  return { content: [{ type: 'text', text: lines.join('\n') }], details: uiMessage ? { ...details, uiMessage } : details }
}
