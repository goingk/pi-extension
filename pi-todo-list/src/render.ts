import { DEFAULT_WORK_GOAL } from './links.ts'
import { labels, type Section } from './common/storage.ts'
import type { ReadSummary, Task, TaskStatus, TodoState, UpdateResult } from './types.ts'

const ERRORS: Record<string, string> = {
  'Invalid task list': '任务列表格式无效',
  'Task limit 300': '任务数量超过 300 项',
  'Invalid task id': '任务编号无效',
  'Duplicate task': '任务编号重复',
  'Missing title': '任务缺少标题',
  'Invalid dependencies': '任务依赖格式无效',
  'Invalid parent id': '上级任务编号无效',
  'Unknown parent': '上级任务不存在',
  'Parent cycle': '任务父子层级形成循环',
  'Unknown dependency': '依赖的任务不存在',
  'Self dependency': '任务不能依赖自身',
  'Cannot depend on ancestor': '子任务不能依赖上级任务',
  'Cannot depend on descendant': '任务不能依赖下级任务',
  'Inherited dependency cycle': '任务继承的依赖形成循环',
  'Dependency cycle': '任务依赖形成循环',
  'Invalid goal': '任务目标格式无效',
  'Invalid evidence': '验收证据格式无效',
  'Dependency limit 300': '任务依赖数量过多',
  'Invalid dependency id': '依赖编号无效',
  'Reopen before completing': '已取消的任务不能直接完成，请先重新打开',
  'Unblock or reopen': '请先解除阻塞或重新打开任务',
  'Incomplete dependencies for': '依赖未完成',
  'Open subtasks for': '仍有未完成子任务，不能完成',
  'Missing evidence': '本次验收必须提供独立验收证据 evidence',
  'Reverification needs version and new evidence': '修订后完成须携当前版本号 version 与新验收证据',
  'Reverification needs fresh evidence': '旧验收证据不能用于当前修订，请提供本次复验结果',
  'Cannot start': '当前状态不能开始',
  'Cancelled parent': '上级任务已取消',
  'Blocked parent': '上级任务已阻塞',
  'Completed parent': '上级任务已完成',
  'Cannot block closed task': '已完成或已取消的任务不能阻塞',
  'Task not blocked': '任务未阻塞',
  'Reopen before cancelling': '已完成的任务不能直接取消，请先重新打开',
  'Close subtasks before cancelling': '请先完成或取消子任务，不能取消',
  'Only closed tasks can reopen': '仅已完成或已取消的任务可以重新打开',
  'Reopen parent first': '上级任务已完成或取消，请先处理上级任务',
  'Active or completed dependents': '仍有依赖它的任务处于执行或完成状态',
  'Unknown section': '未知详情分类',
  'ref requires id': '读取引用需指定任务 id',
  'No list': '当前没有待办清单',
  'Unknown task': '任务不存在',
  'Unlinked ref': '未关联该工作引用',
  'Detail requires id': '读取详情需指定任务 id，避免加载无关任务的正文',
  'No active list': '当前没有活动清单',
  'Missing task id': '缺少任务编号 id',
  'Missing changes': '缺少变更列表 changes',
  'Empty changes': '变更列表不能为空',
  'Change limit 100': '单次最多提交 100 项变更',
  'Use detail operations for item edits': '请使用增量操作编辑详情',
  'Invalid arguments': '参数错误，请核对当前操作的字段和类型',
  'Invalid batch. Supply version and a non-empty changes array': '请检查清单版本和变更列表',
  'Invalid update status': '更新时只能核对待办、执行中或已阻塞状态',
  'Invalid version': '版本号格式无效',
  'Stale version, current v': '待办版本已变化，当前版本为 v',
  'Missing version, current v': '缺少版本号，当前版本为 v',
  'Invalid change': '变更格式无效',
  'Reviews and verifiedVersions require complete': '仅完成任务时可提交复核结果',
  'Reviews and verifiedVersions require evidence': '提交复核结果时需要验收证据',
  'refs require add or update': 'refs 仅用于 add/update',
  'Task id exists': '任务编号已存在',
  'Reopen parent': '请先重新打开上级任务',
  'Missing listId': '缺少要恢复的清单编号 listId',
  'Unknown history list': '历史清单不存在',
  'Reopen before editing': '已完成或已取消的任务不能修改，请先重新打开',
  'Closed parent': '目标父任务已结束',
  'detail is only allowed on add. Use detailPatch for updates': '仅新建任务时可填写完整详情，已有任务请增量编辑详情',
  'detailPatch requires update': '仅更新已有任务时可增量编辑详情',
  'Invalid detail object': '详情必须按分类填写',
  'Invalid detail section': '详情分类无效',
  'Invalid section': '详情分类无效',
  'Invalid destination section': '目标详情分类无效',
  'Expected detail strings only. Item IDs are assigned automatically': '各分类只能填写文本条目，条目编号由系统自动分配',
  'Expected a non-empty detailPatch array': '请提供至少一项详情变更',
  'Invalid detailPatch operation': '详情编辑操作无效',
  'detailPatch.add does not accept id. Item IDs are assigned automatically': '追加详情时请勿填写条目编号，系统会自动分配',
  'detailPatch.add requires only section, text': '追加条目只需提供分类和正文',
  'detailPatch.replace requires only section, id, text': '修改条目只需提供当前分类、条目编号和新正文',
  'detailPatch.remove requires only section, id': '删除条目只需提供当前分类和条目编号',
  'detailPatch.move requires only section, id, to': '移动条目只需提供当前分类、条目编号和目标分类',
  'Invalid detail item ID': '详情条目编号无效',
  'Expected detailPatch text to be a string': '详情条目正文必须是文本',
  'Restricted parent for active task': '正在执行的任务不能变更为受上级限制',
  'Incomplete dependencies': '正在执行的任务不能依赖未完成项',
  'Cancel before removing': '请先取消后再移除任务',
  'Remove subtasks first': '请先移除子任务，不能移除',
  'Dependent tasks': '仍有任务依赖它，不能移除',
  'Reverify active edits separately': '修订执行中的任务后请单独复验',
  'Unsupported operation': '不支持的待办操作',
  'Text cannot be empty': '内容不能为空',
  'Invalid session ID': '会话编号无效',
  'Existing file differs. Original preserved': '文件内容冲突，已保留原文件',
  'Task details exceed 300 items or 256 KiB': '任务详情超过 300 项或 256 KiB',
  'Supply either text or ref per item': '每项需提供正文或引用，二选一',
  'Invalid or duplicate item ID': '条目编号无效或重复',
  'Reference unavailable on this branch': '当前分支无法使用该引用',
  'Expected an array of section items': '分类内容必须是数组',
  'Item not found in this section': '当前分类中没有该条目',
  'Invalid work index': '工作引用索引无效',
  'Work detail checksum mismatch': '工作详情校验失败',
  'Invalid detail': '详情校验失败',
  'Invalid title': '标题无效',
  'Invalid reason': '原因无效',
  'Invalid or duplicate review': '复核结果无效或重复',
  'Stale review': '复核版本已过期',
  'Sources changed during submission': '提交时来源已变化，请重新复核',
  'Expected nonempty reviews': '复核结果不能为空',
  'Expected work refs': '关联引用格式无效',
  'Use dependsOn for local tasks': '清单内部依赖请用 dependsOn',
}

