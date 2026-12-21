import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  matchesKey,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import type { ReviewAction, ReviewData } from './ui-types.ts'
import {
  type DetailDocument,
  type DetailLoadResult,
  type DetailSection,
  type NormalizedReviewData,
  composeSides,
  decisionDetailDocument,
  fitWidth,
  getReviewActions,
  normalizeReviewAction,
  normalizeReviewData,
  sanitizeSingleLine,
  sanitizeText,
  sectionDetailDocument,
  taskDetailDocument,
  truncateWidth,
  wrapDisplayText,
} from './ui-text.ts'

type SectionKey = DetailSection | 'decisions' | 'tasks'
type RowKind = 'section' | 'task' | 'decision' | 'action' | 'divider'

interface ReviewRow {
  key: string
  kind: RowKind
  label: string
  section?: SectionKey
  index?: number
  action?: ReviewAction
  description?: string
  dangerous?: boolean
}

interface BodyLine {
  text: string
  key?: string
  header: boolean
}

interface LayoutMetrics {
  cardWidth: number
  height: number
  bordered: boolean
  innerWidth: number
  bodyHeight: number
}

interface DetailState {
  doc: DetailDocument
  lines: string[]
  styled: string[]
  maxLineWidth: number
  scrollX: number
  scrollY: number
  returnKey: string
}

const MAX_CARD_WIDTH = 112
const MAX_CARD_HEIGHT = 38
const H_SCROLL_STEP = 8

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function ensureWidth(line: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  if (safeWidth === 0) return ''
  const currentWidth = visibleWidth(line)
  if (currentWidth === safeWidth) return line
  if (currentWidth < safeWidth) return line + ' '.repeat(safeWidth - currentWidth)
  return truncateToWidth(line, safeWidth, '', false)
}

/** Native Pi TUI review overlay. It only returns an action through done(); it never persists or approves by itself. */
export class ReviewComponent implements Component {
  readonly plan: NormalizedReviewData
  private readonly theme: Theme
  private readonly tui: TUI
  private readonly readOnly: boolean
  private readonly done: (action: ReviewAction) => void
  private readonly detailLoader: (id: string) => string
  private readonly maxHeight: number
  private readonly expanded: Record<SectionKey, boolean> = {
    goal: true,
    body: false,
    decisions: true,
    tasks: true,
    changes: false,
    acceptance: true,
  }
  private readonly expandedTasks = new Set<number>()
  private readonly detailCache = new Map<string, DetailLoadResult>()
  private selectedKey = 'section:goal'
  private lastContentKey = 'section:goal'
  private pendingReveal = false
  private scrollTop = 0
  private detail?: DetailState
  private lastMetrics?: LayoutMetrics
  private lastHitMap: Array<string | undefined> = []
  private closed = false

  constructor(
    tui: TUI,
    theme: Theme,
    plan: ReviewData,
    getDetail: (id: string) => string,
    readOnly: boolean,
    done: (action: ReviewAction) => void,
    maxHeight?: number,
  ) {
    this.tui = tui
    this.theme = theme
    this.plan = normalizeReviewData(plan)
    this.readOnly = readOnly
    this.done = done
    this.detailLoader = typeof getDetail === 'function' ? getDetail : () => ''
    const terminalRows = Math.max(1, Math.floor(tui.terminal?.rows ?? 24))
    const availableHeight = Math.min(
      MAX_CARD_HEIGHT,
      Math.floor(terminalRows * 0.94),
      Math.max(1, terminalRows - 2),
    )
    this.maxHeight = Math.max(1, Math.floor(maxHeight ?? availableHeight))
  }

  invalidate(): void {
    // Every frame is built from the current state; nothing is cached across frames.
  }

  dispose(): void {
    this.closed = true
  }

  render(width: number): readonly string[] {
    const outerWidth = Math.max(1, Math.floor(width))
    const cardWidth = Math.min(outerWidth, MAX_CARD_WIDTH)
    const leftPad = Math.floor((outerWidth - cardWidth) / 2)
    const rightPad = outerWidth - leftPad - cardWidth
    const metrics = this.computeMetrics(cardWidth)
    this.lastMetrics = metrics

    if (metrics.height < 3) {
      this.lastHitMap = []
      const title = this.detail
        ? `计划审阅 / ${this.detail.doc.title} · ${this.detail.doc.subtitle}`
        : `计划审阅 · ${this.plan.title}`
      const first = fitWidth(this.theme.fg('accent', title), cardWidth)
      const cardLines = metrics.height > 1 ? [first, fitWidth('', cardWidth)] : [first]
      return cardLines
        .slice(0, metrics.height)
        .map((line) => this.addOuterPadding(line, cardWidth, leftPad, rightPad))
    }

    const cardLines = this.detail ? this.renderDetail(metrics) : this.renderMain(metrics)
    return cardLines
      .slice(0, metrics.height)
      .map((line) => this.addOuterPadding(ensureWidth(line, cardWidth), cardWidth, leftPad, rightPad))
  }

