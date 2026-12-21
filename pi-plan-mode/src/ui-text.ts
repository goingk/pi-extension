import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import type { ReviewAction, ReviewData, ReviewDecision, ReviewTask, ReviewTaskDetail } from './ui-types.ts'

const ESCAPE_SEQUENCES =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]?|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[\x40-\x5f]?)/g
const C1_SEQUENCES = /(?:\x9b[0-?]*[ -/]*[@-~]?|\x9d[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\)?|[\x80-\x9f])/g
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const REMAINING_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

/** Strip terminal escape sequences, control characters, and bidi overrides from untrusted text. */
export function sanitizeText(value: unknown): string {
  if (value === undefined || value === null) return ''
  let text = typeof value === 'string' ? value : String(value)
  text = text.replace(/\r\n?/g, '\n').replace(/\u0085|[\u2028\u2029]/g, '\n')
  text = text.replace(ESCAPE_SEQUENCES, '').replace(C1_SEQUENCES, '')
  text = text.replace(/\t/g, '    ')
  text = text.replace(BIDI_CONTROLS, '').replace(REMAINING_CONTROLS, '')
  return text
}

/** Sanitize text destined for a single-line title, label, badge, or dialog option. */
export function sanitizeSingleLine(value: unknown): string {
  return sanitizeText(value).replace(/\n+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

function cleanMultiline(value: unknown): string {
  return sanitizeText(value).replace(/^\n+|\n+$/g, '')
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    const text = cleanMultiline(item).trim()
    if (text) result.push(text)
  }
  return result
}

function safeCount(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(number))
}

export interface NormalizedDecision {
  id: string
  sourceId: string
  text: string
}

export interface NormalizedTask {
  id: string
  sourceId: string
  title: string
  goal?: string
  dependsOn: string[]
  detail?: ReviewTaskDetail
}

export interface NormalizedReviewData {
  title: string
  revision: number
  goal: string
  body: string
  decisions: NormalizedDecision[]
  tasks: NormalizedTask[]
  acceptance: string[]
  changes: string[]
  approved: boolean
}

export function normalizeReviewData(
  plan: ReviewData | Partial<ReviewData> | null | undefined,
): NormalizedReviewData {
  const source = (plan ?? {}) as Partial<ReviewData>
  const rawDecisions = Array.isArray(source.decisions) ? source.decisions : []
  const rawTasks = Array.isArray(source.tasks) ? source.tasks : []
  return {
    title: sanitizeSingleLine(source.title) || '未命名计划',
    revision: safeCount(source.revision),
    goal: cleanMultiline(source.goal),
    body: cleanMultiline(source.body),
    decisions: rawDecisions.map((raw, index) => {
      const decision = (raw ?? {}) as Partial<ReviewDecision>
      const sourceId =
        typeof decision.id === 'string' ? decision.id : String(decision.id ?? `decision-${index + 1}`)
      return {
        id: sanitizeSingleLine(sourceId) || `D${index + 1}`,
        sourceId,
        text: cleanMultiline(decision.text),
      }
    }),
    tasks: rawTasks.map((raw, index) => {
      const task = (raw ?? {}) as Partial<ReviewTask>
      const sourceId = typeof task.id === 'string' ? task.id : String(task.id ?? `task-${index + 1}`)
      const rawDetail = task.detail && typeof task.detail === 'object' ? task.detail : undefined
      const detail = rawDetail
        ? {
            revision: safeCount(rawDetail.revision),
            counts: {
              constraints: safeCount(rawDetail.counts?.constraints),
              suggestions: safeCount(rawDetail.counts?.suggestions),
              acceptance: safeCount(rawDetail.counts?.acceptance),
            },
          }
        : undefined
      const dependsOn = Array.isArray(task.dependsOn)
        ? task.dependsOn.map((id) => sanitizeSingleLine(id)).filter(Boolean)
        : []
      const goal = cleanMultiline(task.goal).trim()
      return {
        id: sanitizeSingleLine(sourceId) || `T${index + 1}`,
        sourceId,
        title: sanitizeSingleLine(task.title) || `任务 ${index + 1}`,
        ...(goal ? { goal } : {}),
        dependsOn,
        ...(detail ? { detail } : {}),
      }
    }),
    acceptance: cleanList(source.acceptance),
    changes: cleanList(source.changes),
    approved: source.approved === true,
  }
}

