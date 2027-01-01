import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import type { ReviewAction, ReviewData } from './ui-types.ts'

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

export function normalizeReviewData(plan: ReviewData): ReviewData {
  return {
    title: sanitizeSingleLine(plan.title) || '未命名计划',
    revision: Number.isSafeInteger(plan.revision) && plan.revision > 0 ? plan.revision : 0,
    body: sanitizeText(plan.body) || '（正文为空）',
    approved: plan.approved === true,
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
    action: 'back',
    label: '返回',
    description: '关闭审阅，不做更改',
    dangerous: false,
  },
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