function categories(value: string) {
  return value.split(',').map((key) => labels[key as Section] ?? '摘要或关联').join('、')
}

export function errorZh(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const at = text.match(/^Change (\d+(?:-\d+)?)(?: \(([^)]+)\))?: ([\s\S]*)$/)
  if (at) return '第 ' + at[1] + ' 项变更' + (at[2] ? '（' + safeText(at[2]) + '）' : '') + '，' + errorZh(at[3])
  if (text.startsWith('Review required ')) {
    try {
      const rows = JSON.parse(text.slice('Review required '.length))
      return '来源已变化，整批未保存。请逐项复核后重新提交全部变更。\n' +
        rows.map((r: any) => safeText([r.id, r.ref, r.version, categories(r.sections.join(','))].join(' · '))).join('\n')
    } catch { return '来源已变化，请重新复核。' }
  }
  if (text.startsWith('Invalid arguments: ')) return ERRORS['Invalid arguments']
  const mismatch = text.match(/^Status mismatch: expected (pending|in_progress|blocked), current (pending|in_progress|blocked)$/)
  if (mismatch)
    return '任务状态不符，预期为' + STATUS_LABEL[mismatch[1] as TaskStatus] +
      '，当前为' + STATUS_LABEL[mismatch[2] as TaskStatus] + '，整批未保存'
  const [key, ...rest] = text.split(': ')
  if (Object.hasOwn(ERRORS, key)) return ERRORS[key] + (rest.length ? ' ' + safeText(rest.join(': ')) : '')
  for (const prefix of ['Stale version, current v', 'Missing version, current v'])
    if (text.startsWith(prefix)) return ERRORS[prefix] + safeText(text.slice(prefix.length))
  const length = text.match(/^Expected non-empty text of at most (\d+) characters$/)
  if (length) return '内容不能为空，最多 ' + length[1] + ' 个字符'
  if (text.startsWith('Cyclic work reference ')) return '工作引用形成循环'
  if (/^Detail file missing|^Detail checksum mismatch/.test(text)) return '详情文件缺失或校验失败，请恢复原文件。'
  if (/verifiedVersions/.test(text)) return '验收版本无效，请核对引用和版本。'
  if (/work ref|source|removed/i.test(text)) return '关联来源不可用，请核对当前分支中的引用。'
  if (/detail|section|file/i.test(text)) return '详情无效或文件不可用，请核对详情。'
  return '待办操作失败，请核对参数和当前清单。'
}