export interface ReviewActionInfo {
  action: ReviewAction
  label: string
  description: string
  dangerous: boolean
}

const ACTION_INFO: readonly ReviewActionInfo[] = [
  {
    action: 'save',
    label: '批准并仅保存',
    description: '保存已批准计划，不执行任务',
    dangerous: false,
  },
  {
    action: 'execute',
    label: '批准并在当前会话执行',
    description: '批准后将在当前会话中开始执行，并离开审阅',
    dangerous: true,
  },
  {
    action: 'fresh',
    label: '批准并新会话执行',
    description: '批准后将新建会话并开始执行，并离开审阅',
    dangerous: true,
  },
  {
    action: 'revise',
    label: '继续修改',
    description: '返回继续修改计划内容',
    dangerous: false,
  },
  {
    action: 'export',
    label: '导出计划',
    description: '导出当前计划内容',
    dangerous: false,
  },
  {
    action: 'back',
    label: '返回',
    description: '关闭审阅，不做更改',
    dangerous: false,
  },
]

export function getReviewActions(readOnly: boolean): ReviewActionInfo[] {
  return ACTION_INFO.filter((item) => !readOnly || item.action === 'export' || item.action === 'back').map(
    (item) => ({ ...item }),
  )
}

export function normalizeReviewAction(value: unknown, readOnly: boolean): ReviewAction {
  if (value === 'back' || value === 'export') return value
  if (!readOnly && (value === 'save' || value === 'execute' || value === 'fresh' || value === 'revise')) {
    return value
  }
  return 'back'
}

export function fitWidth(text: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  if (safeWidth === 0) return ''
  const cut = truncateToWidth(text, safeWidth, '…', false)
  return cut + ' '.repeat(Math.max(0, safeWidth - visibleWidth(cut)))
}

export function truncateWidth(text: string, width: number, ellipsis = '…'): string {
  const safeWidth = Math.max(0, Math.floor(width))
  if (safeWidth === 0) return ''
  return truncateToWidth(text, safeWidth, ellipsis, false)
}

export function composeSides(left: string, right: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  if (safeWidth === 0) return ''
  const rightWidth = visibleWidth(right)
  if (rightWidth >= safeWidth) return fitWidth(right, safeWidth)
  const availableLeft = safeWidth - rightWidth - 1
  if (availableLeft <= 0) return fitWidth(left, safeWidth)
  const leftCut = truncateToWidth(left, availableLeft, '…', false)
  const gap = Math.max(1, safeWidth - visibleWidth(leftCut) - rightWidth)
  return leftCut + ' '.repeat(gap) + right
}

export function wrapDisplayText(value: unknown, width: number): string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const text = sanitizeText(value)
  if (!text) return ['']
  const wrapped = wrapTextWithAnsi(text, safeWidth)
  return wrapped.length > 0 ? wrapped : ['']
}

export function textLines(value: unknown): string[] {
  const text = cleanMultiline(value)
  return text ? text.split('\n') : []
}

function indentedLines(value: unknown, indent: string): string[] {
  const lines = textLines(value)
  return lines.length > 0 ? lines.map((line) => indent + line) : [indent + '（未填写）']
}

function listLines(items: readonly string[], numbered = false): string[] {
  const result: string[] = []
  items.forEach((item, index) => {
    const lines = textLines(item)
    if (lines.length === 0) return
    const prefix = numbered ? `${index + 1}. ` : '- '
    const indent = ' '.repeat(prefix.length)
    result.push(prefix + lines[0])
    for (let lineIndex = 1; lineIndex < lines.length; lineIndex++) {
      result.push(indent + lines[lineIndex])
    }
  })
  return result
}

export interface DetailDocument {
  title: string
  subtitle: string
  lines: string[]
}

export interface DetailLoadResult {
  text?: string
  error?: string
}

export type DetailSection = 'goal' | 'body' | 'changes' | 'acceptance'

