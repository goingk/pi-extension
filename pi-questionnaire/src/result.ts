import {
  type AnswerDetail,
  type ExecutionOutcome,
  type QuestionData,
  type QuestionnaireDetails,
  sanitizeInline,
  sanitizeMultiline,
  questionRef,
  safeCallId,
} from './types.ts'

export interface ToolResult {
  content: [{ type: 'text'; text: string }]
  details: QuestionnaireDetails
}

function formatAnswer(answer: AnswerDetail['answer']): string {
  return Array.isArray(answer)
    ? answer.map((part) => sanitizeMultiline(part)).join('、')
    : sanitizeMultiline(answer)
}

function unansweredRefs(questions: readonly QuestionData[], toolCallId: string): string {
  return questions.map((_, i) => questionRef(toolCallId, i)).join('、')
}

function buildAnsweredText(
  outcome: ExecutionOutcome,
  questions: readonly QuestionData[],
  toolCallId: string,
): string {
  const { details } = outcome
  const byIndex = new Map(details.answers.map((answer) => [answer.questionIndex, answer]))
  const lines: string[] = []
  lines.push('用户已提交问卷回答。')
  lines.push(`每题引用编号为 Q${safeCallId(toolCallId)}#题号（例如 ${questionRef(toolCallId, 0)}）。`)
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    const ref = questionRef(toolCallId, i)
    const answer = byIndex.get(i)
    lines.push('')
    lines.push(`[${ref}] 问题：${sanitizeMultiline(q.question)}`)
    if (answer) {
      lines.push(`回答：${formatAnswer(answer.answer)}`)
      const notes = answer.notes ? sanitizeMultiline(answer.notes) : ''
      if (notes) lines.push(`单题备注：${notes}`)
    } else {
      lines.push('回答：（未回答）')
    }
  }
  if (details.globalNote) {
    lines.push('')
    lines.push(`全局备注：${sanitizeMultiline(details.globalNote)}`)
  }
  if (details.unanswered.length > 0) {
    lines.push('')
    lines.push(
      `未回答题号：${details.unanswered.map((i) => questionRef(toolCallId, i)).join('、')}。标记为未回答的题目没有答案，不要推测或视为已回答。`,
    )
  }
  lines.push('')
  lines.push('请使用上述稳定编号引用对应问答。')
  return lines.join('\n')
}

function buildUnavailableText(
  outcome: ExecutionOutcome,
  questions: readonly QuestionData[],
  toolCallId: string,
): string {
  if (outcome.reason === 'invalid') {
    return `输入无效：${sanitizeInline(outcome.message ?? '参数未通过校验')}。问卷没有显示，用户没有看到这些问题，也没有回答。请不要把本次调用当作回答。`
  }
  if (outcome.reason === 'ui-error') {
    return `问卷界面不可用：${sanitizeInline(outcome.message ?? '无法打开交互界面')}。用户没有看到这些问题，也没有回答。请不要把本次调用当作回答，可改用普通文本向用户提问。`
  }
  const refs = questions.length > 0 ? `（未回答编号：${unansweredRefs(questions, toolCallId)}）` : ''
  return `工具不可用：当前运行模式没有可用的交互界面，用户没有看到这些问题，也没有回答${refs}。请不要把本次调用当作回答，也不要自行选择默认选项；如需用户输入，请改用普通文本提问。`
}

export function buildToolResult(
  outcome: ExecutionOutcome,
  questions: readonly QuestionData[],
  toolCallId: string,
): ToolResult {
  const { details } = outcome
  let text: string
  if (details.status === 'answered') {
    text = buildAnsweredText(outcome, questions, toolCallId)
  } else if (details.status === 'unavailable') {
    text = buildUnavailableText(outcome, questions, toolCallId)
  } else if (outcome.reason === 'aborted') {
    const refs = questions.length > 0 ? `未回答编号：${unansweredRefs(questions, toolCallId)}。` : ''
    text = `操作已中止：在用户提交之前调用被取消，用户没有回答这些问题。${refs}请不要把中止当作回答。`
  } else {
    const refs = questions.length > 0 ? `未回答编号：${unansweredRefs(questions, toolCallId)}。` : ''
    text = `用户取消了问卷，没有提交任何回答。${refs}请不要把取消当作已回答。`
  }
  return { content: [{ type: 'text', text }], details }
}
