import {
  type AnswerDetail,
  type ExecutionOutcome,
  type QuestionData,
  type QuestionnaireDetails,
  sanitizeMultiline,
  questionRef,
} from './types.ts'

export interface ToolResult {
  content: [{ type: 'text'; text: string }]
  details: QuestionnaireDetails
}

function formatAnswer(answer: AnswerDetail['answer']): string {
  return JSON.stringify(Array.isArray(answer) ? answer.map(sanitizeMultiline) : sanitizeMultiline(answer))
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
    const answers = new Map(details.answers.map((answer) => [answer.questionIndex, answer]))
    questions.forEach((q, i) => {
      const answer = answers.get(i)
      const notes = answer?.notes ?? details.unansweredNotes?.[i]
      lines.push(`[${questionRef(toolCallId, i)}] ${sanitizeMultiline(q.question)}`)
      lines.push(answer ? 'Answer: ' + formatAnswer(answer.answer) : 'Unanswered (no consent)')
      if (notes) lines.push('Note: ' + sanitizeMultiline(notes))
    })
    if (details.globalNote) lines.push('Global note: ' + sanitizeMultiline(details.globalNote))
  } else {
    let status: string
    if (reason === 'invalid') {
      status = 'Invalid input: ' + (outcome.error ?? 'invalid parameters')
      uiMessage = '输入无效 · ' + (outcome.message ?? '请检查问卷参数')
    } else if (details.status === 'unavailable') {
      status = reason === 'no-ui' ? 'No interactive UI' : 'Questionnaire UI unavailable'
      uiMessage = reason === 'no-ui' ? '当前模式无法交互' : '问卷界面不可用'
    } else {
      status = reason === 'aborted' ? 'Aborted' : 'Cancelled'
      uiMessage = reason === 'aborted' ? '已中止' : '已取消'
    }
    lines.push(status + '. No answers or consent.')
    if (questions.length) lines.push('Unanswered: ' + questions.map((_, i) => questionRef(toolCallId, i)).join(', '))
  }
  return { content: [{ type: 'text', text: lines.join('\n') }], details: uiMessage ? { ...details, uiMessage } : details }
}
