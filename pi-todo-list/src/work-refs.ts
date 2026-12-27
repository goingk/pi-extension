// Portable branch-local work index. Each package ships this module so a removed
// provider is never imported. integration/work-refs.test.ts checks parity.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

type Ctx = Pick<ExtensionContext, 'sessionManager'>
const kind = 'work:index:v1'
const labels = { constraints: '必须遵守', suggestions: '实现建议', acceptance: '验收细节' }
const headings = { constraints: 'Constraints', suggestions: 'Suggestions', acceptance: 'Acceptance' }
type Section = keyof typeof labels
type Range = { offset: number; limit: number }
export interface Work {
  id: string
  workId?: string
  title: string
  goal?: string
  globalGoal?: string
  defaultGoal?: boolean
  acceptanceCount?: number
  constraints?: string[]
  dependsOn?: string[]
  detail?: { revision: number; hash: string; counts: Record<Section, number>; refs: string[] }
  refs?: string[]
  revision: number
}
export interface Resolved extends Work {
  ref: string
  version: string
  offline: boolean
  path?: string
  ranges?: Partial<Record<Section, Range>>
}
export interface Participant {
  id: string
  run: number
  role: string
  state: string
  result?: string
  versions: Record<string, string>
}
type Snapshot = { group: string; items: Work[] }
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
// Display IDs may be reused after deletion or on sibling branches. Pre-v2 items
// retain their original reference until removed.
export const workRef = (group: string, id: string, workId?: string) =>
  'work:' + hash(JSON.stringify(workId ? [group, id, workId] : [group, id])).slice(0, 32)
const buses = new WeakMap<Ctx['sessionManager'], ExtensionAPI['events']>()

export function registerSource(pi: ExtensionAPI, prefix: string) {
  let unsubscribe: (() => void) | undefined
  const bind = (_: unknown, ctx: Ctx) => {
    buses.set(ctx.sessionManager, pi.events)
    if (prefix && !unsubscribe)
      unsubscribe = pi.events.on('work:source', (e: any) => {
        if (e?.prefix === prefix && e.sessionId === ctx.sessionManager.getSessionId()) e.reply()
      })
  }
  pi.on('session_start', bind)
  pi.on('session_tree', bind)
  pi.on('session_shutdown', () => {
    unsubscribe?.()
    unsubscribe = undefined
  })
}

function* records(ctx: Ctx) {
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom') continue
    const data = entry.data as { pw: number; owner: string; value: Snapshot; [kind]?: Snapshot[] }
    const groups = entry.customType === kind ? [data?.value] : data?.[kind]
    if (groups === undefined) continue
    if (data?.pw !== 1 || !Array.isArray(groups)) throw Error('Invalid work index')
    for (const group of groups) {
      if (!group?.group || !Array.isArray(group.items)) throw Error('Invalid work index')
      yield { ...group, owner: data.owner }
    }
  }
}

function snapshots(ctx: Ctx) {
  const current = new Map<string, { items: Work[]; owner: string }>()
  for (const { group, items, owner } of records(ctx)) current.set(group, { items, owner })
  return current
}

// Each entry replaces the complete group. An omitted id stays removed on this branch.
export function publishGroup(pi: ExtensionAPI, ctx: Ctx, group: string, items: Work[]) {
  publishGroups(pi, ctx, [{ group, items }])
}

