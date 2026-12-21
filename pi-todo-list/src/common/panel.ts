import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import {
  type Component,
  HStack,
  type StackEntry,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'

type PanelOwner = 'plan' | 'todo'

const PANEL_WIDGET_KEY = 'pi-workflow.panel'
const PANEL_MIN_COLUMNS = 80
const PANEL_MIN_ROWS = 12
const MIN_CONVERSATION_COLUMNS = 48
const MIN_PANE_COLUMNS = 24
const MAX_PANE_COLUMNS = 38
const COMPACT_MAX_COLUMNS = 100
const PANEL_STATES_KEY = Symbol.for('pi-workflow.common.panel.states')
const PANEL_WRAPPER = Symbol.for('pi-workflow.common.panel.wrapper')

const ESCAPE_SEQUENCES =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]?|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[\x40-\x5f]?)/g
const C1_SEQUENCES = /(?:\x9b[0-?]*[ -/]*[@-~]?|\x9d[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\)?|[\x80-\x9f])/g
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const REMAINING_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

function sanitizePanelText(value: unknown): string {
  if (value === undefined || value === null) return ''
  let text = typeof value === 'string' ? value : String(value)
  text = text.replace(/\r\n?/g, '\n').replace(/\u0085|[\u2028\u2029]/g, '\n')
  text = text.replace(ESCAPE_SEQUENCES, '').replace(C1_SEQUENCES, '')
  text = text.replace(/\t/g, '    ')
  return text.replace(BIDI_CONTROLS, '').replace(REMAINING_CONTROLS, '')
}

function normalizePanelLines(lines: unknown): string[] {
  if (!Array.isArray(lines)) return []
  const result: string[] = []
  for (const value of lines) {
    const safe = sanitizePanelText(value)
    for (const rawLine of safe.split('\n')) {
      const line = rawLine.replace(/[ \t]+$/g, '')
      if (line.trim().length > 0) result.push(line)
    }
  }
  return result
}

interface PanelOwners {
  plan: string[]
  todo: string[]
}

interface ActivePanel {
  owner: PanelOwner
  lines: string[]
}

interface PanelState {
  owners: PanelOwners
  mode: ExtensionContext['mode']
  controller?: PanelController
}

function getPanelStates(): WeakMap<object, PanelState> {
  const host = globalThis as Record<PropertyKey, unknown>
  const existing = host[PANEL_STATES_KEY]
  if (existing instanceof WeakMap) return existing as WeakMap<object, PanelState>
  const created = new WeakMap<object, PanelState>()
  try {
    Object.defineProperty(globalThis, PANEL_STATES_KEY, {
      value: created,
      enumerable: false,
      configurable: true,
      writable: false,
    })
  } catch {
    try {
      host[PANEL_STATES_KEY] = created
    } catch {
      return created
    }
  }
  const installed = host[PANEL_STATES_KEY]
  return installed instanceof WeakMap ? (installed as WeakMap<object, PanelState>) : created
}

function activePanel(state: PanelState): ActivePanel | undefined {
  if (state.owners.plan.length > 0) return { owner: 'plan', lines: state.owners.plan }
  if (state.owners.todo.length > 0) return { owner: 'todo', lines: state.owners.todo }
  return undefined
}

function fitPlain(text: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  if (safeWidth === 0) return ''
  const cut = truncateToWidth(text, safeWidth, '…', false)
  return cut + ' '.repeat(Math.max(0, safeWidth - visibleWidth(cut)))
}

function compactPlainPanelLines(owner: PanelOwner, lines: readonly string[]): string[] {
  const header = owner === 'plan' ? '计划状态' : '任务状态'
  const rows = [`▎ ${header}`]
  if (lines.length === 1) {
    rows.push(`  ${lines[0]}`)
  } else if (lines.length === 2) {
    rows.push(`  ${lines[0]}`, `  ${lines[1]}`)
  } else if (lines.length > 2) {
    rows.push(`  ${lines[0]}`, `  … 还有 ${lines.length - 1} 行`)
  }
  return rows
}