  handleInput(data: string): void {
    if (this.closed) return
    if (matchesKey(data, 'ctrl+c')) {
      this.finish('back')
      return
    }
    if (this.detail) {
      this.handleDetailInput(data)
      return
    }
    this.handleMainInput(data)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed) return undefined
    if (event.type === 'wheel' && event.wheelDelta) {
      const direction = event.wheelDelta < 0 ? -1 : 1
      if (this.detail) {
        const metrics = this.currentMetrics()
        const maxY = Math.max(0, this.detail.lines.length - metrics.bodyHeight)
        const next = clamp(this.detail.scrollY + direction * 3, 0, maxY)
        const changed = next !== this.detail.scrollY
        this.detail.scrollY = next
        if (changed) this.requestRender()
        return { handled: true, render: changed }
      }
      const rows = this.buildRows()
      const selectable = rows.filter((row) => row.kind !== 'divider')
      const index = this.selectedIndex(selectable)
      this.moveSelection(selectable, index, direction)
      return { handled: true, render: true }
    }
    if ((event.type === 'press' || event.type === 'click') && event.button === 'left' && !this.detail) {
      const rowIndex = Math.max(0, Math.floor(event.y))
      const key = this.lastHitMap[rowIndex]
      if (!key) return { handled: true }
      const selectable = this.buildRows().filter((row) => row.kind !== 'divider')
      const row = selectable.find((candidate) => candidate.key === key)
      if (!row) return { handled: true }
      const changed = this.selectedKey !== row.key
      this.selectedKey = row.key
      if (row.kind !== 'action') this.lastContentKey = row.key
      this.pendingReveal = false
      if (changed) this.requestRender()
      return { handled: true, focus: true, render: changed }
    }
    return undefined
  }

  private computeMetrics(cardWidth: number): LayoutMetrics {
    const terminalRows = Math.max(1, Math.floor(this.tui.terminal?.rows ?? 24))
    const overlayCap = Math.min(
      MAX_CARD_HEIGHT,
      Math.floor(terminalRows * 0.94),
      Math.max(1, terminalRows - 2),
    )
    const height = Math.max(1, Math.min(this.maxHeight, overlayCap))
    const bordered = cardWidth >= 20 && height >= 8
    const innerWidth = bordered ? Math.max(1, cardWidth - 4) : Math.max(1, cardWidth)
    const bodyHeight = bordered ? Math.max(1, height - 6) : Math.max(1, height - 2)
    return { cardWidth, height, bordered, innerWidth, bodyHeight }
  }

  private currentMetrics(): LayoutMetrics {
    if (this.lastMetrics) return this.lastMetrics
    const width = Math.max(1, Math.floor(this.tui.terminal?.columns ?? 100))
    return this.computeMetrics(Math.min(MAX_CARD_WIDTH, width))
  }

  private addOuterPadding(line: string, cardWidth: number, leftPad: number, rightPad: number): string {
    return ' '.repeat(leftPad) + ensureWidth(line, cardWidth) + ' '.repeat(rightPad)
  }

  private buildRows(): ReviewRow[] {
    const rows: ReviewRow[] = []
    const section = (key: SectionKey, label: string) => {
      rows.push({ key: `section:${key}`, kind: 'section', section: key, label })
    }
    section('goal', '目标')
    section('body', '计划正文')
    section('decisions', `关键决策 (${this.plan.decisions.length})`)
    if (this.expanded.decisions) {
      this.plan.decisions.forEach((decision, index) => {
        rows.push({
          key: `decision:${index}`,
          kind: 'decision',
          index,
          label: sanitizeSingleLine(decision.text) || '（空决策）',
        })
      })
    }
    section('tasks', `任务 (${this.plan.tasks.length})`)
    if (this.expanded.tasks) {
      this.plan.tasks.forEach((task, index) => {
        rows.push({ key: `task:${index}`, kind: 'task', index, label: task.title })
      })
    }
    section('changes', `变更摘要 (${this.plan.changes.length})`)
    section('acceptance', `验收标准 (${this.plan.acceptance.length})`)
    rows.push({ key: 'divider:actions', kind: 'divider', label: this.readOnly ? '只读操作' : '审阅操作' })
    for (const info of getReviewActions(this.readOnly)) {
      rows.push({
        key: `action:${info.action}`,
        kind: 'action',
        action: info.action,
        label: info.label,
        description: info.description,
        dangerous: info.dangerous,
      })
    }
    return rows
  }

  private selectedIndex(selectable: readonly ReviewRow[]): number {
    const index = selectable.findIndex((row) => row.key === this.selectedKey)
    if (index >= 0) return index
    if (selectable.length === 0) return 0
    this.selectedKey = selectable[0].key
    return 0
  }

  private handleMainInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.finish('back')
      return
    }
    const rows = this.buildRows()
    const selectable = rows.filter((row) => row.kind !== 'divider')
    if (selectable.length === 0) {
      this.finish('back')
      return
    }
    const index = this.selectedIndex(selectable)
    const current = selectable[index]

    if (matchesKey(data, 'up') || matchesKey(data, 'k') || matchesKey(data, 'ctrl+p')) {
      this.moveSelection(selectable, index, -1)
      return
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'j') || matchesKey(data, 'ctrl+n')) {
      this.moveSelection(selectable, index, 1)
      return
    }
    if (matchesKey(data, 'pageUp')) {
      this.moveSelection(selectable, index, -this.pageStep())
      return
    }
    if (matchesKey(data, 'pageDown')) {
      this.moveSelection(selectable, index, this.pageStep())
      return
    }
    if (matchesKey(data, 'home')) {
      this.selectRow(selectable[0])
      return
    }
    if (matchesKey(data, 'end')) {
      this.selectRow(selectable[selectable.length - 1])
      return
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab')) {
      if (current.kind === 'action') {
        const target =
          selectable.find((row) => row.key === this.lastContentKey) ??
          selectable.find((row) => row.kind !== 'action')
        if (target) {
          this.selectedKey = target.key
          this.pendingReveal = true
          this.requestRender()
        }
      } else {
        this.lastContentKey = current.key
        const target =
          selectable.find((row) => row.key === 'action:back') ??
          [...selectable].reverse().find((row) => row.kind === 'action')
        if (target) {
          this.selectedKey = target.key
          this.pendingReveal = true
          this.requestRender()
        }
      }
      return
    }
    if (matchesKey(data, 'space') || data === ' ') {
      this.secondaryAction(current)
      return
    }
    if (matchesKey(data, 'left')) {
      this.setRowExpanded(current, false)
      return
    }
    if (matchesKey(data, 'right')) {
      this.setRowExpanded(current, true)
      return
    }
    if (matchesKey(data, 'enter') || matchesKey(data, 'return')) {
      this.primaryAction(current)
    }
  }

  private handleDetailInput(data: string): void {
    const detail = this.detail
    if (!detail) return
    if (matchesKey(data, 'escape') || matchesKey(data, 'backspace') || matchesKey(data, 'q')) {
      this.returnToMain()
      return
    }
    const metrics = this.currentMetrics()
    const maxY = Math.max(0, detail.lines.length - metrics.bodyHeight)
    const layout = this.detailLayout(metrics.innerWidth, detail.lines.length)
    const maxX = Math.max(0, detail.maxLineWidth - layout.textWidth)
    const page = Math.max(1, metrics.bodyHeight - 1)
    let changed = false

    if (matchesKey(data, 'up') || matchesKey(data, 'k') || matchesKey(data, 'ctrl+p')) {
      const next = clamp(detail.scrollY - 1, 0, maxY)
      changed = next !== detail.scrollY
      detail.scrollY = next
    } else if (matchesKey(data, 'down') || matchesKey(data, 'j') || matchesKey(data, 'ctrl+n')) {
      const next = clamp(detail.scrollY + 1, 0, maxY)
      changed = next !== detail.scrollY
      detail.scrollY = next
    } else if (matchesKey(data, 'pageUp')) {
      const next = clamp(detail.scrollY - page, 0, maxY)
      changed = next !== detail.scrollY
      detail.scrollY = next
    } else if (matchesKey(data, 'pageDown')) {
      const next = clamp(detail.scrollY + page, 0, maxY)
      changed = next !== detail.scrollY
      detail.scrollY = next
    } else if (matchesKey(data, 'home')) {
      changed = detail.scrollY !== 0
      detail.scrollY = 0
    } else if (matchesKey(data, 'end')) {
      changed = detail.scrollY !== maxY
      detail.scrollY = maxY
    } else if (matchesKey(data, 'left') || matchesKey(data, 'h')) {
      const next = clamp(detail.scrollX - H_SCROLL_STEP, 0, maxX)
      changed = next !== detail.scrollX
      detail.scrollX = next
    } else if (matchesKey(data, 'right') || matchesKey(data, 'l')) {
      const next = clamp(detail.scrollX + H_SCROLL_STEP, 0, maxX)
      changed = next !== detail.scrollX
      detail.scrollX = next
    } else if (matchesKey(data, '0') || data === '0') {
      changed = detail.scrollX !== 0
      detail.scrollX = 0
    } else if (matchesKey(data, '$') || data === '$') {
      changed = detail.scrollX !== maxX
      detail.scrollX = maxX
    }
    if (changed) this.requestRender()
  }

  private selectRow(row: ReviewRow | undefined): void {
    if (!row) return
    const changed = this.selectedKey !== row.key
    this.selectedKey = row.key
    if (row.kind !== 'action') this.lastContentKey = row.key
    this.pendingReveal = false
    if (changed) this.requestRender()
  }

  private moveSelection(selectable: readonly ReviewRow[], index: number, delta: number): void {
    const next = clamp(index + delta, 0, selectable.length - 1)
    if (next !== index) this.selectRow(selectable[next])
  }

  private secondaryAction(row: ReviewRow): void {
    if (row.kind === 'section' && row.section) {
      this.setSectionExpanded(row.section, !this.expanded[row.section])
    } else if (row.kind === 'task' && row.index !== undefined) {
      this.setTaskExpanded(row.index, !this.expandedTasks.has(row.index))
    }
  }

  private setRowExpanded(row: ReviewRow, value: boolean): void {
    if (row.kind === 'section' && row.section) {
      this.setSectionExpanded(row.section, value)
    } else if (row.kind === 'task' && row.index !== undefined) {
      this.setTaskExpanded(row.index, value)
    }
  }

  private setSectionExpanded(section: SectionKey, value: boolean): void {
    if (this.expanded[section] === value) return
    this.expanded[section] = value
    if (!value) {
      if (section === 'decisions' && this.selectedKey.startsWith('decision:'))
        this.selectedKey = 'section:decisions'
      if (section === 'tasks' && this.selectedKey.startsWith('task:')) this.selectedKey = 'section:tasks'
    } else {
      this.pendingReveal = true
    }
    this.requestRender()
  }

  private setTaskExpanded(index: number, value: boolean): void {
    const had = this.expandedTasks.has(index)
    if (had === value) return
    if (value) this.expandedTasks.add(index)
    else this.expandedTasks.delete(index)
    this.pendingReveal = true
    this.requestRender()
  }

  private primaryAction(row: ReviewRow): void {
    if (row.kind === 'action' && row.action) {
      this.finish(row.action)
      return
    }
    if (row.kind === 'section' && row.section) {
      if (row.section === 'decisions' || row.section === 'tasks') {
        this.setSectionExpanded(row.section, !this.expanded[row.section])
      } else {
        this.openSectionDetail(row.section)
      }
      return
    }
    if (row.kind === 'task' && row.index !== undefined) {
      this.openTaskDetail(row.index)
      return
    }
    if (row.kind === 'decision' && row.index !== undefined) {
      this.openDecisionDetail(row.index)
    }
  }

  private openSectionDetail(section: DetailSection): void {
    this.enterDetail(sectionDetailDocument(this.plan, section))
  }

  private openTaskDetail(index: number): void {
    const task = this.plan.tasks[index]
    if (!task) return
    const loaded = this.loadDetail(task.sourceId)
    this.enterDetail(taskDetailDocument(this.plan, index, loaded))
  }

  private openDecisionDetail(index: number): void {
    const decision = this.plan.decisions[index]
    if (!decision) return
    const loaded = this.loadDetail(decision.sourceId)
    this.enterDetail(decisionDetailDocument(this.plan, index, loaded))
  }

  private loadDetail(sourceId: string): DetailLoadResult {
    const cached = this.detailCache.get(sourceId)
    if (cached) return cached
    let result: DetailLoadResult
    try {
      const value = this.detailLoader(sourceId)
      result = { text: sanitizeText(typeof value === 'string' ? value : value == null ? '' : String(value)) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result = { error: sanitizeSingleLine(message) || '未知错误' }
    }
    this.detailCache.set(sourceId, result)
    return result
  }

  private enterDetail(document: DetailDocument): void {
    const lines: string[] = []
    for (const rawLine of document.lines) {
      const safe = sanitizeText(rawLine)
      lines.push(...safe.split('\n'))
    }
    if (lines.length === 0) lines.push('')
    const maxLineWidth = lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0)
    const styled = lines.map((line) => this.styleDetailLine(line))
    this.detail = {
      doc: {
        title: sanitizeSingleLine(document.title) || '详情',
        subtitle: sanitizeSingleLine(document.subtitle),
        lines,
      },
      lines,
      styled,
      maxLineWidth,
      scrollX: 0,
      scrollY: 0,
      returnKey: this.selectedKey,
    }
    this.requestRender()
  }

  private styleDetailLine(line: string): string {
    if (!line) return ''
    if (/^\s*#{1,6}\s/.test(line)) return this.theme.fg('accent', this.theme.bold(line))
    if (/^\s*(```|~~~)/.test(line)) return this.theme.fg('dim', line)
    const bullet = line.match(/^(\s*)([-*]\s)(.*)$/s)
    if (bullet) return bullet[1] + this.theme.fg('accent', bullet[2]) + bullet[3]
    const numbered = line.match(/^(\s*)(\d+\.\s)(.*)$/s)
    if (numbered) return numbered[1] + this.theme.fg('accent', numbered[2]) + numbered[3]
    return line
  }

  private returnToMain(): void {
    const returnKey = this.detail?.returnKey
    this.detail = undefined
    if (returnKey) this.selectedKey = returnKey
    this.pendingReveal = true
    this.requestRender()
  }

  private finish(action: ReviewAction): void {
    if (this.closed) return
    this.closed = true
    this.done(normalizeReviewAction(action, this.readOnly))
  }

  private requestRender(): void {
    try {
      this.tui.requestRender()
    } catch {
      // The renderer may already be gone.
    }
  }

  private actionBlockSize(): number {
    return 1 + getReviewActions(this.readOnly).length
  }

  private fixedActionsEnabled(metrics: LayoutMetrics): boolean {
    return metrics.bordered && metrics.bodyHeight - this.actionBlockSize() >= 2
  }

  private pageStep(): number {
    const metrics = this.currentMetrics()
    const fixed = this.fixedActionsEnabled(metrics)
    const viewport = fixed ? metrics.bodyHeight - this.actionBlockSize() : metrics.bodyHeight
    return Math.max(1, viewport - 1)
  }

  private renderMain(metrics: LayoutMetrics): string[] {
    const { lines: bodyLines, headers, rows, dividerLineIndex } = this.buildMainBody(metrics.innerWidth)
    const selectable = rows.filter((row) => row.kind !== 'divider')
    const selectedIndex = this.selectedIndex(selectable)
    const selectedRow = selectable[selectedIndex]
    const selectedLine = headers.get(this.selectedKey) ?? 0
    const fixedActions = this.fixedActionsEnabled(metrics) && dividerLineIndex >= 0
    const actionBlock = fixedActions ? bodyLines.slice(dividerLineIndex) : []
    const contentLines = fixedActions ? bodyLines.slice(0, dividerLineIndex) : bodyLines
    const contentHeight = fixedActions ? metrics.bodyHeight - actionBlock.length : metrics.bodyHeight
    const maxTop = Math.max(0, contentLines.length - contentHeight)
    const selectedIsAction = selectedRow?.kind === 'action'
    if (fixedActions) {
      if (
        this.pendingReveal ||
        (!selectedIsAction &&
          (selectedLine < this.scrollTop || selectedLine >= this.scrollTop + contentHeight))
      ) {
        if (!selectedIsAction) {
          const lead = Math.min(2, Math.floor(contentHeight / 4))
          this.scrollTop = Math.max(0, selectedLine - lead)
        }
        this.pendingReveal = false
      }
    } else if (
      this.pendingReveal ||
      selectedLine < this.scrollTop ||
      selectedLine >= this.scrollTop + metrics.bodyHeight
    ) {
      const lead = Math.min(2, Math.floor(metrics.bodyHeight / 4))
      this.scrollTop = Math.max(0, selectedLine - lead)
      this.pendingReveal = false
    }
    this.scrollTop = clamp(this.scrollTop, 0, maxTop)

    const cardKeys: Array<string | undefined> = new Array(metrics.height).fill(undefined)
    const bodyStart = metrics.bordered ? 3 : 1
    const visibleBody: string[] = []
    if (fixedActions) {
      for (let index = 0; index < contentHeight; index++) {
        const line = contentLines[this.scrollTop + index]
        visibleBody.push(line ? line.text : fitWidth('', metrics.innerWidth))
        if (line?.key) cardKeys[bodyStart + index] = line.key
      }
      for (let index = 0; index < actionBlock.length; index++) {
        const line = actionBlock[index]
        if (!line) continue
        visibleBody.push(line.text)
        const target = bodyStart + contentHeight + index
        if (line.key) cardKeys[target] = line.key
      }
    } else {
      for (let index = 0; index < metrics.bodyHeight; index++) {
        const line = bodyLines[this.scrollTop + index]
        visibleBody.push(line ? line.text : fitWidth('', metrics.innerWidth))
        if (line?.key) cardKeys[bodyStart + index] = line.key
      }
    }
    this.lastHitMap = cardKeys

    const status = this.plan.approved ? '已批准' : '待审阅'
    const left =
      this.theme.fg('muted', '状态 ') +
      this.theme.fg(this.plan.approved ? 'success' : 'warning', status) +
      this.theme.fg(
        'muted',
        ` · 修订 r${this.plan.revision} · 任务 ${this.plan.tasks.length} · 决策 ${this.plan.decisions.length}`,
      ) +
      (this.readOnly ? this.theme.fg('warning', ' · 只读') : '')
    const right = this.theme.fg('dim', `第 ${selectedIndex + 1}/${Math.max(1, selectable.length)} 项`)
    const context = composeSides(left, right, metrics.innerWidth)

    let hintText = '↑↓ 选择 · Enter 打开/切换 · Space 折叠 · Tab 操作 · Esc 返回'
    let hintDangerous = false
    if (selectedRow?.kind === 'action') {
      const danger = selectedRow.dangerous === true
      hintDangerous = danger
      hintText = `${danger ? '危险操作' : '操作'}：${selectedRow.description ?? ''} · Enter 确认 · Esc 返回`
    } else if (selectedRow) {
      const specific = this.rowHint(selectedRow)
      if (specific) hintText = `${specific} · ↑↓ 选择 · Tab 操作 · Esc 返回`
    }
    const hint = fitWidth(this.theme.fg(hintDangerous ? 'warning' : 'dim', hintText), metrics.innerWidth)
    return this.frameLines(metrics, `计划审阅 · ${this.plan.title}`, context, visibleBody, hint)
  }

  private rowHint(row: ReviewRow): string {
    if (row.kind === 'section') {
      if (row.section === 'goal') return 'Enter 查看完整目标 · Space 折叠'
      if (row.section === 'decisions' || row.section === 'tasks') return 'Space/Enter 折叠或展开'
      return 'Enter 查看全文 · Space 折叠'
    }
    if (row.kind === 'task') return 'Enter 查看详情 · Space 展开/收起'
    if (row.kind === 'decision') return 'Enter 查看详情'
    return ''
  }

  private buildMainBody(innerWidth: number): {
    lines: BodyLine[]
    headers: Map<string, number>
    rows: ReviewRow[]
    dividerLineIndex: number
  } {
    const rows = this.buildRows()
    const lines: BodyLine[] = []
    const headers = new Map<string, number>()
    let dividerLineIndex = -1

    const pushLine = (content: string, key: string | undefined, header: boolean, ownerKey = key) => {
      const fitted = fitWidth(content, innerWidth)
      const selected = header && ownerKey === this.selectedKey
      const text = selected ? this.theme.bg('selectedBg', fitted) : fitted
      if (header && ownerKey) headers.set(ownerKey, lines.length)
      lines.push({ text, key: ownerKey, header })
    }

    const appendPreview = (
      value: string,
      ownerKey: string,
      indent: string,
      placeholder: string,
      maxPreviewLines: number,
    ) => {
      const indentWidth = visibleWidth(indent)
      const contentWidth = Math.max(1, innerWidth - indentWidth)
      const wrapped = value ? wrapDisplayText(value, contentWidth) : []
      const source = wrapped.length > 0 ? wrapped : [placeholder]
      const shown = source.slice(0, maxPreviewLines)
      shown.forEach((part) => {
        const text = wrapped.length > 0 ? part : this.theme.fg('dim', part)
        pushLine(indent + text, ownerKey, false, ownerKey)
      })
      if (source.length > maxPreviewLines) {
        pushLine(indent + this.theme.fg('dim', '… 按 Enter 查看完整内容'), ownerKey, false, ownerKey)
      }
    }

    const appendLabeledBlock = (
      ownerKey: string,
      indent: string,
      label: string,
      value: string | undefined,
      placeholder: string,
      maxBlockLines: number,
    ) => {
      const indentWidth = visibleWidth(indent)
      const labelWidth = visibleWidth(label)
      const contentWidth = Math.max(1, innerWidth - indentWidth - labelWidth)
      const text = value?.trim() ?? ''
      const wrapped = text ? wrapDisplayText(text, contentWidth) : [placeholder]
      const shown = wrapped.slice(0, maxBlockLines)
      shown.forEach((part, index) => {
        const left = index === 0 ? indent + this.theme.fg('muted', label) : indent + ' '.repeat(labelWidth)
        const right = text ? part : this.theme.fg('dim', part)
        pushLine(left + right, ownerKey, false, ownerKey)
      })
      if (wrapped.length > maxBlockLines) {
        pushLine(
          indent + ' '.repeat(labelWidth) + this.theme.fg('dim', '… 按 Enter 查看完整详情'),
          ownerKey,
          false,
          ownerKey,
        )
      }
    }

    for (const row of rows) {
      if (row.kind === 'divider') {
        const head = `  ── ${row.label} `
        const fill = '─'.repeat(Math.max(0, innerWidth - visibleWidth(head)))
        pushLine(this.theme.fg('dim', head + fill), undefined, false)
        dividerLineIndex = lines.length - 1
        continue
      }

      const selected = row.key === this.selectedKey
      const arrow = selected ? '→ ' : '  '
      const arrowStyled = this.theme.fg(selected ? 'accent' : 'dim', arrow)

      if (row.kind === 'section' && row.section) {
        const expanded = this.expanded[row.section]
        const icon = this.theme.fg('accent', expanded ? '▾ ' : '▸ ')
        const label = selected
          ? this.theme.fg('accent', this.theme.bold(row.label))
          : this.theme.bold(row.label)
        pushLine(arrowStyled + icon + label, row.key, true)
        if (!expanded) continue
        if (row.section === 'goal') {
          appendPreview(this.plan.goal, row.key, '    ', '（未填写目标）', 5)
        } else if (row.section === 'body') {
          appendPreview(this.plan.body, row.key, '    ', '（正文为空）', 6)
        } else if (row.section === 'changes' || row.section === 'acceptance') {
          const document = sectionDetailDocument(this.plan, row.section)
          appendPreview(document.lines.join('\n'), row.key, '    ', document.lines[0], 5)
        }
        continue
      }

      if (row.kind === 'decision' && row.index !== undefined) {
        const decision = this.plan.decisions[row.index]
        if (!decision) continue
        const body = `[${decision.id}] ${sanitizeSingleLine(decision.text) || '（空决策）'}`
        const label = selected ? this.theme.fg('accent', this.theme.bold(body)) : body
        pushLine(arrowStyled + '  ' + this.theme.fg('accent', '• ') + label, row.key, true)
        continue
      }

      if (row.kind === 'task' && row.index !== undefined) {
        const task = this.plan.tasks[row.index]
        if (!task) continue
        const taskExpanded = this.expandedTasks.has(row.index)
        const icon = this.theme.fg('accent', taskExpanded ? '▾ ' : '▸ ')
        const titleRaw = `[${row.index + 1}] ${task.title}`
        const title = selected
          ? this.theme.fg('accent', this.theme.bold(titleRaw))
          : this.theme.bold(titleRaw)
        const meta: string[] = [`#${task.id}`]
        if (task.detail) {
          meta.push(
            `修订 r${task.detail.revision}`,
            `约束 ${task.detail.counts.constraints}`,
            `建议 ${task.detail.counts.suggestions}`,
            `验收 ${task.detail.counts.acceptance}`,
          )
        }
        meta.push(task.dependsOn.length > 0 ? `依赖 ${task.dependsOn.length}` : '无依赖')
        pushLine(
          arrowStyled + '  ' + icon + title + this.theme.fg('muted', '  ' + meta.join(' · ')),
          row.key,
          true,
        )
        if (!taskExpanded) continue

        const indent = innerWidth >= 22 ? '      ' : '  '
        appendLabeledBlock(row.key, indent, '目标：', task.goal, '（无）', 3)
        const dependencyText =
          task.dependsOn.length > 0
            ? task.dependsOn
                .map((dependency) => {
                  const match = this.plan.tasks.find(
                    (candidate) => candidate.id === dependency || candidate.sourceId === dependency,
                  )
                  return match ? `${match.title}（${match.id}）` : dependency
                })
                .join('、')
            : undefined
        appendLabeledBlock(row.key, indent, '依赖：', dependencyText, '无', 2)
        const detailSummary = task.detail
          ? `修订 r${task.detail.revision} · 约束 ${task.detail.counts.constraints} · 建议 ${task.detail.counts.suggestions} · 验收 ${task.detail.counts.acceptance}`
          : undefined
        appendLabeledBlock(row.key, indent, '详情：', detailSummary, '无修订元数据', 2)
        pushLine(indent + this.theme.fg('dim', 'Enter 查看完整详情'), row.key, false, row.key)
        continue
      }

      if (row.kind === 'action') {
        const danger = row.dangerous === true
        const labelColor = danger ? 'warning' : selected ? 'accent' : 'text'
        const label = this.theme.fg(labelColor, this.theme.bold(row.label))
        const suffix = danger ? this.theme.fg('warning', '  [危险]') : ''
        pushLine(arrowStyled + label + suffix, row.key, true)
      }
    }

    return { lines, headers, rows, dividerLineIndex }
  }

  private renderDetail(metrics: LayoutMetrics): string[] {
    const detail = this.detail
    if (!detail) return []
    const totalLines = detail.lines.length
    const maxY = Math.max(0, totalLines - metrics.bodyHeight)
    detail.scrollY = clamp(detail.scrollY, 0, maxY)
    const layout = this.detailLayout(metrics.innerWidth, totalLines)
    const maxX = Math.max(0, detail.maxLineWidth - layout.textWidth)
    detail.scrollX = clamp(detail.scrollX, 0, maxX)

    const visibleBody: string[] = []
    for (let row = 0; row < metrics.bodyHeight; row++) {
      const lineIndex = detail.scrollY + row
      if (lineIndex >= totalLines) {
        visibleBody.push(fitWidth('', metrics.innerWidth))
        continue
      }
      const sliced = sliceByColumn(detail.styled[lineIndex] ?? '', detail.scrollX, layout.textWidth, true)
      const content = fitWidth(sliced, layout.textWidth)
      if (layout.gutterWidth > 0) {
        const number = String(lineIndex + 1).padStart(layout.gutterDigits, ' ')
        visibleBody.push(this.theme.fg('dim', `${number} │ `) + content)
      } else {
        visibleBody.push(content)
      }
    }
    this.lastHitMap = []

    const firstRow = totalLines > 0 ? detail.scrollY + 1 : 0
    const lastRow = Math.min(totalLines, detail.scrollY + metrics.bodyHeight)
    const totalCols = Math.max(1, detail.maxLineWidth)
    const startCol = detail.maxLineWidth > 0 ? Math.min(totalCols, detail.scrollX + 1) : 1
    const endCol = detail.maxLineWidth > 0 ? Math.min(totalCols, detail.scrollX + layout.textWidth) : 1
    const left = this.theme.fg('muted', detail.doc.subtitle)
    const right = this.theme.fg(
      'dim',
      `行 ${firstRow}-${lastRow}/${totalLines} · 列 ${startCol}-${endCol}/${totalCols}`,
    )
    const context = composeSides(left, right, metrics.innerWidth)
    const hint = fitWidth(
      this.theme.fg('dim', '↑↓/PgUp PgDn 纵向 · ←→/hl 横移 · 0/$ 左右首尾 · Esc 返回'),
      metrics.innerWidth,
    )
    return this.frameLines(metrics, `计划审阅 / ${detail.doc.title}`, context, visibleBody, hint)
  }

  private detailLayout(
    innerWidth: number,
    totalLines: number,
  ): {
    gutterWidth: number
    gutterDigits: number
    textWidth: number
  } {
    const digits = Math.max(1, String(Math.max(1, totalLines)).length)
    const gutterWidth = innerWidth >= 32 && digits <= 6 ? digits + 3 : 0
    const gutterDigits = gutterWidth > 0 ? digits : 0
    return { gutterWidth, gutterDigits, textWidth: Math.max(1, innerWidth - gutterWidth) }
  }

  private frameLines(
    metrics: LayoutMetrics,
    title: string,
    context: string,
    bodyRows: readonly string[],
    hint: string,
  ): string[] {
    if (!metrics.bordered) {
      return [
        fitWidth(context, metrics.cardWidth),
        ...bodyRows.map((row) => fitWidth(row, metrics.cardWidth)),
        fitWidth(hint, metrics.cardWidth),
      ]
    }
    const top = this.drawTopBorder(title, metrics.cardWidth)
    const middle = this.theme.fg('borderMuted', `├${'─'.repeat(Math.max(0, metrics.cardWidth - 2))}┤`)
    const bottom = this.theme.fg('borderMuted', `╰${'─'.repeat(Math.max(0, metrics.cardWidth - 2))}╯`)
    const side = (content: string) =>
      this.theme.fg('borderMuted', '│ ') +
      fitWidth(content, metrics.innerWidth) +
      this.theme.fg('borderMuted', ' │')
    return [top, side(context), middle, ...bodyRows.map((row) => side(row)), middle, side(hint), bottom]
  }

  private drawTopBorder(title: string, width: number): string {
    const left = '╭─ '
    const right = '─╮'
    const maxTitle = Math.max(1, width - visibleWidth(left) - 1 - visibleWidth(right))
    const fittedTitle = truncateWidth(title, maxTitle)
    const fill = Math.max(0, width - visibleWidth(left) - visibleWidth(fittedTitle) - 1 - visibleWidth(right))
    return (
      this.theme.fg('borderMuted', left) +
      this.theme.fg('accent', this.theme.bold(fittedTitle)) +
      this.theme.fg('borderMuted', ' ' + '─'.repeat(fill) + right)
    )
  }
}