export function sectionDetailDocument(plan: NormalizedReviewData, section: DetailSection): DetailDocument {
  const edition = `${plan.title} · 第 ${plan.revision} 版`
  if (section === 'goal') {
    const lines = textLines(plan.goal)
    return { title: '目标', subtitle: edition, lines: lines.length > 0 ? lines : ['（未填写目标）'] }
  }
  if (section === 'body') {
    const lines = textLines(plan.body)
    return { title: '计划正文', subtitle: edition, lines: lines.length > 0 ? lines : ['（正文为空）'] }
  }
  if (section === 'changes') {
    const lines = listLines(plan.changes)
    return {
      title: '变更摘要',
      subtitle: `共 ${plan.changes.length} 项 · ${edition}`,
      lines: lines.length > 0 ? lines : ['（暂无变更摘要）'],
    }
  }
  const lines = listLines(plan.acceptance, true)
  return {
    title: '验收标准',
    subtitle: `共 ${plan.acceptance.length} 项 · ${edition}`,
    lines: lines.length > 0 ? lines : ['（暂无验收标准）'],
  }
}

export function taskDetailDocument(
  plan: NormalizedReviewData,
  index: number,
  result?: DetailLoadResult,
): DetailDocument {
  const task = plan.tasks[index]
  if (!task) return { title: '任务详情', subtitle: '任务不存在', lines: ['（未找到该任务）'] }
  const lines: string[] = []
  lines.push(`标题：${task.title}`, `编号：${task.id}`, '', '目标')
  if (task.goal) lines.push(...indentedLines(task.goal, '  '))
  else lines.push('  （未填写目标）')
  lines.push('', '依赖')
  if (task.dependsOn.length === 0) {
    lines.push('  无')
  } else {
    for (const dependency of task.dependsOn) {
      const match = plan.tasks.find(
        (candidate) => candidate.id === dependency || candidate.sourceId === dependency,
      )
      lines.push(match ? `  - ${match.title}（${match.id}）` : `  - ${dependency}`)
    }
  }
  lines.push('', '修订信息')
  if (task.detail) {
    lines.push(
      `  修订 r${task.detail.revision}`,
      `  约束 ${task.detail.counts.constraints} · 建议 ${task.detail.counts.suggestions} · 验收 ${task.detail.counts.acceptance}`,
    )
  } else {
    lines.push('  （无修订元数据）')
  }
  lines.push('', '详细说明')
  if (result?.error) {
    lines.push(`（读取失败：${sanitizeSingleLine(result.error)}）`)
  } else {
    const detailLines = textLines(result?.text)
    lines.push(...(detailLines.length > 0 ? detailLines : ['（暂无额外说明）']))
  }
  return {
    title: '任务详情',
    subtitle: `第 ${index + 1}/${plan.tasks.length} 项 · ${task.id} · ${plan.title}`,
    lines,
  }
}

export function decisionDetailDocument(
  plan: NormalizedReviewData,
  index: number,
  result?: DetailLoadResult,
): DetailDocument {
  const decision = plan.decisions[index]
  if (!decision) return { title: '决策详情', subtitle: '决策不存在', lines: ['（未找到该决策）'] }
  const lines: string[] = ['决策内容']
  const content = textLines(decision.text)
  lines.push(...(content.length > 0 ? content.map((line) => `  ${line}`) : ['  （空）']))
  lines.push('', '补充说明')
  if (result?.error) {
    lines.push(`（读取失败：${sanitizeSingleLine(result.error)}）`)
  } else {
    const detailLines = textLines(result?.text)
    lines.push(...(detailLines.length > 0 ? detailLines : ['（暂无额外说明）']))
  }
  return {
    title: '决策详情',
    subtitle: `第 ${index + 1}/${plan.decisions.length} 项 · ${decision.id} · ${plan.title}`,
    lines,
  }
}

export interface RpcPage {
  section: string
  lines: string[]
}

function wrapRpcLines(lines: readonly string[], width = 72): string[] {
  const result: string[] = []
  for (const line of lines) {
    const safe = sanitizeText(line)
    if (!safe) {
      result.push('')
      continue
    }
    const wrapped = wrapTextWithAnsi(safe, Math.max(1, width))
    if (wrapped.length === 0) result.push('')
    else result.push(...wrapped)
  }
  return result
}