function renderCompactPanel(
  owner: PanelOwner,
  lines: readonly string[],
  width: number,
  theme?: Theme,
): string[] {
  const safeWidth = Math.max(0, Math.floor(width))
  if (safeWidth === 0) return []
  return compactPlainPanelLines(owner, lines).map((row, index) => {
    const fitted = fitPlain(row, safeWidth)
    if (!theme) return fitted
    return index === 0 ? theme.fg('accent', theme.bold(fitted)) : theme.fg('muted', fitted)
  })
}

function canUseRightPane(columns: number, rows: number): boolean {
  return columns >= PANEL_MIN_COLUMNS && rows >= PANEL_MIN_ROWS
}

function computePaneWidth(columns: number): number {
  return Math.min(
    MAX_PANE_COLUMNS,
    Math.max(MIN_PANE_COLUMNS, Math.round(columns * 0.3)),
    Math.max(MIN_PANE_COLUMNS, columns - 1 - MIN_CONVERSATION_COLUMNS),
  )
}

class PanelPane implements Component {
  private readonly tui: TUI
  private readonly theme: Theme
  private readonly state: PanelState

  constructor(tui: TUI, theme: Theme, state: PanelState) {
    this.tui = tui
    this.theme = theme
    this.state = state
  }

  render(width: number): readonly string[] {
    const active = activePanel(this.state)
    if (!active) return []
    const safeWidth = Math.max(0, Math.floor(width))
    const height = Math.max(1, Math.floor(this.tui.terminal.rows))
    if (safeWidth === 0 || height <= 0) return []
    if (safeWidth < 4)
      return renderCompactPanel(active.owner, active.lines, safeWidth, this.theme).slice(0, height)

    const innerWidth = Math.max(1, safeWidth - 2)
    const headerPlain = `▎ ${active.owner === 'plan' ? '计划状态' : '任务状态'}`
    const result: string[] = [
      ` ${this.theme.fg('accent', this.theme.bold(fitPlain(headerPlain, innerWidth)))} `,
    ]
    if (height === 1) return result
    result.push(` ${this.theme.fg('borderMuted', '─'.repeat(innerWidth))} `)
    const bodyHeight = Math.max(0, height - 2)
    if (bodyHeight === 0) return result

    const textWidth = Math.max(1, innerWidth - 2)
    const wrappedRows: Array<{ text: string; dim: boolean }> = []
    for (const line of active.lines) {
      const wrapped = wrapTextWithAnsi(line, textWidth)
      for (const part of wrapped) wrappedRows.push({ text: part, dim: false })
    }
    if (wrappedRows.length === 0) wrappedRows.push({ text: '（无状态）', dim: true })

    let visibleRows = wrappedRows
    if (wrappedRows.length > bodyHeight) {
      const keep = Math.max(0, bodyHeight - 1)
      visibleRows = wrappedRows.slice(0, keep)
      if (bodyHeight > 0) {
        visibleRows.push({ text: `… 还有 ${wrappedRows.length - keep} 行`, dim: true })
      }
    }
    for (let index = 0; index < bodyHeight; index++) {
      const row = visibleRows[index]
      if (!row) {
        result.push(' '.repeat(safeWidth))
        continue
      }
      const content = `  ${fitPlain(row.text, textWidth)}`
      const styled = row.dim ? this.theme.fg('dim', content) : content
      result.push(` ${styled} `)
    }
    return result.slice(0, height)
  }

  invalidate(): void {}
}

class PanelDivider implements Component {
  private readonly tui: TUI
  private readonly theme: Theme

  constructor(tui: TUI, theme: Theme) {
    this.tui = tui
    this.theme = theme
  }

  render(width: number): readonly string[] {
    if (width < 1) return []
    const height = Math.max(1, Math.floor(this.tui.terminal.rows))
    const bar = this.theme.fg('borderMuted', '│')
    return Array.from({ length: height }, () => bar)
  }

  invalidate(): void {}
}

function componentChildren(value: unknown): readonly Component[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<Component> & { children?: unknown }
  return Array.isArray(candidate.children) &&
    typeof candidate.render === 'function' &&
    typeof candidate.invalidate === 'function'
    ? (candidate.children as readonly Component[])
    : undefined
}

