import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

type Ctx = Pick<ExtensionContext, 'sessionManager'>
export const sections = ['constraints', 'suggestions', 'acceptance'] as const
export type Section = (typeof sections)[number]
export const labels: Record<Section, string> = {
  constraints: '必须遵守',
  suggestions: '实现建议',
  acceptance: '验收细节',
}
const prefixes = { constraints: 'C', suggestions: 'S', acceptance: 'A' }
export type DetailInput = Partial<Record<Section, (string | { id?: string; text?: string; ref?: string })[]>>
export type Patch = {
  op: 'add' | 'remove' | 'replace' | 'move'
  section: Section
  id?: string
  text?: string
  ref?: string
  to?: Section
}
export type DetailIndex = { revision: number; hash: string; counts: Record<Section, number>; refs: string[] }
export type TaskSpec = {
  id: string
  workId?: string
  title: string
  goal?: string
  dependsOn: string[]
  parentId?: string
  detail?: DetailIndex
}
export type Approved = {
  planId: string
  approvalId: string
  revision: number
  title: string
  goal: string
  constraints: string[]
  tasks: TaskSpec[]
}
export type Item = { id: string; text: string; ref?: string }
export type Document = Record<Section, Item[]>
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const validId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-z0-9][a-z0-9_:.#|@-]{0,159}$/i.test(value) &&
  !Object.hasOwn(Object.prototype, value)
export function plain(input: unknown, max = 8000): string {
  if (typeof input !== 'string' || input.length > max)
    throw new Error('Expected non-empty text of at most ' + max + ' characters')
  const s = input
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .trim()
  if (!s) throw new Error('Text cannot be empty')
  return s
}
export function agentHome() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  return resolve(dir.replace(/^~(?=[\\/]|$)/, homedir()))
}
function assertDir(p: string) {
  if (existsSync(p)) {
    const st = lstatSync(p)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('Detail path must be a regular directory')
  }
}
export function storeDir(sid: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sid)) throw new Error('Invalid session ID')
  const root = join(agentHome(), 'task-details')
  assertDir(root)
  const dir = join(root, sid)
  assertDir(dir)
  return dir
}
function fileFor(sid: string, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid detail file ID')
  return join(storeDir(sid), hash + '.md')
}
export function detailPath(ctx: Ctx, index: DetailIndex) {
  return fileFor(ctx.sessionManager.getSessionId(), index.hash)
}

function checkedFile(file: string, hash: string) {
  if (!existsSync(file)) throw new Error('Detail file missing. Restore ' + hash + '.md')
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink() || st.size > 256 * 1024) throw new Error('Invalid detail file')
  const value = readFileSync(file, 'utf8')
  if (digest(value) !== hash) throw new Error('Detail checksum mismatch. Restore ' + hash + '.md')
  return value
}

// A published name always points to a complete, immutable file. Never replace a historical version.
export function publish(dir: string, filename: string, value: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, filename)
  const tmp = join(dir, '.' + randomUUID() + '.tmp')
  try {
    writeFileSync(tmp, value, { flag: 'wx', mode: 0o600, flush: true })
    try {
      linkSync(tmp, file)
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err
    }
    if (lstatSync(file).isSymbolicLink() || readFileSync(file, 'utf8') !== value)
      throw new Error('Existing file differs. Original preserved')
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}

