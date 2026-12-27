import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ReviewAction, ReviewData } from './ui-types.ts'
import { normalizeReviewAction, normalizeReviewData } from './ui-text.ts'
import { ReviewComponent } from './ui-review.ts'
import { reviewWithBuiltinDialogs } from './ui-rpc.ts'

export type { ReviewAction, ReviewData } from './ui-types.ts'
export { updatePanel } from './common/panel.ts'

const MAX_CARD_HEIGHT = 38

export async function review(
  ctx: ExtensionContext,
  plan: ReviewData,
  getTaskDetail: (id: string) => string,
  readOnly = false,
): Promise<ReviewAction> {
  if (!ctx?.hasUI || !ctx.ui) return 'back'
  const isReadOnly = readOnly === true
  const taskDetailLoader = typeof getTaskDetail === 'function' ? getTaskDetail : () => ''

  if (ctx.mode !== 'rpc' && typeof ctx.ui.custom === 'function') {
    try {
      const action = await ctx.ui.custom<ReviewAction>(
        (tui, theme, _keybindings, done) => {
          const terminalRows = Math.max(1, Math.floor(tui.terminal?.rows ?? 24))
          const maxHeight = Math.max(
            1,
            Math.min(MAX_CARD_HEIGHT, Math.floor(terminalRows * 0.94), Math.max(1, terminalRows - 2)),
          )
          return new ReviewComponent(tui, theme, plan, taskDetailLoader, isReadOnly, done, maxHeight)
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: 'center',
            width: '94%',
            maxHeight: '94%',
            margin: 1,
          },
        },
      )
      return normalizeReviewAction(action, isReadOnly)
    } catch {
      // Fall through to built-in dialogs when an overlay host cannot render custom components.
    }
  }

  if (typeof ctx.ui.select === 'function') {
    return reviewWithBuiltinDialogs(ctx, normalizeReviewData(plan), taskDetailLoader, isReadOnly)
  }
  return 'back'
}