function containsComponent(root: Component, target: Component, depth = 0): boolean {
  if (root === target) return true
  if (depth > 8) return false
  const children = componentChildren(root)
  return children?.some((child) => containsComponent(child, target, depth + 1)) === true
}

function isNativeChatRoot(root: Component, rendererChildren: readonly Component[]): boolean {
  const rootChildren = componentChildren(root)
  if (rootChildren && rootChildren.length === 2 && rendererChildren.length >= 2) {
    const [transcript, dock] = rootChildren
    const transcriptChildren = transcript ? componentChildren(transcript) : undefined
    const dockChildren = dock ? componentChildren(dock) : undefined
    const looksLikeNativeChat =
      transcriptChildren?.length === 1 &&
      transcriptChildren[0] === rendererChildren[0] &&
      (transcript as unknown as { primary?: unknown }).primary === true &&
      dockChildren?.length === rendererChildren.length - 1 &&
      dockChildren.every((child, index) => child === rendererChildren[index + 1])
    if (looksLikeNativeChat) return true
  }
  if (!rendererChildren.every((child) => containsComponent(root, child))) return false
  return rootChildren?.length === 2
}

function getMountableRoot(tui: TUI): Component | undefined {
  if (tui.mode !== 'fullscreen') return undefined
  const viewport = tui as unknown as { layoutRoot?: unknown; setLayoutRoot?: unknown }
  if (typeof viewport.setLayoutRoot !== 'function') return undefined
  const root = viewport.layoutRoot
  if (typeof root !== 'object' || root === null) return undefined
  const candidate = root as Component & { [PANEL_WRAPPER]?: unknown }
  if (candidate[PANEL_WRAPPER]) return undefined
  if (typeof candidate.render !== 'function' || typeof candidate.invalidate !== 'function') return undefined
  if (!isNativeChatRoot(candidate, tui.children)) return undefined
  return candidate
}

class PanelController implements Component {
  disposed = false
  private readonly tui: TUI
  private readonly theme: Theme
  private readonly state: PanelState
  private wrapper?: Component
  private originalRoot?: Component
  private rendererChildren?: readonly Component[]
  private mountScheduled = false

  constructor(tui: TUI, theme: Theme, state: PanelState) {
    this.tui = tui
    this.theme = theme
    this.state = state
    this.scheduleMount()
  }

