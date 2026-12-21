import type { Section } from './common/storage.ts'
import type { ReadSummary, Task, TaskStatus, TodoState, UpdateResult } from './types.ts'

const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: '待办',
  in_progress: '执行中',
  blocked: '已阻塞',
  completed: '已完成',
  cancelled: '已取消',
}
const STATUS_ICON: Record<TaskStatus, string> = {
  pending: '○',
  in_progress: '▶',
  blocked: '⛔',
  completed: '✓',
  cancelled: '✕',
}

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** 单行安全文本：清除终端控制字符、双向控制符并折叠空白。 */
export function safeText(value: unknown, max = 160): string {
  let s = value === undefined || value === null ? '' : String(value)
  s = s.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim()
  if (max > 0 && s.length > max) s = s.slice(0, Math.max(1, max - 1)) + '…'
  return s
}

export function taskStatusLabel(task: Task): string {
  if (task.status === 'pending' && task.reverify) return '待复验'
  if (task.status === 'pending' && task.takeover) return '待接手'
  if (task.status === 'in_progress' && task.reverify) return '执行中 · 待复验'
  return STATUS_LABEL[task.status] ?? safeText(task.status, 16)
}

export function taskIcon(task: Task): string {
  if (task.status === 'pending' && task.reverify) return '↻'
  if (task.status === 'pending' && task.takeover) return '↩'
  return STATUS_ICON[task.status] ?? '·'
}

export function countsOf(tasks: readonly Task[]): Record<TaskStatus, number> {
  const counts: Record<TaskStatus, number> = {
    pending: 0,
    in_progress: 0,
    blocked: 0,
    completed: 0,
    cancelled: 0,
  }
  for (const t of tasks) {
    if (Object.hasOwn(counts, t.status)) counts[t.status]++
  }
  return counts
}

export function progressStats(tasks: readonly Task[]) {
  const counts = countsOf(tasks)
  const total = tasks.length
  const completed = counts.completed
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0
  return { ...counts, total, completed, percent }
}

export function progressBar(percent: number, width = 10): string {
  const safe = Math.max(0, Math.min(100, Math.round(percent)))
  const filled = Math.round((safe / 100) * width)
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))
}

function childrenMap(tasks: readonly Task[]): Map<string, Task[]> {
  const map = new Map<string, Task[]>()
  const ids = new Set(tasks.map((t) => t.id))
  for (const t of tasks) {
    const parent = t.parentId && ids.has(t.parentId) ? t.parentId : ''
    const arr = map.get(parent) ?? []
    arr.push(t)
    map.set(parent, arr)
  }
  return map
}

function descendantCount(tasks: readonly Task[], id: string): number {
  const children = childrenMap(tasks)
  let count = 0
  const seen = new Set<string>([id])
  const stack = [...(children.get(id) ?? [])]
  while (stack.length) {
    const t = stack.pop()!
    if (seen.has(t.id)) continue
    seen.add(t.id)
    count++
    stack.push(...(children.get(t.id) ?? []))
  }
  return count
}

export interface TreeEntry {
  id: string | null
  text: string
  depth: number
  foldedChildren?: number
}

export interface TreeOptions {
  /** 折叠已完成/已取消任务的子树，只显示一行摘要。 */
  fold?: boolean
  /** 指定这些任务保持展开（即使 fold 为 true）。 */
  expand?: ReadonlySet<string>
  maxLines?: number
}

