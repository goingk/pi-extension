import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ReviewAction } from './ui-types.ts'
import {
  type DetailDocument,
  type DetailLoadResult,
  type NormalizedReviewData,
  buildRpcPages,
  decisionDetailDocument,
  formatRpcDetailTitle,
  formatRpcPageTitle,
  getReviewActions,
  paginateDetailDocument,
  sanitizeSingleLine,
  sanitizeText,
  taskDetailDocument,
  truncateWidth,
} from './ui-text.ts'

type SubResult = 'ok' | 'cancel'
type ConfirmResult = 'yes' | 'no' | 'unavailable'

function detailLabel(text: string, width: number): string {
  return truncateWidth(sanitizeSingleLine(text), width)
}

/** Built-in select/confirm review flow for RPC and hosts without custom component support. */
export async function reviewWithBuiltinDialogs(
  ctx: ExtensionContext,
  plan: NormalizedReviewData,
  getDetail: (id: string) => string,
  readOnly: boolean,
): Promise<ReviewAction> {
  if (!ctx?.hasUI || !ctx.ui || typeof ctx.ui.select !== 'function') return 'back'
  const ui = ctx.ui
  const detailCache = new Map<string, DetailLoadResult>()

  const select = async (title: string, options: string[]): Promise<string | undefined> => {
    try {
      const value = await ui.select(title, options)
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }
  const confirm = async (title: string, message: string): Promise<ConfirmResult> => {
    if (typeof ui.confirm !== 'function') return 'unavailable'
    try {
      const value = await ui.confirm(title, message)
      if (value === true) return 'yes'
      if (value === false) return 'no'
      return 'unavailable'
    } catch {
      return 'unavailable'
    }
  }
  const loadDetail = (sourceId: string): DetailLoadResult => {
    const cached = detailCache.get(sourceId)
    if (cached) return cached
    let result: DetailLoadResult
    try {
      const value = typeof getDetail === 'function' ? getDetail(sourceId) : ''
      result = { text: sanitizeText(typeof value === 'string' ? value : value == null ? '' : String(value)) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result = { error: sanitizeSingleLine(message) || '未知错误' }
    }
    detailCache.set(sourceId, result)
    return result
  }

  const browseDetailPages = async (document: DetailDocument): Promise<SubResult> => {
    const pages = paginateDetailDocument(document)
    let pageIndex = 0
    while (true) {
      const page = pages[pageIndex]
      if (!page) return 'cancel'
      const options: string[] = []
      if (pageIndex < pages.length - 1) options.push('下一页')
      if (pageIndex > 0) options.push('上一页')
      options.push('返回')
      const choice = await select(formatRpcDetailTitle(document, page, pageIndex, pages.length), options)
      if (choice === undefined) return 'cancel'
      if (choice === '下一页' && pageIndex < pages.length - 1) {
        pageIndex += 1
        continue
      }
      if (choice === '上一页' && pageIndex > 0) {
        pageIndex -= 1
        continue
      }
      if (choice === '返回') return 'ok'
      return 'cancel'
    }
  }

  const browseTasks = async (): Promise<SubResult> => {
    const pageSize = 8
    const pageCount = Math.max(1, Math.ceil(plan.tasks.length / pageSize))
    let pageIndex = 0
    while (true) {
      const start = pageIndex * pageSize
      const end = Math.min(plan.tasks.length, start + pageSize)
      const optionToIndex = new Map<string, number>()
      const options: string[] = []
      if (end < plan.tasks.length) options.push('下一页')
      if (pageIndex > 0) options.push('上一页')
      for (let index = start; index < end; index++) {
        const task = plan.tasks[index]
        if (!task) continue
        const label = `${index + 1}. ${detailLabel(task.title, 54)}`
        options.push(label)
        optionToIndex.set(label, index)
      }
      options.push('返回')
      const title = [
        `【任务详情】选择任务（${pageIndex + 1}/${pageCount}）`,
        plan.title,
        '',
        `共 ${plan.tasks.length} 项。只在打开某条任务时读取其详细内容。`,
        '请选择下方任务或返回：',
      ].join('\n')
      const choice = await select(title, options)
      if (choice === undefined) return 'cancel'
      if (choice === '下一页') {
        if (pageIndex >= pageCount - 1) return 'cancel'
        pageIndex += 1
        continue
      }
      if (choice === '上一页') {
        if (pageIndex <= 0) return 'cancel'
        pageIndex -= 1
        continue
      }
      if (choice === '返回') return 'ok'
      const index = optionToIndex.get(choice)
      if (index === undefined) return 'cancel'
      const task = plan.tasks[index]
      if (!task) return 'cancel'
      const result = await browseDetailPages(taskDetailDocument(plan, index, loadDetail(task.sourceId)))
      if (result === 'cancel') return 'cancel'
    }
  }

  const browseDecisions = async (): Promise<SubResult> => {
    const pageSize = 8
    const pageCount = Math.max(1, Math.ceil(plan.decisions.length / pageSize))
    let pageIndex = 0
    while (true) {
      const start = pageIndex * pageSize
      const end = Math.min(plan.decisions.length, start + pageSize)
      const optionToIndex = new Map<string, number>()
      const options: string[] = []
      if (end < plan.decisions.length) options.push('下一页')
      if (pageIndex > 0) options.push('上一页')
      for (let index = start; index < end; index++) {
        const decision = plan.decisions[index]
        if (!decision) continue
        const label = `${index + 1}. [${detailLabel(decision.id, 18)}] ${detailLabel(decision.text, 42)}`
        options.push(label)
        optionToIndex.set(label, index)
      }
      options.push('返回')
      const title = [
        `【关键决策】选择决策（${pageIndex + 1}/${pageCount}）`,
        plan.title,
        '',
        `共 ${plan.decisions.length} 项。选择后查看完整决策与补充说明。`,
        '请选择下方决策或返回：',
      ].join('\n')
      const choice = await select(title, options)
      if (choice === undefined) return 'cancel'
      if (choice === '下一页') {
        if (pageIndex >= pageCount - 1) return 'cancel'
        pageIndex += 1
        continue
      }
      if (choice === '上一页') {
        if (pageIndex <= 0) return 'cancel'
        pageIndex -= 1
        continue
      }
      if (choice === '返回') return 'ok'
      const index = optionToIndex.get(choice)
      if (index === undefined) return 'cancel'
      const decision = plan.decisions[index]
      if (!decision) return 'cancel'
      const result = await browseDetailPages(
        decisionDetailDocument(plan, index, loadDetail(decision.sourceId)),
      )
      if (result === 'cancel') return 'cancel'
    }
  }

  const chooseAction = async (): Promise<ReviewAction | 'continue'> => {
    const infos = getReviewActions(readOnly)
    const options = infos.map((info) => info.label)
    const title = [
      readOnly ? '选择只读操作' : '选择审阅操作',
      '',
      ...infos.map(
        (info, index) =>
          `${index + 1}. ${info.label}${info.dangerous ? ' [危险]' : ''} — ${info.description}`,
      ),
      '',
      '请选择下方操作：',
    ].join('\n')
    const selected = await select(title, options)
    if (selected === undefined) return 'back'
    const info = infos.find((item) => item.label === selected)
    if (!info) return 'back'
    if (info.dangerous) {
      const confirmed = await confirm(
        '确认危险操作',
        `${info.label}\n${info.description}\n\n确认后才会离开审阅；审阅界面本身不会保存或执行任何操作。`,
      )
      if (confirmed === 'no') return 'continue'
      if (confirmed !== 'yes') return 'back'
    }
    return info.action
  }

  const pages = buildRpcPages(plan)
  let pageIndex = 0
  while (true) {
    const page = pages[pageIndex]
    if (!page) return 'back'
    const options: string[] = []
    if (pageIndex < pages.length - 1) options.push('下一页')
    if (pageIndex > 0) options.push('上一页')
    if (plan.tasks.length > 0) options.push('打开任务详情…')
    if (plan.decisions.length > 0) options.push('打开决策详情…')
    options.push(readOnly ? '选择只读操作…' : '选择审阅操作…')
    options.push('返回')

    const choice = await select(formatRpcPageTitle(plan, page, pageIndex, pages.length), options)
    if (choice === undefined || choice === '返回') return 'back'
    if (!options.includes(choice)) return 'back'
    if (choice === '下一页') {
      if (pageIndex >= pages.length - 1) return 'back'
      pageIndex += 1
      continue
    }
    if (choice === '上一页') {
      if (pageIndex <= 0) return 'back'
      pageIndex -= 1
      continue
    }
    if (choice === '打开任务详情…') {
      const result = await browseTasks()
      if (result === 'cancel') return 'back'
      continue
    }
    if (choice === '打开决策详情…') {
      const result = await browseDecisions()
      if (result === 'cancel') return 'back'
      continue
    }
    if (choice === '选择审阅操作…' || choice === '选择只读操作…') {
      const action = await chooseAction()
      if (action === 'continue') continue
      return action
    }
    return 'back'
  }
}
