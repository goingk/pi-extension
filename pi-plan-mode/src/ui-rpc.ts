import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ReviewAction, ReviewData } from './ui-types.ts'
import { getReviewActions, paginateRpcLines, wrapDisplayText } from './ui-text.ts'

/** Hosts without a custom overlay can review the same document using native dialogs. */
export async function reviewWithBuiltinDialogs(
  ctx: ExtensionContext,
  plan: ReviewData,
  readOnly: boolean,
): Promise<ReviewAction> {
  const pages = paginateRpcLines(wrapDisplayText(plan.body, 72))
  const menu = readOnly ? '选择只读操作' : '选择审阅操作'
  const actions = getReviewActions(readOnly)
  let index = 0
  try {
    while (true) {
      const title = [
        `【计划审阅】计划正文（${index + 1}/${pages.length}）`,
        `${plan.title} · 第 ${plan.revision} 版 · ${plan.approved ? '已批准' : '待审阅'}`,
        '',
        ...pages[index],
      ].join('\n')
      const options: string[] = []
      if (index + 1 < pages.length) options.push('下一页')
      if (index > 0) options.push('上一页')
      options.push(menu + '…', '返回')
      const choice = await ctx.ui.select(title, options)
      if (!choice || !options.includes(choice) || choice === '返回') return 'back'
      if (choice === '下一页' || choice === '上一页') {
        index += choice === '下一页' ? 1 : -1
        continue
      }
      const selected = await ctx.ui.select(menu, actions.map(item => item.label))
      const info = actions.find(item => item.label === selected)
      if (!info) return 'back'
      if (info.dangerous) {
        const confirmed = await ctx.ui.confirm('确认执行计划', info.label + '\n' + info.description)
        if (confirmed === false) continue
        if (confirmed !== true) return 'back'
      }
      return info.action
    }
  } catch {
    return 'back'
  }
}