// A publisher may put its state and every affected snapshot in one branch entry.
// A reader needs only the public index, including after the publisher is removed.
export function publishGroups(
  pi: ExtensionAPI, ctx: Ctx, groups: Snapshot[], state?: { key: string; value: unknown },
) {
  const owner = ctx.sessionManager.getSessionId()
  buses.set(ctx.sessionManager, pi.events)
  const previous = snapshots(ctx)
  const refs: string[] = []
  const changed: Snapshot[] = []
  for (const { group, items } of groups) {
    const before = previous.get(group)?.items ?? []
    const clean = sanitize(items)
    const key = (item: Work) => workRef(group, item.id, item.workId)
    const diff = new Map(before.map((item) => [key(item), versionOf(item)]))
    for (const item of clean) {
      const ref = key(item)
      if (diff.get(ref) === versionOf(item)) diff.delete(ref)
      else diff.set(ref, '')
    }
    if (diff.size) {
      changed.push({ group, items: clean })
      refs.push(...diff.keys())
    }
  }
  if (state) {
    pi.appendEntry(state.key, structuredClone({
      pw: 1, owner, value: state.value, ...(changed.length ? { [kind]: changed } : {}),
    }))
  } else if (changed.length === 1) {
    pi.appendEntry(kind, { pw: 1, owner, value: structuredClone(changed[0]) })
  } else if (changed.length > 1) {
    throw Error('Multiple work groups require an owner entry')
  }
  if (refs.length) {
    // Notifications are advisory. A subscriber failure cannot undo a durable entry.
    try { pi.events.emit('work:changed', { sessionId: owner, refs }) } catch {}
  }
}

function sanitize(items: Work[]) {
  // Do not serialize extra fields of structural subtypes (reports, evidence, draft bodies).
  return items.map(
    ({ id, workId, title, goal, globalGoal, constraints, dependsOn, detail, refs, revision, defaultGoal, acceptanceCount }) => ({
      id,
      workId,
      title,
      goal,
      globalGoal,
      constraints,
      dependsOn,
      detail,
      refs,
      revision,
      defaultGoal: defaultGoal ?? false,
      acceptanceCount: acceptanceCount ?? 0,
    }),
  )
}

function document(
  sid: string,
  detail: NonNullable<Work['detail']>,
  owner?: string,
): { path: string; raw: string; lines: string[]; ranges: Partial<Record<Section, Range>> } {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sid) || !/^[a-f0-9]{64}$/.test(detail.hash))
    throw Error('Invalid work detail ID')
  const home = resolve(
    (process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')).replace(/^~(?=[\\/]|$)/, homedir()),
  )
  const root = join(home, 'task-details')
  const dir = join(root, sid)
  const path = join(dir, detail.hash + '.md')
  if (!lstatSync(root).isDirectory()) throw Error('Invalid work directory')
  // A native fork inherits the branch index but not the files. The consumer can
  // materialize that exact hash even when every publisher has been uninstalled.
  if (owner && owner !== sid && !existsSync(path)) {
    const original = document(owner, detail)
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw Error('Invalid work directory')
    writeFileSync(path, original.raw, { flag: 'wx', mode: 0o600 })
  }
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid work directory')
  const info = lstatSync(path)
  if (!info.isFile() || info.size > 256 * 1024) throw Error('Invalid work detail file')
  const raw = readFileSync(path, 'utf8')
  if (hash(raw) !== detail.hash) throw Error('Work detail checksum mismatch')
  const lines = raw.split('\n')
  const english = lines[0] === '# Task details'
  const ranges: Partial<Record<Section, Range>> = {}
  const sections = Object.keys(labels) as Section[]
  let end = lines.length - 1
  for (const section of sections.reverse()) {
    const start = lines.indexOf('## ' + (english ? headings : labels)[section])
    if (start < 0 || start >= end) throw Error('Invalid work section')
    // Exclude the legacy localized heading from raw file reads by child agents.
    const first = english ? start : start + 1
    if (detail.counts[section]) ranges[section] = { offset: first + 1, limit: end - first }
    end = start
  }
  return { path, raw, lines, ranges }
}

// Retain the original wire fingerprint for generated labels. User text stays verbatim.
function versionOf({ revision, workId, defaultGoal, acceptanceCount, ...content }: Work) {
  if (defaultGoal) content.globalGoal = '独立任务清单'
  if (acceptanceCount && content.constraints)
    content.constraints = content.constraints.map((s, i, all) =>
      i >= all.length - acceptanceCount ? s.replace(/^Global acceptance: /, '全局验收：') : s)
  return hash(JSON.stringify(content)).slice(0, 24)
}