  notify(): void {
    if (this.disposed) return
    try {
      this.tui.requestRender()
    } catch {
      // A disposed renderer can reject late refreshes.
    }
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    if (this.disposed) return []
    const active = activePanel(this.state)
    if (!active) return []
    if (!this.wrapper) {
      this.scheduleMount()
      return renderCompactPanel(active.owner, active.lines, width, this.theme)
    }
    if (!this.ownsLayout()) return renderCompactPanel(active.owner, active.lines, width, this.theme)
    const columns = Math.max(1, Math.floor(this.tui.terminal.columns))
    const rows = Math.max(1, Math.floor(this.tui.terminal.rows))
    if (!canUseRightPane(columns, rows)) {
      return renderCompactPanel(active.owner, active.lines, width, this.theme)
    }
    return []
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.state.controller === this) this.state.controller = undefined
    const wrapper = this.wrapper
    const originalRoot = this.originalRoot
    this.wrapper = undefined
    this.originalRoot = undefined
    this.rendererChildren = undefined
    if (!wrapper || !originalRoot) return
    const viewport = this.tui as unknown as {
      layoutRoot?: unknown
      setLayoutRoot?: (component: Component | undefined) => void
    }
    if (
      this.tui.mode === 'fullscreen' &&
      viewport.layoutRoot === wrapper &&
      typeof viewport.setLayoutRoot === 'function'
    ) {
      try {
        viewport.setLayoutRoot(originalRoot)
      } catch {
        // The renderer may already be shutting down or switching modes.
      }
    }
  }

  private ownsLayout(): boolean {
    if (!this.wrapper) return false
    const viewport = this.tui as unknown as { layoutRoot?: unknown }
    return (
      this.tui.mode === 'fullscreen' &&
      this.tui.children === this.rendererChildren &&
      viewport.layoutRoot === this.wrapper
    )
  }

  private scheduleMount(): void {
    if (this.disposed || this.mountScheduled || this.wrapper || this.tui.mode !== 'fullscreen') return
    this.mountScheduled = true
    queueMicrotask(() => {
      this.mountScheduled = false
      if (this.disposed || this.wrapper) return
      this.tryMount()
      if (this.wrapper) {
        try {
          this.tui.requestRender()
        } catch {
          // The renderer went away while the microtask was queued.
        }
      }
    })
  }

  private tryMount(): void {
    if (this.disposed || this.wrapper) return
    const originalRoot = getMountableRoot(this.tui)
    if (!originalRoot) return
    const rendererChildren = this.tui.children
    const divider = new PanelDivider(this.tui, this.theme)
    const pane = new PanelPane(this.tui, this.theme, this.state)
    const mainEntry: StackEntry = { component: originalRoot, basis: 0, grow: 1, shrink: 1, minSize: 24 }
    const dividerEntry: StackEntry = { component: divider, basis: 1, shrink: 0 }
    const sideEntry: StackEntry = {
      component: pane,
      basis: computePaneWidth(this.tui.terminal.columns),
      shrink: 0,
    }
    const visible: NonNullable<StackEntry['visible']> = ({ width, height }) => {
      if (!canUseRightPane(width, height)) return false
      sideEntry.basis = computePaneWidth(width)
      return true
    }
    dividerEntry.visible = visible
    sideEntry.visible = visible
    const wrapper = new HStack([mainEntry, dividerEntry, sideEntry])
    ;(wrapper as Component & { [PANEL_WRAPPER]?: boolean })[PANEL_WRAPPER] = true
    const viewport = this.tui as unknown as {
      layoutRoot?: unknown
      setLayoutRoot: (component: Component) => void
    }
    try {
      viewport.setLayoutRoot(wrapper)
      if (viewport.layoutRoot !== wrapper) return
    } catch {
      return
    }
    this.wrapper = wrapper
    this.originalRoot = originalRoot
    this.rendererChildren = rendererChildren
  }
}

function releasePanel(ctx: ExtensionContext, state: PanelState): void {
  disposeController(state)
  try {
    ctx.ui.setWidget(PANEL_WIDGET_KEY, undefined)
  } catch {
    // No UI is available anymore.
  }
}

function disposeController(state: PanelState): void {
  const controller = state.controller
  state.controller = undefined
  controller?.dispose()
}

/**
 * Publish a shared right-hand status pane in fullscreen TUI, falling back to a compact widget on narrow screens.
 * Passing an empty array releases this owner's content. When both owners publish content, plan wins.
 */
export function updatePanel(ctx: ExtensionContext, owner: 'plan' | 'todo', lines: string[]): void {
  if (!ctx || !ctx.hasUI || !ctx.ui) return
  const uiKey = ctx.ui as object
  const panelStates = getPanelStates()
  let state = panelStates.get(uiKey)
  if (!state) {
    state = { owners: { plan: [], todo: [] }, mode: ctx.mode }
    panelStates.set(uiKey, state)
  }
  if (state.mode !== ctx.mode) {
    disposeController(state)
    state.mode = ctx.mode
  }

  state.owners[owner] = normalizePanelLines(lines)
  const active = activePanel(state)
  if (!active) {
    releasePanel(ctx, state)
    panelStates.delete(uiKey)
    return
  }

  if (ctx.mode === 'tui') {
    if (state.controller && !state.controller.disposed) {
      state.controller.notify()
      return
    }
    disposeController(state)
    try {
      ctx.ui.setWidget(
        PANEL_WIDGET_KEY,
        (tui, theme) => {
          const controller = new PanelController(tui, theme, state)
          state.controller = controller
          return controller
        },
        { placement: 'aboveEditor' },
      )
    } catch {
      disposeController(state)
    }
    return
  }

  disposeController(state)
  try {
    const compact = compactPlainPanelLines(active.owner, active.lines).map((line) =>
      fitPlain(line, COMPACT_MAX_COLUMNS),
    )
    ctx.ui.setWidget(PANEL_WIDGET_KEY, compact, { placement: 'aboveEditor' })
  } catch {
    // Widget support may be unavailable in this host mode.
  }
}
