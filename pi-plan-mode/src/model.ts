import { randomUUID } from 'node:crypto'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

// Document plans have their own session entries. Never infer a document from a structured plan.
export const PLAN = 'pw:plan:v2'
export const MAX_BODY = 64000
export type Plan = {
  planId: string
  owner: string
  status: 'planning' | 'ready' | 'saved' | 'running' | 'archived' | 'handoff'
  draftId: string
  revision: number
  approved: boolean
  approvalId: string
  previous?: string
  handoff?: string
  title: string
  body: string
}

type Ctx = Pick<ExtensionContext, 'sessionManager'>

export const writable = (p?: Plan) => p?.status === 'planning' || p?.status === 'ready'
export const locked = (p?: Plan) => writable(p) || p?.status === 'handoff' || p?.status === 'saved'

export function begin(ctx: Ctx): Plan {
  return {
    planId: randomUUID(),
    owner: ctx.sessionManager.getSessionId(),
    draftId: randomUUID(),
    revision: 1,
    approvalId: '',
    approved: false,
    status: 'planning',
    title: '',
    body: '',
  }
}

export function revise(plan: Plan): Plan {
  return {
    ...plan,
    status: 'planning',
    approved: false,
    approvalId: '',
    handoff: undefined,
    previous: plan.approvalId || plan.previous,
    revision: plan.revision + Number(plan.approved),
    draftId: randomUUID(),
  }
}

export function history(ctx: Ctx) {
  const seen = new Set<string>()
  const list: Plan[] = []
  const entries = ctx.sessionManager.getBranch()
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.type !== 'custom' || entry.customType !== PLAN) continue
    const data = entry.data as { pw?: number; value?: Plan }
    const p = data?.value
    if (data?.pw === 1 && p?.approved && p.approvalId && !seen.has(p.approvalId)) {
      list.push(structuredClone(p))
      seen.add(p.approvalId)
    }
  }
  return list
}

// A heading is a UI label, never a required part of the Markdown or a task boundary.
function titleOf(body: string) {
  let fence = ''
  for (const line of body.split(/\r\n?|\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = ''
    } else if (marker) fence = marker[1]
    else {
      const heading = /^ {0,3}#[ \t]+(.+)$/.exec(line)?.[1].trim().replace(/[ \t]#+$/, '').trimEnd()
      if (heading) return heading.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '')
    }
  }
  return '未命名方案'
}

export function checkBody(body: string) {
  if (!body.trim()) throw Error('Markdown body cannot be empty')
  if (body.length > MAX_BODY) throw Error('Markdown exceeds 64000 characters')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(body)) throw Error('Invalid control character in Markdown')
}

type DraftInput = { status?: 'draft' | 'ready' } & (
  { body?: string; baseDraft?: string } | { oldText: string; newText: string; baseDraft: string }
)

export function updateDraft(p: Plan, input: DraftInput): Plan {
  if (!writable(p)) throw Error('Tool unavailable in this phase')
  if (p.body && input.baseDraft === undefined) throw Error('Missing baseDraft. Use the latest receipt or plan_read({})')
  if (input.baseDraft !== undefined && input.baseDraft !== p.draftId)
    throw Error('Stale draft. Read again with plan_read({})')

  let body: string
  if ('oldText' in input) {
    const { oldText, newText } = input
    const at = p.body.indexOf(oldText)
    if (at < 0) throw Error('Text not found. Use exact oldText from plan_read({})')
    if (p.body.indexOf(oldText, at + 1) >= 0) throw Error('Ambiguous oldText. Include more surrounding text')
    // Literal replacement preserves indentation, line endings and dollar signs.
    body = p.body.slice(0, at) + newText + p.body.slice(at + oldText.length)
  } else {
    if (input.body === undefined && input.status !== 'ready') throw Error('Supply body or mark the existing draft ready')
    body = input.body ?? p.body
  }
  checkBody(body)
  return {
    ...p,
    draftId: randomUUID(),
    status: input.status === 'ready' ? 'ready' : 'planning',
    title: titleOf(body),
    body,
  }
}
