import type { ExtensionFactory, LoadExtensionsResult, ReadToolDetails } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { RunnerOptions } from './contracts.ts'

type Section = 'constraints' | 'suggestions' | 'acceptance'
const invalid = { block: true, reason: 'Use an assigned work ref and a section listed in its current counts.' }
const unavailable = 'Work details unavailable. Report the missing section to the parent.'
const sectionPath = /^(work:[a-f0-9]{32})\/(constraints|suggestions|acceptance)$/

// In records-only sessions the native file and image help would advertise
// unavailable operations. Only project the schema. Native checks still run.
const sectionRead = {
  description: 'Read a listed work section only. No files or directories. Omit offset and limit unless paging.',
  parameters: Type.Object({
    path: Type.String({ pattern: sectionPath.source }),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
  }, { additionalProperties: false }),
}

export function workReads(current: NonNullable<RunnerOptions['currentWork']>, refsOnly = false) {
  const checked = new WeakMap<object, { ref: string; version: string; path: string; entire: boolean }>()
  const resolve: ExtensionFactory = pi => {
    pi.on('tool_call', event => {
      if (event.toolName !== 'read') return
      const input = event.input
      if (typeof input.path !== 'string' || !input.path.startsWith('work:')) return refsOnly ? invalid : undefined
      const match = sectionPath.exec(input.path)
      if (!match) return invalid
      const ref = match[1]
      let item
      try { item = current(ref) } catch { return { block: true, reason: unavailable } }
      const range = item?.ranges?.[match[2] as Section]
      if (!item?.path || !range || range.limit < 1) return invalid
      const end = range.offset + range.limit
      // Clients may send zero or one for the start. Subsequent offsets in Pi's
      // native truncation notice are absolute file line numbers.
      const offset = input.offset === 0 || input.offset === 1 ? range.offset : input.offset ?? range.offset
      const limit = input.limit ?? range.limit
      if (typeof offset !== 'number' || typeof limit !== 'number' || !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(limit) || offset < range.offset || offset >= end || limit < 1)
        return { block: true, reason: 'Invalid section range. Omit offset and limit to read this section.' }
      const lines = Math.min(limit, end - offset)
      Object.assign(input, { path: item.path, offset, limit: lines })
      // Later hooks may inspect or deny this native read, but cannot redirect it.
      Object.freeze(input)
      Object.freeze(event)
      checked.set(input, { ref, version: item.version, path: item.path, entire: offset + lines === end })
    })
    pi.on('tool_result', event => {
      if (event.toolName !== 'read') return
      const read = checked.get(event.input)
      if (!read) return
      if (event.isError) {
        // A file can disappear between verification and the native read.
        // Keep independent policy denials intact.
        if (event.content.some(part => part.type === 'text' && part.text.includes(read.path)))
          return { content: [{ type: 'text', text: unavailable }], structuredContent: unavailable, isError: true }
        return
      }
      // The native fallback suggests a shell command containing the backing
      // path. A single oversized line cannot be paged with read offsets.
      if ((event.details as ReadToolDetails | undefined)?.truncation?.firstLineExceedsLimit) {
        const text = 'A line exceeds the read limit. Report the unread section to the parent and request shorter lines.'
        return { content: [{ type: 'text', text }], structuredContent: text, isError: true }
      }
      if (!read.entire) return
      const [part] = event.content
      if (event.content.length !== 1 || part?.type !== 'text') return
      // Pi suggests continuing into the next section even after an exact range.
      const text = part.text.replace(/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/, '')
      if (text !== part.text) return { content: [{ ...part, text }], structuredContent: text }
    })
  }
  const verify: ExtensionFactory = pi => {
    if (refsOnly) pi.on('context_with_system', ({ messages }) => ({
      messages: messages.map(m => m.role !== 'system' || !m.toolsAdded ? m :
        { ...m, toolsAdded: m.toolsAdded.map(t => t.name === 'read' ? { ...t, ...sectionRead } : t) }),
    }))
    pi.on('tool_call', event => {
      const read = checked.get(event.input)
      if (!read) return refsOnly ? invalid : undefined
      let item
      try { item = current(read.ref) } catch { return { block: true, reason: unavailable } }
      if (item?.version !== read.version || item.path !== read.path) return invalid
    })
  }
  return {
    resolve: { name: 'work-read', factory: resolve },
    verify,
    order(base: LoadExtensionsResult) {
      // Pi normally runs file extensions before inline factories. All policy
      // hooks must see exactly the same file and range as the built-in read.
      const first = base.extensions.find(ext => ext.path === '<inline:work-read>')
      if (!first) throw Error('Missing work read resolver')
      return { ...base, extensions: [first, ...base.extensions.filter(ext => ext !== first)] }
    },
  }
}