export function saveState<T>(pi: ExtensionAPI, ctx: Ctx, key: string, data: T) {
  pi.appendEntry(key, { pw: 1, owner: ctx.sessionManager.getSessionId(), value: structuredClone(data) })
}
export function loadState<T>(ctx: Ctx, key: string): T | undefined {
  const entries = ctx.sessionManager.getBranch()
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.type !== 'custom' || e.customType !== key) continue
    const x = e.data as any
    if (x?.pw === 1) return structuredClone(x.value)
  }
  return undefined
}
export function copyDetails(data: unknown, from: string, to: string) {
  if (from === to) return
  const seen = new Set<string>()
  function walk(x: any) {
    if (!x || typeof x !== 'object') return
    if (x.counts && x.revision && typeof x.hash === 'string' && Array.isArray(x.refs)) {
      if (seen.has(x.hash)) return
      seen.add(x.hash)
      const dest = fileFor(to, x.hash)
      if (!existsSync(dest)) publish(storeDir(to), x.hash + '.md', checkedFile(fileFor(from, x.hash), x.hash))
      return
    }
    for (const y of Object.values(x)) walk(y)
  }
  walk(data)
}
// Native fork/clone copies branch records verbatim, even the old entry IDs, but no sibling files.
export function restoreCopies(ctx: Ctx) {
  const sid = ctx.sessionManager.getSessionId()
  const entries = ctx.sessionManager.getBranch()
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.type !== 'custom') continue
    const x = e.data as any
    if (x?.pw !== 1 || !x.owner || x.owner === sid) continue
    copyDetails(x.value, x.owner, sid)
  }
}
export function registerCopyHooks(pi: ExtensionAPI, formatError: (message: string) => string) {
  const ensure = (_: unknown, ctx: ExtensionContext) => {
    try {
      restoreCopies(ctx)
    } catch (err: any) {
      if (ctx.hasUI) ctx.ui.notify('任务详情副本未完整恢复。' + formatError(String(err.message || err)), 'warning')
    }
  }
  pi.on('session_start', ensure)
  pi.on('session_tree', ensure)
}
const empty = (): Document => ({ constraints: [], suggestions: [], acceptance: [] })
const all = (d: Document) => sections.flatMap((k) => d[k])
function formatItem(i: Item) {
  return '- **' + i.id + '**' + (i.ref ? ' ⟨' + i.ref + '⟩' : '') + ' · ' + i.text.replace(/\n/g, '\n  ')
}
const headings = { constraints: 'Constraints', suggestions: 'Suggestions', acceptance: 'Acceptance' }
function render(d: Document, section?: Section, english = false) {
  if (section && !sections.includes(section)) throw new Error('Unknown detail section')
  return (
    (english ? '# Task details\n\n' : '# 任务详情\n\n') +
    (section ? [section] : sections)
      .map((k) => {
        const body = d[k].map(formatItem).join('\n') || (english ? '(none)' : '（无）')
        return '## ' + (english ? headings : labels)[k] + '\n\n' + body
      })
      .join('\n\n') +
    '\n'
  )
}
export function readDocument(ctx: Ctx, index: DetailIndex): Document {
  const raw = checkedFile(detailPath(ctx, index), index.hash)
  const english = raw.startsWith('# Task details\n')
  const d = empty()
  let section: Section | undefined
  for (const line of raw.split('\n')) {
    if (line.startsWith('## ')) {
      section = sections.find((k) => (english ? headings : labels)[k] === line.slice(3))
      continue
    }
    if (!section) continue
    if (line.startsWith('  ') && d[section].length) {
      d[section].at(-1)!.text += '\n' + line.slice(2)
      continue
    }
    const match = line.match(/^- \*\*([\w.:#|@-]+)\*\*(?: ⟨([\w.:#|@-]+)⟩)? · (.*)$/s)
    if (match) d[section].push({ id: match[1], ...(match[2] ? { ref: match[2] } : {}), text: match[3] })
  }
  if (render(d, undefined, english) !== raw) throw new Error('Invalid detail format')
  return d
}
export function readDetail(ctx: Ctx, index: DetailIndex, section?: Section): string {
  return render(readDocument(ctx, index), section)
}
export function readModelDetail(ctx: Ctx, index: DetailIndex, section?: Section): string {
  return render(readDocument(ctx, index), section, true)
}
export function changedSections(ctx: Ctx, before?: DetailIndex, after?: DetailIndex) {
  if (before?.hash === after?.hash) return []
  try {
    const oldDoc = before ? readDocument(ctx, before) : empty()
    const newDoc = after ? readDocument(ctx, after) : empty()
    return sections.filter((k) => JSON.stringify(oldDoc[k]) !== JSON.stringify(newDoc[k]))
  } catch {
    // When a historical file is lost no category can safely be marked unchanged.
    return [...sections]
  }
}
function commit(ctx: Ctx, d: Document, old?: DetailIndex): DetailIndex {
  const list = all(d),
    raw = render(d, undefined, true)
  if (list.length > 300 || Buffer.byteLength(raw) > 256 * 1024)
    throw new Error('Task details exceed 300 items or 256 KiB')
  const hash = digest(raw)
  if (old && (old.hash === hash || old.hash === digest(render(d)))) return old
  publish(storeDir(ctx.sessionManager.getSessionId()), hash + '.md', raw)
  const counts = Object.fromEntries(sections.map((k) => [k, d[k].length])) as Record<Section, number>
  return {
    revision: (old?.revision ?? 0) + 1,
    hash,
    counts,
    refs: [...new Set(list.flatMap((i) => (i.ref ? [i.ref] : [])))],
  }
}
function resolveItem(d: Document, k: Section, v: any, refs: Record<string, string>, oldId?: string): Item {
  if (typeof v === 'string') v = { text: v }
  if (!v || (v.ref !== undefined) === (v.text !== undefined))
    throw new Error('Supply either text or ref per item')
  const used = new Set(all(d).map((i) => i.id))
  let id = oldId ?? v.id
  if (!id) {
    let n = 1
    while (used.has(prefixes[k] + n)) n++
    id = prefixes[k] + n
  }
  if (!validId(id) || (!oldId && used.has(id))) throw new Error('Invalid or duplicate item ID')
  if (v.ref === undefined) return { id, text: plain(v.text, 32000) }
  if (!validId(v.ref) || !Object.hasOwn(refs, v.ref)) throw new Error('Reference unavailable on this branch')
  return { id, ref: v.ref, text: plain(refs[v.ref], 32000) }
}
export function makeDetail(
  ctx: Ctx,
  input: DetailInput,
  refs: Record<string, string> = {},
  old?: DetailIndex,
  preserveOmitted = false,
): DetailIndex {
  if (
    !input ||
    Array.isArray(input) ||
    typeof input !== 'object' ||
    Object.keys(input).some((k) => !sections.includes(k as Section))
  )
    throw new Error('Invalid detail section')
  const d = preserveOmitted && old ? readDocument(ctx, old) : empty()
  // Release all replaced IDs before allocating new ones. Untouched entries keep their IDs and refs.
  for (const k of sections) if (input[k] !== undefined) d[k] = []
  for (const k of sections) {
    if (input[k] !== undefined && !Array.isArray(input[k])) throw new Error('Expected an array of section items')
    for (const v of input[k] ?? []) d[k].push(resolveItem(d, k, v, refs))
  }
  return commit(ctx, d, old)
}
export function patchDetail(
  ctx: Ctx,
  old: DetailIndex,
  changes: Patch[],
  refs: Record<string, string> = {},
): DetailIndex {
  const d = readDocument(ctx, old)
  for (const p of changes) {
    const k = p.section
    if (!sections.includes(k)) throw new Error('Invalid section')
    if (p.op === 'add') {
      d[k].push(resolveItem(d, k, p, refs))
      continue
    }
    const idx = d[k].findIndex((i) => i.id === p.id)
    if (idx < 0) throw new Error('Item not found in this section')
    if (p.op === 'replace') d[k][idx] = resolveItem(d, k, p, refs, p.id)
    else if (p.op === 'remove') d[k].splice(idx, 1)
    else if (p.op === 'move' && p.to && sections.includes(p.to)) d[p.to].push(...d[k].splice(idx, 1))
    else throw new Error('Unsupported operation')
  }
  for (const i of all(d)) {
    // Legacy answers are already materialized. Never re-resolve them from another task.
    if (!i.ref || i.ref.startsWith('Q')) continue
    if (!Object.hasOwn(refs, i.ref)) throw new Error('Decision still referenced by tasks. Update references first')
    i.text = plain(refs[i.ref], 32000)
  }
  return commit(ctx, d, old)
}