// Evidence can cite a superseded version, but only if this branch actually published it.
// History is never a fallback for an unavailable current reference.
export function knownVersion(ctx: Ctx, ref: string, version: string) {
  for (const { group, items, owner } of records(ctx)) {
    for (const item of items) {
      if (workRef(group, item.id, item.workId) !== ref || versionOf(item) !== version) continue
      if (item.detail) document(ctx.sessionManager.getSessionId(), item.detail, owner)
      return true
    }
  }
  return false
}

function lookup(ctx: Ctx) {
  const table = new Map<string, { group: string; item: Work; owner: string }>()
  for (const [group, { items, owner }] of snapshots(ctx))
    for (const item of items) table.set(workRef(group, item.id, item.workId), { group, item, owner })
  return (ref: string): Resolved => {
    const record = table.get(ref)
    if (!record) throw Error('Work reference removed or outside this branch ' + ref)
    const { group, item } = record
    let offline = true
    buses.get(ctx.sessionManager)?.emit('work:source', {
      sessionId: ctx.sessionManager.getSessionId(),
      prefix: group.split(':')[0],
      reply: () => {
        offline = false
      },
    })
    const { revision, workId, defaultGoal, acceptanceCount, ...content } = item
    const version = versionOf(item)
    const result: Resolved = { ...structuredClone(content), revision, ref, version, offline }
    // Legacy snapshots have no flags. Translate their generated labels at read time.
    if (defaultGoal === undefined && result.globalGoal === '独立任务清单')
      result.globalGoal = 'Independent tasks'
    let count = acceptanceCount
    if (count === undefined && result.constraints) {
      count = 0
      const all = result.constraints
      while (all[all.length - 1 - count]?.startsWith('全局验收：')) {
        const i = all.length - 1 - count++
        all[i] = all[i].replace(/^全局验收：/, 'Global acceptance: ')
      }
    }
    if (count) result.acceptanceCount = count
    if (item.detail) {
      try {
        const { path, ranges } = document(ctx.sessionManager.getSessionId(), item.detail, record.owner)
        result.path = path
        result.ranges = ranges
      } catch (err) {
        throw Error(ref + ' detail verification failed ' + String(err))
      }
    }
    return result
  }
}

export function resolveWork(ctx: Ctx, ref: string) {
  return lookup(ctx)(ref)
}

export function expandWork(ctx: Ctx, refs: string[]): Resolved[] {
  if (!refs.length) return []
  const get = lookup(ctx)
  const found = new Map<string, Resolved>()
  const stack = new Set<string>()
  function visit(ref: string) {
    if (stack.has(ref)) throw Error('Cyclic work reference ' + ref)
    if (found.has(ref)) return
    const item = get(ref)
    found.set(ref, item)
    stack.add(ref)
    for (const child of item.refs ?? []) visit(child)
    stack.delete(ref)
  }
  for (const ref of refs) visit(ref)
  return [...found.values()]
}

export function readWork(ctx: Ctx, ref: string, section?: Section): string {
  const item = resolveWork(ctx, ref)
  if (!item.detail) return '(none)'
  const doc = document(ctx.sessionManager.getSessionId(), item.detail)
  if (!section) {
    // Only generated headings and empty sections are localized. Item text is indented.
    return doc.lines.map((line) => {
      if (line === '# 任务详情') return '# Task details'
      if (line === '（无）') return '(none)'
      if (!line.startsWith('## ')) return line
      const key = (Object.keys(labels) as Section[]).find(k => line === '## ' + labels[k])
      return key ? '## ' + headings[key] : line
    }).join('\n')
  }
  const range = doc.ranges[section]
  if (!range) return '(none)'
  const index = range.offset - 1
  const body = doc.lines.slice(index, index + range.limit).join('\n')
  return doc.lines[0] === '# 任务详情' ? '## ' + headings[section] + '\n' + body : body
}

export function participants(pi: ExtensionAPI, ctx: Ctx, ref: string): Participant[] {
  const rows: Participant[] = []
  pi.events.emit('work:participants', {
    sessionId: ctx.sessionManager.getSessionId(),
    ref,
    reply: (records: Participant[]) => rows.push(...records),
  })
  return rows
}
