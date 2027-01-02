import { randomBytes, randomUUID } from 'node:crypto'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

// Document plans have their own session entries. Never infer a document from a structured plan.
export const PLAN = 'pw:plan:v2'
export const MAX_BODY = 64000
export type Plan = {
  planId: string
  owner: string
  status: 'planning' | 'ready' | 'saved' | 'running' | 'archived' | 'handoff'
  draftId: string
  manualDraft?: string
  // Stable across writes in the same revision, unlike draftId.
  revisionDraft?: string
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

const newDraftId = () => randomBytes(16).toString('base64url')

export function begin(ctx: Ctx): Plan {
  return {
    planId: randomUUID(),
    owner: ctx.sessionManager.getSessionId(),
    draftId: newDraftId(),
    revision: 1,
    approvalId: '',
    approved: false,
    status: 'planning',
    title: '',
    body: '',
  }
}

export function revise(plan: Plan): Plan {
  const draftId = newDraftId()
  return {
    ...plan,
    status: 'planning',
    approved: false,
    approvalId: '',
    handoff: undefined,
    previous: plan.approvalId || plan.previous,
    revision: plan.revision + Number(plan.approved),
    draftId,
    revisionDraft: draftId,
    manualDraft: plan.manualDraft === plan.draftId ? draftId : plan.manualDraft,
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

type Replacement = { old: string; new: string }
type DraftInput = { status?: 'draft' | 'ready'; body?: string; baseDraft?: string; replace?: Replacement[] }

// Resolve against one snapshot, then splice right to left so offsets stay valid.
function replaceText(body: string, changes: Replacement[]) {
  const edits = changes.map(({ old, new: text }, index) => {
    if (!old.trim()) throw Error('replace[' + index + '].old must contain text')
    const start = body.indexOf(old)
    if (start < 0) throw Error('replace[' + index + '].old not found. Check plan_read({})')
    if (start !== body.lastIndexOf(old))
      throw Error('replace[' + index + '].old is ambiguous. Include more surrounding text')
    return { start, end: start + old.length, text }
  }).sort((a, b) => b.start - a.start)
  let right = body.length
  for (const { start, end, text } of edits) {
    if (end > right) throw Error('Overlapping replacements. Combine them into one edit')
    body = body.slice(0, start) + text + body.slice(end)
    right = start
  }
  return body
}

export function updateDraft(p: Plan, input: DraftInput): Plan {
  if (!writable(p)) throw Error('Tool unavailable in this phase')
  if (input.replace && !p.body) throw Error('No draft to edit. Write body first')
  if (p.body && input.baseDraft === undefined) throw Error('Missing baseDraft. Use the latest receipt or plan_read({})')
  if (input.baseDraft !== undefined && input.baseDraft !== p.draftId)
    throw Error('Stale draft. Read again with plan_read({})')
  if (input.replace && input.body !== undefined && input.body !== p.body)
    throw Error('Choose body or replace, not both')

  if (input.body === undefined && !input.replace && input.status !== 'ready')
    throw Error('Supply body or mark the existing draft ready')
  const body = input.replace ? replaceText(p.body, input.replace) : input.body ?? p.body
  checkBody(body)
  return {
    ...p,
    draftId: newDraftId(),
    status: input.status === 'ready' ? 'ready' : 'planning',
    title: titleOf(body),
    body,
  }
}