export function warningZh(value: string) {
  if (value.startsWith('Changed ')) {
    const [, ref, version, keys] = value.split(' ')
    return ref + ' 版本变化 ' + version + ' · ' + categories(keys)
  }
  return value.replace(/^Active participants /, '参与者仍活跃：')
    .replace(/^Offline snapshot /, '来源离线，使用当前分支快照 ')
    .replace(/^Unavailable /, '来源不可用 ').replace(/^Detached /, '来源已解除关联 ')
}

function detailZh(value: string) {
  return value.replace(/^# Task details$/gm, '# 任务详情')
    .replace(/^## (constraints|suggestions|acceptance)$/gim, (_, k) => '## ' + labels[k.toLowerCase() as Section])
    .replace(/^\(none\)$/gim, '（无）').replace(/^No detail$/, '该任务暂无详情')
}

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
    if (task.status === 'blocked' && task.blockReason) line += '（' + safeText(task.blockReason, 40) + '）'
    if (task.evidence && task.status === 'completed') line += ` · 证据 v${task.evidence.version}`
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
    lines.push('暂无任务 · /todo 添加任务')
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

function workLines(task: NonNullable<ReadSummary['item']>) {
  const lines = task.ref ? ['ref ' + task.ref] : []
  for (const source of task.refs ?? []) {
    const parts = [
      source.ref,
      source.id,
      source.title,
      source.goal,
      source.globalGoal === DEFAULT_WORK_GOAL ? '独立任务清单' : source.globalGoal,
      source.version,
      source.revision !== undefined ? 'v' + source.revision : '',
      source.error && '来源不可用',
      source.counts && detailCountsText(source.counts),
      source.constraintsCount ? '全局约束 ' + source.constraintsCount : '',
    ]
    lines.push(
      '关联 ' +
        parts
          .filter(Boolean)
          .map((part) => safeText(part, 200))
          .join(' · '),
    )
  }
  for (const p of task.participants ?? []) {
    lines.push('参与者 ' + safeText([p.id, '#' + p.run, p.role, p.state].join(' '), 240))
    for (const [ref, version] of Object.entries(p.versions))
      lines.push('  ' + safeText(ref, 80) + ' ' + safeText(version, 80))
  }
  if (task.participants?.length) lines.push('报告正文可按需通过参与者工具查看。')
  for (const warning of task.warnings ?? []) lines.push('提示 ' + safeText(warningZh(warning), 500))
  return lines
}

export function renderReadText(result: ReadSummary): string {
  const out: string[] = []
  if (!result.listId) {
    out.push(`当前没有待办清单（版本 v${result.version}）`)
    if (result.historyCount) out.push(`历史清单 ${result.historyCount} 份，可用 /todo history 查看或恢复`)
    for (const h of result.history ?? []) out.push(historyLine(h))
    return out.join('\n')
  }
  out.push(
    `待办清单「${safeText(result.title, 60)}」 · 版本 v${result.version} · ${result.source === 'plan' ? '历史清单' : '独立任务'}`,
  )
  if (result.goal) out.push(`目标：${safeText(result.goal, 200)}`)
  if (result.source === 'plan')
    out.push(
      `计划修订 v${result.planRevision ?? 0} · 全局约束 ${result.constraintsCount ?? 0} 项（全局约束可用任务 id、自身 ref 和 constraints 分类读取）`,
    )
  if (result.progress) {
    const p = result.progress
    out.push(
      `进度 ${progressBar(p.total ? Math.round((p.completed / p.total) * 100) : 0)} ${p.completed}/${p.total} · 执行中 ${p.in_progress} · 待办 ${p.pending} · 阻塞 ${p.blocked} · 取消 ${p.cancelled}`,
    )
  }
  if (result.item) {
    const t = result.item
    out.push(`任务 ${safeText(t.id, 40)} · ${safeText(t.title, 120)} · ${t.statusLabel}`)
    out.push(...workLines(t))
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
        `验收证据：v${t.evidence.version}${t.evidence.text ? ' · ' + safeText(t.evidence.text, 200) : '（使用 section: "all" 读取正文）'}`,
      )
    for (const entry of [t.evidence, ...(t.evidence?.supplements ?? [])]) {
      if (!entry) continue
      if (entry !== t.evidence) out.push('补充证据 ' + safeText(entry.text, 300))
      for (const row of entry.reviews ?? [])
        out.push((row.reason ? '不适用 ' : '复核证据 ') + row.ref + ' ' + row.version + ' · ' + safeText(row.reason ?? row.evidence, 300))
      for (const [ref, version] of Object.entries(entry.versions ?? {}))
        out.push('已验证 ' + ref + ' ' + version)
    }
    if (result.workText !== undefined) {
      const start = result.workBodyStart ?? 0
      const global = result.workHeaderZh ?? result.workText.slice(0, start)
      const text = global + detailZh(result.workText.slice(start))
      return [...out, '—— ' + result.ref + ' ——', text].join('\n')
    }
    if (t.detailError) out.push(`详情读取失败：${errorZh(t.detailError)}`)
    if (result.detailText !== undefined) out.push('', '—— 本地详情正文 ——', detailZh(result.detailText))
    else if (t.detail && !result.detailText)
      out.push('（未请求正文。用 section 指定分类或用 all 读取全部详情）')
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
      if (t) out.push(...workLines(t))
    }
  }
  if (result.history?.length) {
    out.push('', `历史清单（${result.history.length}）：`)
    result.history.forEach((h, i) => out.push(`${i + 1}. ${historyLine(h)}`))
  }
  return out.join('\n')
}

export function renderUpdateText(result: UpdateResult): string {
  const ops: Record<string, string> = {
    add: '新增', update: '修改', remove: '移除', pending: '退回待办', start: '开始', complete: '完成',
    block: '阻塞', unblock: '解除阻塞', cancel: '取消', reopen: '重新打开', archive: '归档', clear: '清空', restore: '恢复',
  }
  const parts = result.applied.map((a) => {
    if (a.op === 'archive' || a.op === 'clear' || a.op === 'restore')
      return `${ops[a.op] ?? '更新'}${a.listId ? ' ' + a.listId : ''}`
    const status = a.status ? '→' + STATUS_LABEL[a.status as TaskStatus] : ''
    return `${ops[a.op] ?? '更新'}${a.id ? ' ' + a.id : ''}${status}`
  })
  const c = result.counts
  const total = result.total
  return (
    `已应用 ${result.applied.length} 项变更（${parts.join('，')}） · 版本 v${result.version} · 完成 ${c.completed}/${total} · 执行中 ${c.in_progress} · 待办 ${c.pending} · 阻塞 ${c.blocked} · 取消 ${c.cancelled}` +
    (result.warnings ?? []).map((w) => '\n提示 ' + safeText(warningZh(w), 500)).join('')
  )
}
