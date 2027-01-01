import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult, matchesKey,
} from '@earendil-works/pi-tui'
import type { ReviewAction, ReviewData } from './ui-types.ts'
import { type ReviewActionInfo, composeSides, fitWidth, getReviewActions, wrapDisplayText } from './ui-text.ts'

export class ReviewComponent implements Component {
  private readonly tui: TUI
  private readonly theme: Theme
  private readonly plan: ReviewData
  private readonly readOnly: boolean
  private readonly done: (action: ReviewAction) => void
  private readonly actions: ReviewActionInfo[]
  private mode: 'document' | 'actions' | 'confirm' = 'document'
  private selected = 0
  private top = 0
  private menuOffset = 0
  private viewport = 1
  private lineWidth = 0
  private lines: string[] = []
  private closed = false
  private tooSmall = false

  constructor(tui: TUI, theme: Theme, plan: ReviewData, readOnly: boolean, done: (action: ReviewAction) => void) {
    this.tui = tui
    this.theme = theme
    this.plan = plan
    this.readOnly = readOnly
    this.done = done
    this.actions = getReviewActions(readOnly)
  }

  invalidate() {
    this.lineWidth = 0
  }

  dispose() {
    this.closed = true
  }

  private finish(action: ReviewAction) {
    this.closed = true
    this.done(action)
  }

  private move(delta: number) {
    if (this.mode === 'actions') {
      this.selected = Math.max(0, Math.min(this.selected + delta, this.actions.length - 1))
    } else if (this.mode === 'document') {
      this.top = Math.max(0, Math.min(this.top + delta, this.lines.length - this.viewport))
    }
    this.tui.requestRender()
  }

  handleInput(data: string) {
    if (this.closed) return
    if (matchesKey(data, 'ctrl+c')) return this.finish('back')
    if (this.tooSmall) {
      if (matchesKey(data, 'escape')) this.finish('back')
      return
    }
    if (this.mode === 'confirm') {
      if (data === 'y' || data === 'Y') return this.finish(this.actions[this.selected].action)
      this.mode = 'actions'
      this.selected = 0
    } else if (matchesKey(data, 'escape') || (this.mode === 'actions' && matchesKey(data, 'tab'))) {
      if (this.mode === 'document') return this.finish('back')
      this.mode = 'document'
    } else if (matchesKey(data, 'enter') || matchesKey(data, 'tab')) {
      if (this.mode === 'document') {
        this.mode = 'actions'
        this.selected = 0
      } else {
        const action = this.actions[this.selected]
        if (!action.dangerous) return this.finish(action.action)
        this.mode = 'confirm'
      }
    } else if (matchesKey(data, 'up')) return this.move(-1)
    else if (matchesKey(data, 'down')) return this.move(1)
    else if (matchesKey(data, 'home')) return this.move(-Infinity)
    else if (matchesKey(data, 'end')) return this.move(Infinity)
    else if (matchesKey(data, 'pageUp')) return this.move(-this.viewport)
    else if (matchesKey(data, 'pageDown') || data === ' ') return this.move(this.viewport)
    else return
    this.tui.requestRender()
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed || this.tooSmall || this.mode === 'confirm') return
    if (event.type === 'wheel' && event.wheelDelta) {
      this.move(Math.sign(event.wheelDelta) * (this.mode === 'actions' ? 1 : 3))
      return { handled: true, render: true }
    }
    if (this.mode === 'actions' && event.button === 'left' && (event.type === 'press' || event.type === 'click')) {
      const row = Math.floor(event.y) - 1
      if (row >= 0 && row < this.viewport && this.actions[row + this.menuOffset]) {
        this.selected = row + this.menuOffset
        return { handled: true, focus: true, render: true }
      }
    }
  }

  render(width: number): string[] {
    const rows = this.tui.terminal?.rows ?? 24
    const height = Math.max(1, Math.min(38, Math.floor(rows * 0.94), rows - 2))
    const w = Math.max(1, Math.min(112, width))
    const pad = ' '.repeat(Math.max(0, Math.floor((width - w) / 2)))
    const right = ' '.repeat(Math.max(0, width - w - pad.length))
    const line = (text: string) => pad + fitWidth(text, w) + right
    this.tooSmall = height < 3 || w < 8
    if (this.tooSmall) return [line('请扩大窗口，Esc 返回')]
    this.viewport = height - 2
    if (this.lineWidth !== w) {
      this.lines = wrapDisplayText(this.plan.body, w)
      this.lineWidth = w
    }
    this.top = Math.max(0, Math.min(this.top, this.lines.length - this.viewport))
    const state = this.readOnly ? '只读' : this.plan.approved ? '已批准' : '待审阅'
    const heading = `计划审阅 · ${this.plan.title}`
    const header = composeSides(heading, `第 ${this.plan.revision} 版 · ${state}`, w)
    const result = [line(this.theme.bold(this.theme.fg('accent', header)))]
    let footer: string
    if (this.mode === 'document') {
      const end = Math.min(this.lines.length, this.top + this.viewport)
      for (const text of this.lines.slice(this.top, end)) result.push(line(text))
      footer = composeSides('Tab/Enter 操作 · ↑↓ 滚动 · PgUp/PgDn 翻页 · Esc 返回', `${this.top + 1}–${end}/${this.lines.length}`, w)
    } else if (this.mode === 'actions') {
      this.menuOffset = Math.max(0, this.selected - this.viewport + 1)
      const items = this.actions.slice(this.menuOffset, this.menuOffset + this.viewport)
      for (const [i, item] of items.entries()) {
        const active = this.menuOffset + i === this.selected
        const label = (active ? '› ' : '  ') + item.label
        result.push(line(active ? this.theme.fg('accent', this.theme.bold(label)) : label))
      }
      footer = '↑↓ 选择 · Enter 确定 · Esc 回到正文'
    } else {
      const item = this.actions[this.selected]
      const prompt = wrapDisplayText(`确认${item.label}？\n${item.description}`, w)
      for (const text of prompt.slice(0, this.viewport)) result.push(line(this.theme.fg('warning', text)))
      footer = 'Y 确认执行 · 其他键取消'
    }
    while (result.length < height - 1) result.push(line(''))
    result.push(line(this.theme.fg('muted', footer)))
    return result
  }
}