export function treeEntries(tasks: readonly Task[], opts: TreeOptions = {}): TreeEntry[] {
  const children = childrenMap(tasks)
  const out: TreeEntry[] = []
  const seen = new Set<string>()
  const walk = (task: Task, depth: number) => {
    if (seen.has(task.id)) return
    seen.add(task.id)
    const kids = (children.get(task.id) ?? []).filter((k) => !seen.has(k.id))
    const label = taskStatusLabel(task)
    let line = `${taskIcon(task)} ${safeText(task.id, 40)} ${safeText(task.title, 80)} · ${label}`
    if (task.agentId && (task.status === 'in_progress' || task.status === 'completed'))
      line += ' @' + safeText(task.agentId, 32)
    if (task.status === 'blocked' && task.blockReason) line += '（' + safeText(task.blockReason, 40) + '）'
    if (task.evidence && task.status === 'completed') line += ` · 证据 v${task.evidence.version}`
    if (task.approved) line += ' · 已批准'
    const foldHere =
      !!opts.fold &&
      kids.length > 0 &&
      ['completed', 'cancelled'].includes(task.status) &&
      !opts.expand?.has(task.id)
    const foldedCount = foldHere ? descendantCount(tasks, task.id) : 0
    if (foldHere) line += `（已折叠 ${foldedCount} 项子任务）`
    out.push({ id: task.id, text: line, depth, ...(foldHere ? { foldedChildren: foldedCount } : {}) })
    if (foldHere) {
      for (const d of collectDescendants(tasks, task.id)) seen.add(d.id)
      return
    }
    for (const kid of kids) walk(kid, depth + 1)
  }
  for (const t of tasks) {
    const isRoot = !t.parentId || !tasks.some((p) => p.id === t.parentId)
    if (isRoot) walk(t, 0)
  }
  for (const t of tasks) if (!seen.has(t.id)) walk(t, 0)
  if (opts.maxLines && out.length > opts.maxLines) {
    const rest = out.length - (opts.maxLines - 1)
    return [
      ...out.slice(0, Math.max(0, opts.maxLines - 1)),
      { id: null, text: `… 其余 ${rest} 项在 /todo 查看`, depth: 0 },
    ]
  }
  return out
}

function collectDescendants(tasks: readonly Task[], id: string): Task[] {
  const children = childrenMap(tasks)
  const out: Task[] = []
  const seen = new Set<string>([id])
  const stack = [...(children.get(id) ?? [])]
  while (stack.length) {
    const t = stack.pop()!
    if (seen.has(t.id)) continue
    seen.add(t.id)
    out.push(t)
    stack.push(...(children.get(t.id) ?? []))
  }
  return out
}

export function treeLines(tasks: readonly Task[], opts: TreeOptions = {}): string[] {
  return treeEntries(tasks, opts).map((e) => (e.depth > 0 ? '  '.repeat(e.depth - 1) + '└ ' : '') + e.text)
}

export function panelLines(state: TodoState): string[] {
  const list = state.active
  if (!list) return []
  const stats = progressStats(list.tasks)
  const lines: string[] = [
    `待办 v${state.version} · ${safeText(list.title, 24)}`,
    `进度 ${progressBar(stats.percent)} ${stats.completed}/${stats.total} · 执行中 ${stats.in_progress} · 待办 ${stats.pending} · 阻塞 ${stats.blocked}`,
  ]
  if (list.tasks.length === 0) {
    lines.push('暂无任务 · /todo 添加或导入已批准计划')
  } else {
    lines.push(...treeLines(list.tasks, { fold: true, maxLines: 7 }))
  }
  return lines
}

export function detailCountsText(counts: Record<Section, number> | undefined): string {
  if (!counts) return '无详情'
  return `必须遵守 ${counts.constraints ?? 0} · 实现建议 ${counts.suggestions ?? 0} · 验收细节 ${counts.acceptance ?? 0}`
}

