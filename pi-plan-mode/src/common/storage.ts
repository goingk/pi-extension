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
    throw new Error('文字过长或格式无效，最多 ' + max + ' 个字符')
  const s = input
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .trim()
  if (!s) throw new Error('内容不能为空')
  return s
}
export function agentHome() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  return resolve(dir.replace(/^~(?=[\\/]|$)/, homedir()))
}
function assertDir(p: string) {
  if (existsSync(p)) {
    const st = lstatSync(p)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('详情目录必须为普通目录')
  }
}
export function storeDir(sid: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sid)) throw new Error('会话标识无效')
  const root = join(agentHome(), 'task-details')
  assertDir(root)
  const dir = join(root, sid)
  assertDir(dir)
  return dir
}
function fileFor(sid: string, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效的详情文件标识')
  return join(storeDir(sid), hash + '.md')
}
export function detailPath(ctx: Ctx, index: DetailIndex) {
  return fileFor(ctx.sessionManager.getSessionId(), index.hash)
}

function checkedFile(file: string, hash: string) {
  if (!existsSync(file)) throw new Error('详情文件缺失，请从原会话目录或备份恢复 ' + hash + '.md')
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink() || st.size > 256 * 1024) throw new Error('详情文件无效')
  const value = readFileSync(file, 'utf8')
  if (digest(value) !== hash) throw new Error('详情校验失败，请恢复原版本 ' + hash + '.md')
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
      throw new Error('已有文件与内容不符，已保留原文件')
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
export function registerCopyHooks(pi: ExtensionAPI) {
  const ensure = (_: unknown, ctx: ExtensionContext) => {
    try {
      restoreCopies(ctx)
    } catch (err: any) {
      if (ctx.hasUI) ctx.ui.notify('任务详情副本未完整恢复。' + err.message, 'warning')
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
function render(d: Document, section?: Section) {
  if (section && !sections.includes(section)) throw new Error('未知详情分类')
  return (
    '# 任务详情\n\n' +
    (section ? [section] : sections)
      .map((k) => '## ' + labels[k] + '\n\n' + (d[k].map(formatItem).join('\n') || '（无）'))
      .join('\n\n') +
    '\n'
  )
}
export function readDocument(ctx: Ctx, index: DetailIndex): Document {
  const raw = checkedFile(detailPath(ctx, index), index.hash)
  const d = empty()
  let section: Section | undefined
  for (const line of raw.split('\n')) {
    if (line.startsWith('## ')) {
      section = sections.find((k) => labels[k] === line.slice(3))
      continue
    }
    if (!section) continue
    if (line.startsWith('  ') && d[section].length) {
      d[section].at(-1)!.text += '\n' + line.slice(2)
      continue
    }
    const match = line.match(/^- \*\*([\w.:#|@-]+)\*\*(?: ⟨([\w.:#|@-]+)⟩)? · (.*)$/)
    if (match) d[section].push({ id: match[1], ...(match[2] ? { ref: match[2] } : {}), text: match[3] })
  }
  if (render(d) !== raw) throw new Error('详情文件格式无效')
  return d
}
export function readDetail(ctx: Ctx, index: DetailIndex, section?: Section): string {
  return render(readDocument(ctx, index), section)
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
    raw = render(d)
  if (list.length > 300 || Buffer.byteLength(raw) > 256 * 1024)
    throw new Error('单任务详情超过 300 项或 256 KiB')
  const hash = digest(raw)
  if (old?.hash === hash) return old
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
    throw new Error('详情条目须提供 text 或 ref 之一')
  const used = new Set(all(d).map((i) => i.id))
  let id = oldId ?? v.id
  if (!id) {
    let n = 1
    while (used.has(prefixes[k] + n)) n++
    id = prefixes[k] + n
  }
  if (!validId(id) || (!oldId && used.has(id))) throw new Error('条目编号无效或重复')
  if (v.ref === undefined) return { id, text: plain(v.text, 32000) }
  if (!validId(v.ref) || !Object.hasOwn(refs, v.ref)) throw new Error('引用不属于当前分支或已失效')
  return { id, ref: v.ref, text: plain(refs[v.ref], 32000) }
}
export function makeDetail(
  ctx: Ctx,
  input: DetailInput,
  refs: Record<string, string> = {},
  old?: DetailIndex,
): DetailIndex {
  if (
    !input ||
    Array.isArray(input) ||
    typeof input !== 'object' ||
    Object.keys(input).some((k) => !sections.includes(k as Section))
  )
    throw new Error('详情分类无效')
  const d = empty()
  for (const k of sections) {
    if (input[k] !== undefined && !Array.isArray(input[k])) throw new Error('分类内容须为数组')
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
    if (!sections.includes(k)) throw new Error('无效的分类')
    if (p.op === 'add') {
      d[k].push(resolveItem(d, k, p, refs))
      continue
    }
    const idx = d[k].findIndex((i) => i.id === p.id)
    if (idx < 0) throw new Error('找不到当前分类的目标条目')
    if (p.op === 'replace') d[k][idx] = resolveItem(d, k, p, refs, p.id)
    else if (p.op === 'remove') d[k].splice(idx, 1)
    else if (p.op === 'move' && p.to && sections.includes(p.to)) d[p.to].push(...d[k].splice(idx, 1))
    else throw new Error('不支持的操作')
  }
  for (const i of all(d)) {
    if (!i.ref) continue
    if (!Object.hasOwn(refs, i.ref)) throw new Error('仍有任务使用该决策，请先调整引用')
    i.text = plain(refs[i.ref], 32000)
  }
  return commit(ctx, d, old)
}
