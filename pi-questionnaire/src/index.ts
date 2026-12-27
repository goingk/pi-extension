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

const TOOL_DESCRIPTION = 'Ask 1-4 distinct questions with 2-4 choices each. Custom input is automatic. Answers are JSON strings or arrays for multi-select. Keep Q<callId>#1 references and per-question and global notes. Unanswered, cancelled or unavailable gives no consent.'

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
      error: validation.error,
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
  pi.events?.on?.('pi:tool-info:zh', (event) => {
    const { reply } = (event ?? {}) as { reply?: unknown }
    if (typeof reply === 'function') reply({ [ASK_USER_QUESTION_TOOL_NAME]: '向用户提问，收集选项、自定义回答和备注' })
  })
  pi.registerTool({
    name: ASK_USER_QUESTION_TOOL_NAME,
    label: '询问用户',
    description: TOOL_DESCRIPTION,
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
