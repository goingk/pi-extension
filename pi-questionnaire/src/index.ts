import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import {
  type ExecutionOutcome,
  type QuestionnaireDetails,
  QuestionParamsSchema,
  normalizeAndValidate,
} from './types.ts'
import { buildAbortedDetails, buildUnavailableDetails } from './state.ts'
import { buildToolResult } from './result.ts'
import { hasDialogUI, runRpcQuestionnaire } from './rpc.ts'
import { renderAskCall, renderAskResult, runTuiQuestionnaire } from './tui.ts'

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'

const TOOL_DESCRIPTION = `向用户展示一份结构化问卷并等待其回答。适用于澄清需求、确认方案或让用户在互斥/可多选的选项之间做决定。

参数约定：
- questions: 1-4 题；每题包含 question（完整问题）、header（简短页签，最多 16 字符）、options（2-4 个选项，每个含 label≤60 字符，可选 description 与 preview）以及可选 multiSelect。
- 每道题都会自动追加「自定义回答…」行，用户可输入自己的文本；不要自行添加该选项。
- 单选题的 answer 为字符串；多选题的 answer 为字符串数组（勾选的选项标签与可选自定义文本）。
- 问卷支持多题页切换、单题备注、全局备注、审阅后提交或取消；未回答的题会明确标记。
- 返回内容中的稳定编号 Q<toolCallId>#<题号>（第一题 #1）可在后续任务里引用。
- 在无交互界面或调用被中止时，工具会明确返回 unavailable/cancelled，不会伪造用户回答。`

const PROMPT_GUIDELINES = [
  '当缺少用户偏好、范围或方案选择会阻碍工作，且答案适合用选项表达时，使用 ask_user_question 向用户提问。',
  '使用 ask_user_question 时把相关问题合并到一次调用（1-4 题），每题给出 2-4 个清晰选项并简述取舍；用户始终可以自定义回答。',
  'ask_user_question 的结果会用 Q<toolCallId>#题号 标记每道题并列出未回答项；引用回答时使用这些编号，不要编造未回答内容。',
  '如果 ask_user_question 返回 unavailable 或 cancelled，不要把结果当作已回答，也不要在用户未回答时自行选择默认选项。',
]

async function executeQuestionnaire(
  toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
): Promise<ReturnType<typeof buildToolResult>> {
  const validation = normalizeAndValidate(params)
  if (!validation.ok) {
    const questions = validation.questions
    const outcome: ExecutionOutcome = {
      details: buildUnavailableDetails(questions),
      reason: 'invalid',
      message: validation.message,
    }
    return buildToolResult(outcome, questions, toolCallId)
  }

  const questions = validation.questions
  if (signal?.aborted) {
    return buildToolResult(
      { details: buildAbortedDetails(questions), reason: 'aborted' },
      questions,
      toolCallId,
    )
  }
  if (!ctx.hasUI) {
    return buildToolResult(
      { details: buildUnavailableDetails(questions), reason: 'no-ui' },
      questions,
      toolCallId,
    )
  }

  let outcome: ExecutionOutcome
  if (ctx.mode === 'tui') {
    outcome = await runTuiQuestionnaire(ctx.ui, questions, signal)
  } else if (ctx.mode === 'rpc' || hasDialogUI(ctx.ui)) {
    if (!hasDialogUI(ctx.ui)) {
      outcome = {
        details: buildUnavailableDetails(questions),
        reason: 'ui-error',
        message: '当前 RPC 宿主缺少内置 select/input 对话能力',
      }
    } else {
      try {
        outcome = await runRpcQuestionnaire(ctx.ui, questions, signal)
      } catch (error) {
        if (signal?.aborted) {
          outcome = { details: buildAbortedDetails(questions), reason: 'aborted' }
        } else {
          const message = error instanceof Error ? error.message : String(error)
          outcome = { details: buildUnavailableDetails(questions), reason: 'ui-error', message }
        }
      }
    }
  } else {
    outcome = {
      details: buildUnavailableDetails(questions),
      reason: 'ui-error',
      message: '当前运行模式没有可用的交互界面',
    }
  }

  if (signal?.aborted) {
    outcome = { details: buildAbortedDetails(questions), reason: 'aborted' }
  }
  return buildToolResult(outcome, questions, toolCallId)
}

export default function askUserQuestionExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: ASK_USER_QUESTION_TOOL_NAME,
    label: '询问用户',
    description: TOOL_DESCRIPTION,
    promptSnippet: '向用户提出 1-4 道带选项的问卷并获取结构化回答',
    promptGuidelines: PROMPT_GUIDELINES,
    exposure: 'model-only',
    executionMode: 'sequential',
    parameters: QuestionParamsSchema,

    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      return executeQuestionnaire(toolCallId, params, signal, ctx)
    },

    renderCall(args, theme) {
      return renderAskCall(args, theme)
    },

    renderResult(result, options, theme, context) {
      return renderAskResult(
        result as { content?: Array<{ type?: string; text?: string }>; details?: QuestionnaireDetails },
        options,
        theme,
        context,
      )
    },
  })

  // 非交互运行（print/json 等）不向模型暴露该工具；直接调用 execute 仍有 unavailable 兜底。
  if (
    typeof pi.on === 'function' &&
    typeof pi.getActiveTools === 'function' &&
    typeof pi.setActiveTools === 'function'
  ) {
    pi.on('before_agent_start', (_event, ctx) => {
      const active = pi.getActiveTools()
      const hasTool = active.includes(ASK_USER_QUESTION_TOOL_NAME)
      if (!ctx.hasUI && hasTool) {
        pi.setActiveTools(active.filter((name) => name !== ASK_USER_QUESTION_TOOL_NAME))
      }
    })
  }
}