function historyLine(h: NonNullable<ReadSummary['history']>[number]): string {
  const when = h.archivedAt ? new Date(h.archivedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间'
  return `${safeText(h.title, 36)} · ${h.completed}/${h.total} 完成 · ${h.source === 'plan' ? '计划' : '手动'}${h.planRevision ? ' v' + h.planRevision : ''} · 归档于 ${when}`
}

export function renderReadText(result: ReadSummary): string {
  const out: string[] = []
  if (!result.listId) {
    out.push(`当前没有待办清单（版本 v${result.version}）`)
    if (result.historyCount) out.push(`历史清单 ${result.historyCount} 份，可用 /todo history 查看或恢复`)
    return out.join('\n')
  }
  out.push(
    `待办清单「${safeText(result.title, 60)}」 · 版本 v${result.version} · ${result.source === 'plan' ? '来自已批准计划' : '独立任务'}`,
  )
  if (result.goal) out.push(`目标：${safeText(result.goal, 200)}`)
  if (result.source === 'plan')
    out.push(
      `计划修订 v${result.planRevision ?? 0} · 全局约束 ${result.constraintsCount ?? 0} 项（正文请按需用 todo_read & section 读取详情文件）`,
    )
  if (result.progress) {
    const p = result.progress
    out.push(
      `进度 ${progressBar(p.total ? Math.round((p.completed / p.total) * 100) : 0)} ${p.completed}/${p.total} · 执行中 ${p.in_progress} · 待办 ${p.pending} · 阻塞 ${p.blocked} · 取消 ${p.cancelled}`,
    )
  }
  if (result.item) {
    const t = result.item
    out.push(
      `任务 ${safeText(t.id, 40)} · ${safeText(t.title, 120)} · ${t.statusLabel}${t.agentId ? ' · 执行者 ' + safeText(t.agentId, 40) : ''}`,
    )
    if (t.goal) out.push(`目标：${safeText(t.goal, 200)}`)
    if (t.dependsOn.length) out.push(`依赖：${t.dependsOn.map((d) => safeText(d, 40)).join('、')}`)
    if (t.detail)
      out.push(
        `详情索引 v${t.detail.revision} · ${detailCountsText(t.detail.counts)} · 文件 ${safeText(t.detail.file, 240)}`,
      )
    for (const parent of t.parents ?? [])
      out.push(
        '继承 ' +
          parent.id +
          (parent.detail
            ? ' · v' +
              parent.detail.revision +
              ' · ' +
              detailCountsText(parent.detail.counts) +
              ' · ' +
              parent.detail.file
            : ''),
      )
    if (t.report)
      out.push(
        `执行者报告：${t.report.ok ? '完成' : '未通过'} · ${safeText(t.report.agentId, 40)}${t.report.summary ? ' · ' + safeText(t.report.summary, 160) : ''}`,
      )
    if (t.evidence)
      out.push(
        `验收证据：v${t.evidence.version}${t.evidence.text ? ' · ' + safeText(t.evidence.text, 200) : '（正文需 detail:true 读取）'}`,
      )
    if (t.detailError) out.push(`详情读取失败：${safeText(t.detailError, 200)}`)
    if (result.detailText !== undefined) out.push('', '—— 本地详情正文 ——', result.detailText)
    else if (t.detail && !result.detailText)
      out.push('（未请求正文；传 detail:true 或 section 读取本地详情）')
    return out.join('\n')
  }
  if (result.items) {
    if (result.items.some((t) => t.detail))
      out.push('详情数量按 [必须遵守/实现建议/验收细节] 排列。用 todo_read(id, section) 读取单项分类。')
    const entries = treeEntries(result.items as unknown as Task[], { fold: false })
    if (entries.length === 0) out.push('（暂无任务）')
    for (const e of entries) {
      const t = result.items.find((x) => x.id === e.id)
      let line = (e.depth > 0 ? '  '.repeat(e.depth - 1) + '└ ' : '') + e.text
      if (t?.detail)
        line += ` · 详情 v${t.detail.revision} [${t.detail.counts.constraints}/${t.detail.counts.suggestions}/${t.detail.counts.acceptance}]`
      for (const p of t?.parents ?? [])
        if (p.detail)
          line +=
            ' · 继承 ' +
            p.id +
            ' [' +
            [p.detail.counts.constraints, p.detail.counts.suggestions, p.detail.counts.acceptance].join('/') +
            ']'
      out.push(line)
    }
  }
  if (result.history?.length) {
    out.push('', `历史清单（${result.history.length}）：`)
    result.history.forEach((h, i) => out.push(`${i + 1}. ${historyLine(h)}`))
  }
  return out.join('\n')
}

export function renderUpdateText(result: UpdateResult): string {
  const parts = result.applied.map((a) => {
    if (a.op === 'archive' || a.op === 'clear' || a.op === 'restore')
      return `${a.op}${a.listId ? ' ' + a.listId : ''}`
    const status = a.status ? '→' + a.status : ''
    return `${a.op}${a.id ? ' ' + a.id : ''}${status}`
  })
  const c = result.counts
  const total = result.total
  return `已应用 ${result.applied.length} 项变更（${parts.join('，')}） · 版本 v${result.version} · 完成 ${c.completed}/${total} · 执行中 ${c.in_progress} · 待办 ${c.pending} · 阻塞 ${c.blocked} · 取消 ${c.cancelled}`
}