export function paginateRpcLines(lines: readonly string[], maxLines = 14, maxChars = 1000): string[][] {
  const pages: string[][] = []
  let current: string[] = []
  let chars = 0
  for (const line of lines) {
    const cost = line.length + 1
    if (current.length > 0 && (current.length >= maxLines || chars + cost > maxChars)) {
      pages.push(current)
      current = []
      chars = 0
    }
    current.push(line)
    chars += cost
  }
  if (current.length > 0 || pages.length === 0) pages.push(current)
  return pages
}

export function paginateDetailDocument(document: DetailDocument): RpcPage[] {
  const wrapped = wrapRpcLines(document.lines)
  return paginateRpcLines(wrapped).map((lines) => ({ section: document.title, lines }))
}

export function buildRpcPages(plan: NormalizedReviewData): RpcPage[] {
  const pages: RpcPage[] = []
  const add = (section: string, lines: string[]) => {
    for (const chunk of paginateRpcLines(wrapRpcLines(lines))) pages.push({ section, lines: chunk })
  }

  const goalLines = textLines(plan.goal)
  add('计划概览', [
    `计划：${plan.title}`,
    `版本：第 ${plan.revision} 版 · 状态：${plan.approved ? '已批准' : '待审阅'}`,
    `概要：任务 ${plan.tasks.length} 个 · 决策 ${plan.decisions.length} 项 · 变更 ${plan.changes.length} 项 · 验收 ${plan.acceptance.length} 项`,
    '',
    '目标',
    ...(goalLines.length > 0 ? goalLines : ['（未填写目标）']),
  ])

  const bodyLines = textLines(plan.body)
  add('计划正文', bodyLines.length > 0 ? bodyLines : ['（正文为空）'])

  const decisionLines: string[] = []
  if (plan.decisions.length === 0) {
    decisionLines.push('（暂无关键决策）')
  } else {
    plan.decisions.forEach((decision, index) => {
      const lines = textLines(decision.text)
      decisionLines.push(`${index + 1}. [${decision.id}] ${lines[0] ?? '（空）'}`)
      for (let lineIndex = 1; lineIndex < lines.length; lineIndex++) {
        decisionLines.push(`   ${lines[lineIndex]}`)
      }
      if (index < plan.decisions.length - 1) decisionLines.push('')
    })
  }
  add('关键决策', decisionLines)

  const taskLines: string[] = []
  if (plan.tasks.length === 0) {
    taskLines.push('（暂无任务）')
  } else {
    plan.tasks.forEach((task, index) => {
      taskLines.push(`[${index + 1}] ${task.title}（${task.id}）`)
      const goal = textLines(task.goal)
      if (goal.length > 0) {
        taskLines.push(`  目标：${goal[0]}`)
        for (let lineIndex = 1; lineIndex < goal.length; lineIndex++) {
          taskLines.push(`        ${goal[lineIndex]}`)
        }
      }
      taskLines.push(`  依赖：${task.dependsOn.length > 0 ? task.dependsOn.join('、') : '无'}`)
      if (task.detail) {
        taskLines.push(
          `  修订：r${task.detail.revision} · 约束 ${task.detail.counts.constraints} · 建议 ${task.detail.counts.suggestions} · 验收 ${task.detail.counts.acceptance}`,
        )
      }
      if (index < plan.tasks.length - 1) taskLines.push('')
    })
  }
  add('任务清单', taskLines)

  const changeLines = listLines(plan.changes)
  add('变更摘要', changeLines.length > 0 ? changeLines : ['（暂无变更摘要）'])

  const acceptanceLines = listLines(plan.acceptance, true)
  add('验收标准', acceptanceLines.length > 0 ? acceptanceLines : ['（暂无验收标准）'])
  return pages
}

export function formatRpcPageTitle(
  plan: NormalizedReviewData,
  page: RpcPage,
  index: number,
  total: number,
): string {
  return [
    `【计划审阅】${page.section}（${index + 1}/${total}）`,
    `${plan.title} · 第 ${plan.revision} 版 · ${plan.approved ? '已批准' : '待审阅'}`,
    '',
    ...page.lines,
    '',
    '请选择下方操作：',
  ].join('\n')
}

export function formatRpcDetailTitle(
  document: DetailDocument,
  page: RpcPage,
  index: number,
  total: number,
): string {
  return [
    `【${document.title}】（${index + 1}/${total}）`,
    document.subtitle,
    '',
    ...page.lines,
    '',
    '请选择下方操作：',
  ].join('\n')
}
