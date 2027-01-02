import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { isDeepStrictEqual } from 'node:util'
import type { Resolved } from './work-refs.ts'

const full = 'Work index (replaces prior index'

export function handoff(items: Resolved[], tools: string[], removed?: string[]) {
  const index = items.map(({ detail, offline, goal, path, ranges, ...item }) => ({
    ...item,
    goal: goal && goal !== item.title ? goal : undefined,
    offline: offline || undefined,
    counts: detail && Object.fromEntries(Object.entries(detail.counts).filter(([, n]) => n > 0)),
  }))
  const encode = (data: object) => JSON.stringify(data, (key, value) => {
    if (Array.isArray(value) && !value.length && key !== 'index') return undefined
    if (key === 'counts' && value && !Object.keys(value).length) return undefined
    return value
  })
  let payload = encode({ index, removed })
  if (index.length > 1) {
    // Scope shared fields to this batch, never to other refs or future revisions.
    const { globalGoal, constraints, acceptanceCount } = index[0]
    const sharedForListedRefs: Pick<Resolved, 'globalGoal' | 'constraints' | 'acceptanceCount'> = {}
    if (globalGoal && index.every(item => item.globalGoal === globalGoal))
      sharedForListedRefs.globalGoal = globalGoal
    if (constraints?.length && index.every(item =>
      item.acceptanceCount === acceptanceCount && isDeepStrictEqual(item.constraints, constraints))) {
      sharedForListedRefs.constraints = constraints
      if (acceptanceCount) sharedForListedRefs.acceptanceCount = acceptanceCount
    }
    const keys = Object.keys(sharedForListedRefs) as (keyof typeof sharedForListedRefs)[]
    if (keys.length) {
      for (const item of index) for (const key of keys) delete item[key]
      const compact = encode({ index, sharedForListedRefs, removed })
      if (compact.length < payload.length) payload = compact
    }
  }
  const source = items.some(item => item.offline) ? ', offline = disabled source' : ''
  const example = index.find(item => item.counts && Object.keys(item.counts).length)
  const access = !tools.includes('read') ? 'No read access.'
    : example?.counts
      ? `Read only needed sections, e.g. read({path:"${example.ref}/${Object.keys(example.counts)[0]}"})` : ''
  const title = removed === undefined ? full : 'Work index (changes only, replace each listed ref including shared fields'
  return [title + source + ')', payload, access].filter(Boolean).join('\n')
}

// Compare only consecutive visible user handoffs. A revision, steering message,
// summary or an edited block breaks the chain. Never rewrite stored messages.
export const projectHandoffs: ExtensionFactory = pi => {
  pi.on('context_with_system', ({ messages }) => {
    let previous: string | undefined
    return { messages: messages.map(message => {
      if (message.role !== 'user') {
        if (message.role !== 'assistant' && message.role !== 'toolResult' && message.role !== 'system')
          previous = undefined
        return message
      }
      const { content } = message
      const part = Array.isArray(content) && content.length === 1 ? content[0] : undefined
      const text = typeof content === 'string' ? content : part?.type === 'text' ? part.text : ''
      const prior = previous
      previous = undefined
      const start = text.indexOf(full)
      if (start < 0 || start !== text.lastIndexOf(full) || (start && !text.slice(0, start).endsWith('\n\n')))
        return message
      const [block] = text.slice(start).split('\n\n', 1)
      const rest = text.slice(start + block.length + 2)
      if (rest && !/^\[message [a-f0-9-]{36}\]\n/.test(rest)) return message
      previous = block
      // Initial and recovery prompts include a task before the index. Only a
      // completed task's follow-up begins with the index and a message ID.
      if (start || !rest || block !== prior) return message
      return { ...message, content: part?.type === 'text' ? [{ ...part, text: rest }] : rest }
    }) }
  })
}
