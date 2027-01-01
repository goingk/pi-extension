import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import {
  type ExecutionOutcome,
  type QuestionnaireDetails,
  type QuestionParams,
  QuestionParamsSchema,
  normalizeAndValidate,
  validationHint,
} from './types.ts'
import { buildAbortedDetails, buildUnavailableDetails } from './state.ts'
import { buildToolResult, compactAnswer } from './result.ts'
import { hasDialogUI, runRpcQuestionnaire } from './rpc.ts'
import { renderAskCall, renderAskResult, runTuiQuestionnaire } from './tui.ts'

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'

const TOOL_DESCRIPTION = 'Ask 1-4 distinct questions, each with 2-4 unique choices. Prefer strings, omit headers. Custom input built in. Honor per-question and global notes. No answer means no consent.'

function interactive(ctx: Pick<ExtensionToolContext, 'hasUI' | 'mode' | 'ui'>) {
  if (!ctx.hasUI || ctx.mode === 'print' || ctx.mode === 'json') return false
  return ctx.mode === 'tui' ? typeof ctx.ui?.custom === 'function' : hasDialogUI(ctx.ui)
}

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
  if (!interactive(ctx)) {
    const noUI = !ctx.hasUI || ctx.mode === 'print' || ctx.mode === 'json'
    return buildToolResult(
      { details: buildUnavailableDetails(questions), reason: noUI ? 'no-ui' : 'ui-error' },
      questions,
      toolCallId,
    )
  }

  let outcome: ExecutionOutcome
  try {
    outcome = ctx.mode === 'tui'
      ? await runTuiQuestionnaire(ctx.ui, questions, signal)
      : await runRpcQuestionnaire(ctx.ui, questions, signal)
  } catch {
    outcome = { details: buildUnavailableDetails(questions), reason: 'ui-error' }
  }

  if (signal?.aborted) {
    outcome = { details: buildAbortedDetails(questions), reason: 'aborted' }
  }
  return buildToolResult(outcome, questions, toolCallId)
}

export default function askUserQuestionExtension(pi: ExtensionAPI): void {
  // Hide per request without permanently removing the tool from the user's selection.
  let available = false
  pi.on?.('before_agent_start', (_, ctx) => { available = interactive(ctx) })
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
    prepareLoadout: () => ({ hiddenDeclarations: available ? [] : [ASK_USER_QUESTION_TOOL_NAME] }),
    prepareArguments(raw) {
      // Validate before Pi can coerce option labels or a string-valued multiSelect.
      const parsed = normalizeAndValidate(raw)
      if (!parsed.ok) throw Error(validationHint(parsed.error, parsed.questions.length))
      return raw as QuestionParams
    },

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

  // Only omit repeated questions while their original call is in this request.
  pi.on?.('context_with_system', ({ messages }) => {
    const calls = new Map<string, unknown>()
    let projected: typeof messages | undefined
    for (const [i, m] of messages.entries()) {
      if (m.role === 'assistant') {
        for (const part of m.content) {
          if (part.type === 'toolCall' && part.name === ASK_USER_QUESTION_TOOL_NAME)
            calls.set(part.id, part.arguments)
        }
      } else if (m.role === 'toolResult' && m.toolName === ASK_USER_QUESTION_TOOL_NAME && !m.isError &&
          m.content.length === 1 && m.content[0].type === 'text' && calls.has(m.toolCallId)) {
        const text = compactAnswer(calls.get(m.toolCallId), m.toolCallId, m.details, m.content[0].text)
        if (text === undefined) continue
        projected ??= messages.slice()
        projected[i] = { ...m, content: [{ ...m.content[0], text }] }
      }
    }
    if (projected) return { messages: projected }
  })
}
