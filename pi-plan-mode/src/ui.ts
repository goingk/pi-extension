import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ReviewAction, ReviewData } from './ui-types.ts'
import { normalizeReviewAction, normalizeReviewData } from './ui-text.ts'
import { ReviewComponent } from './ui-review.ts'
import { reviewWithBuiltinDialogs } from './ui-rpc.ts'

export type { ReviewAction, ReviewData } from './ui-types.ts'
export { updatePanel } from './common/panel.ts'

export async function review(
  ctx: ExtensionContext,
  plan: ReviewData,
  readOnly = false,
): Promise<ReviewAction> {
  if (!ctx?.hasUI || !ctx.ui) return 'back'
  const isReadOnly = readOnly === true
  const data = normalizeReviewData(plan)

  if (ctx.mode !== 'rpc' && typeof ctx.ui.custom === 'function') {
    try {
      const action = await ctx.ui.custom<ReviewAction>(
        (tui, theme, _keybindings, done) => new ReviewComponent(tui, theme, data, isReadOnly, done),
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
    return reviewWithBuiltinDialogs(ctx, data, isReadOnly)
  }
  return 'back'
}
