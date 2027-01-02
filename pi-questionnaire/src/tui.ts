import type { ExtensionUIContext, Theme } from '@earendil-works/pi-coding-agent'
import {
  Editor,
  Key,
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type MarkdownTheme,
  type TUI,
} from '@earendil-works/pi-tui'
import {
  type ExecutionOutcome,
  type QuestionData,
  type QuestionnaireDetails,
  CUSTOM_OPTION_LABEL,
  displayAnswer,
  displayChoices,
  questionArgs,
  questionRef,
  sanitizeInline,
  sanitizeMultiline,
} from './types.ts'
import {
  activateRow,
  beginCustom,
  beginNotes,
  buildAbortedDetails,
  buildCancelDetails,
  buildSubmitDetails,
  buildUnavailableDetails,
  cancelEdit,
  commitCustom,
  commitNotes,
  createQuestionnaireState,
  currentQuestion,
  getAnswer,
  getEditorSeed,
  hasAnyInput,
  isAnswered,
  moveCursor,
  switchTab,
  toggleMultiOption,
  unansweredIndexes,
} from './state.ts'

const PREVIEW_MAX_LINES = 10
const PREVIEW_PAGE = 6
const SIDE_BY_SIDE_MIN_WIDTH = 88

export type TuiOutcome = { kind: 'details'; outcome: ExecutionOutcome } | { kind: 'aborted' }

function wrapStyled(text: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width))
  const out: string[] = []
  for (const segment of text.split('\n')) {
    const wrapped = wrapTextWithAnsi(segment, w)
    const list = wrapped.length > 0 ? wrapped : ['']
    for (const line of list) {
      out.push(visibleWidth(line) > w ? truncateToWidth(line, w, '') : line)
    }
  }
  return out.length > 0 ? out : ['']
}

function wrapWithPrefix(prefix: string, text: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width))
  const prefixWidth = visibleWidth(prefix)
  if (prefixWidth >= w) return wrapStyled(prefix + text, w)
  const inner = Math.max(1, w - prefixWidth)
  const out: string[] = []
  const continuation = ' '.repeat(prefixWidth)
  let first = true
  for (const segment of text.split('\n')) {
    const wrapped = wrapTextWithAnsi(segment, inner)
    for (const line of wrapped.length > 0 ? wrapped : ['']) {
      const piece = visibleWidth(line) > inner ? truncateToWidth(line, inner, '') : line
      out.push(`${first ? prefix : continuation}${piece}`)
      first = false
    }
  }
  return out.length > 0 ? out : ['']
}

function padToWidth(line: string, width: number): string {
  const w = Math.max(0, Math.floor(width))
  const current = visibleWidth(line)
  if (current === w) return line
  if (current > w) return truncateToWidth(line, w, '')
  return line + ' '.repeat(w - current)
}

function shortText(value: string, max = 40): string {
  const inline = sanitizeInline(value)
  const chars = Array.from(inline)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : inline
}

function abortedOutcome(questions: readonly QuestionData[]): ExecutionOutcome {
  return { details: buildAbortedDetails(questions), reason: 'aborted' }
}

export async function runTuiQuestionnaire(
  ui: ExtensionUIContext | undefined,
  questions: readonly QuestionData[],
  signal?: AbortSignal,
): Promise<ExecutionOutcome> {
  if (signal?.aborted) return abortedOutcome(questions)
  if (!ui || typeof ui.custom !== 'function') {
    return {
      details: buildUnavailableDetails(questions),
      reason: 'ui-error',
      message: '当前宿主不支持自定义界面',
    }
  }
  let outcome: TuiOutcome | undefined
  try {
    outcome = await ui.custom<TuiOutcome>(
      (tui, theme, _kb, done) => createQuestionnaireComponent(tui, theme, questions, done, signal),
      { blocked: { kind: 'question', message: '等待你的回答' } },
    )
  } catch (error) {
    if (signal?.aborted) return abortedOutcome(questions)
    const message = error instanceof Error ? error.message : String(error)
    return { details: buildUnavailableDetails(questions), reason: 'ui-error', message }
  }
  if (signal?.aborted) return abortedOutcome(questions)
  if (!outcome) {
    return { details: buildUnavailableDetails(questions), reason: 'ui-error', message: '问卷界面未返回结果' }
  }
  if (outcome.kind === 'aborted') return abortedOutcome(questions)
  return outcome.outcome
}

function createQuestionnaireComponent(
  tui: TUI,
  theme: Theme,
  questions: readonly QuestionData[],
  done: (outcome: TuiOutcome) => void,
  signal?: AbortSignal,
): Component & { dispose?(): void } {
  const state = createQuestionnaireState([...questions])
  let cached: { width: number; rows: number; lines: string[] } | undefined
  let settled = false
  let previewScroll = 0
  let previewMaxScroll = 0
  let reviewScroll = 0
  let reviewMaxScroll = 0
  let reviewPage = 1

  const editorTheme: EditorTheme = {
    borderColor: (s) => theme.fg('accent', s),
    selectList: {
      selectedPrefix: (t) => theme.fg('accent', t),
      selectedText: (t) => theme.fg('accent', t),
      description: (t) => theme.fg('muted', t),
      scrollInfo: (t) => theme.fg('dim', t),
      noMatch: (t) => theme.fg('warning', t),
    },
  }
  const editor = new Editor(tui, editorTheme)
  const markdownTheme: MarkdownTheme = {
    heading: (t) => theme.fg('mdHeading', t),
    link: (t) => theme.fg('mdLink', t),
    linkUrl: (t) => theme.fg('mdLinkUrl', t),
    code: (t) => theme.fg('mdCode', t),
    codeBlock: (t) => theme.fg('mdCodeBlock', t),
    codeBlockBorder: (t) => theme.fg('mdCodeBlockBorder', t),
    quote: (t) => theme.fg('mdQuote', t),
    quoteBorder: (t) => theme.fg('mdQuoteBorder', t),
    hr: (t) => theme.fg('mdHr', t),
    listBullet: (t) => theme.fg('mdListBullet', t),
    bold: (t) => theme.bold(t),
    italic: (t) => theme.italic(t),
    strikethrough: (t) => theme.strikethrough(t),
    underline: (t) => theme.underline(t),
  }

  function refresh(): void {
    cached = undefined
    tui.requestRender()
  }

  function finish(outcome: TuiOutcome): void {
    if (settled) return
    settled = true
    signal?.removeEventListener('abort', onAbort)
    done(outcome)
  }

  function onAbort(): void {
    finish({ kind: 'aborted' })
  }

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) queueMicrotask(onAbort)
  }

  function submit(): void {
    finish({
      kind: 'details',
      outcome: { details: buildSubmitDetails(state), reason: 'submitted' },
    })
  }

  function cancel(): void {
    finish({
      kind: 'details',
      outcome: { details: buildCancelDetails(state), reason: 'cancelled' },
    })
  }

  function openEditor(mode: 'custom' | 'notes'): void {
    previewScroll = 0
    if (mode === 'custom') beginCustom(state)
    else beginNotes(state)
    editor.setText(getEditorSeed(state))
    editor.focused = true
    refresh()
  }

  editor.onSubmit = (value: string) => {
    if (state.mode === 'custom') commitCustom(state, value)
    else if (state.mode === 'notes') commitNotes(state, value)
    else return
    editor.focused = false
    previewScroll = 0
    refresh()
  }

  function handleEditorInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      cancelEdit(state)
      editor.setText('')
      editor.focused = false
      previewScroll = 0
      refresh()
      return
    }
    editor.handleInput(data)
    refresh()
  }

  function navigate(delta: number): void {
    const beforeTab = state.tab
    const beforeCursor = state.cursors[state.tab]
    moveCursor(state, delta)
    if (state.tab !== beforeTab || state.cursors[state.tab] !== beforeCursor) previewScroll = 0
    refresh()
  }

  function switchAndRefresh(delta: number): void {
    previewScroll = 0
    reviewScroll = 0
    switchTab(state, delta)
    refresh()
  }

  function handleNavInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      cancel()
      return
    }
    if (matchesKey(data, Key.up)) {
      navigate(-1)
      return
    }
    if (matchesKey(data, Key.down)) {
      navigate(1)
      return
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      switchAndRefresh(1)
      return
    }
    if (matchesKey(data, Key.shift('tab')) || matchesKey(data, Key.left)) {
      switchAndRefresh(-1)
      return
    }
    if (data === 'n' || matchesKey(data, 'n')) {
      openEditor('notes')
      return
    }
    const q = currentQuestion(state)
    if (q && matchesKey(data, Key.backspace)) {
      state.drafts[state.tab] = { choice: null, selected: [], custom: '' }
      state.hint = '已清空本题回答'
      refresh()
      return
    }
    if (!q && (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown))) {
      const change = matchesKey(data, Key.pageUp) ? -reviewPage : reviewPage
      reviewScroll = Math.max(0, Math.min(reviewMaxScroll, reviewScroll + change))
      refresh()
      return
    }
    const number = /^[1-9]$/.test(data) ? Number(data) : 0
    if (number && !q && number <= state.questions.length) {
      switchAndRefresh(number - 1 - state.tab)
      return
    }
    const shortcut = !!q && number > 0 && number <= q.options.length
    if (shortcut) state.cursors[state.tab] = number - 1
    if (matchesKey(data, Key.pageUp)) {
      previewScroll = Math.max(0, previewScroll - PREVIEW_PAGE)
      refresh()
      return
    }
    if (matchesKey(data, Key.pageDown)) {
      previewScroll = Math.min(previewMaxScroll, previewScroll + PREVIEW_PAGE)
      refresh()
      return
    }
    const cursor = state.cursors[state.tab] ?? 0
    if (q?.multiSelect && cursor < q.options.length && (matchesKey(data, Key.space) || data === ' ')) {
      toggleMultiOption(state, cursor)
      refresh()
      return
    }
    if (shortcut || matchesKey(data, Key.enter)) {
      const action = activateRow(state)
      if (action === 'open-custom') {
        openEditor('custom')
        return
      }
      if (action === 'submit') {
        submit()
        return
      }
      if (action === 'cancel') {
        cancel()
        return
      }
      previewScroll = 0
      refresh()
    }
  }

  function handleInput(data: string): void {
    if (settled) return
    if (state.mode !== 'nav') {
      handleEditorInput(data)
      return
    }
    handleNavInput(data)
  }

  function renderTabs(width: number, lines: string[]): void {
    const tokens: string[] = []
    for (let i = 0; i < state.questions.length; i++) {
      const active = state.tab === i
      const answered = isAnswered(state, i)
      const text = ` ${i + 1} ${sanitizeInline(state.questions[i].header)} ${answered ? '✓' : '○'} `
      tokens.push(
        active
          ? theme.bg('selectedBg', theme.fg('text', theme.bold(text)))
          : theme.fg(answered ? 'success' : 'muted', text),
      )
    }
    const reviewActive = state.tab === state.questions.length
    const reviewText = ' 审阅 '
    tokens.push(reviewActive ? theme.bg('selectedBg', theme.bold(reviewText)) : theme.fg('muted', reviewText))
    const full = tokens.join(' ')
    if (visibleWidth(full) <= width) lines.push(full)
    else {
      const compact = state.questions.map((_, i) => {
        const label = String(i + 1) + (isAnswered(state, i) ? '✓' : '○')
        return state.tab === i ? theme.bg('selectedBg', theme.bold(label)) : theme.fg('muted', label)
      }).join(' ')
      lines.push(truncateToWidth(compact + tokens.at(-1), width, '…'))
    }
  }

  function buildOptionLines(paneWidth: number, q: QuestionData): string[] {
    const out: string[] = []
    const cursor = state.cursors[state.tab] ?? 0
    const draft = state.drafts[state.tab]
    for (let i = 0; i < q.options.length; i++) {
      const option = q.options[i]
      const focused = cursor === i
      const checked = q.multiSelect && draft.selected.includes(i)
      const prefix = focused ? theme.fg('accent', '› ') : '  '
      const checkbox = q.multiSelect
        ? checked
          ? theme.fg('success', '[x] ')
          : theme.fg('muted', '[ ] ')
        : draft.choice === i ? theme.fg('success', '✓ ') : ''
      const base = `${i + 1}. ${sanitizeInline(option.label)}`
      const styledLabel = theme.fg(focused ? 'accent' : 'text', focused ? theme.bold(base) : base)
      const previewMark = option.preview ? theme.fg('dim', ' [预览]') : ''
      out.push(...wrapWithPrefix(prefix, checkbox + styledLabel + previewMark, paneWidth))
      if (option.description) {
        out.push(
          ...wrapWithPrefix('    ', theme.fg('muted', sanitizeMultiline(option.description)), paneWidth),
        )
      }
    }

    const customFocused = cursor === q.options.length
    const customPrefix = customFocused ? theme.fg('accent', '› ') : '  '
    const customText = draft.custom.trim()
    if (q.multiSelect) {
      const box = customText ? theme.fg('success', '[x] ') : theme.fg('muted', '[ ] ')
      const label = customText ? `自定义回答：${shortText(customText)}` : CUSTOM_OPTION_LABEL
      out.push(
        ...wrapWithPrefix(
          customPrefix,
          box + theme.fg(customFocused ? 'accent' : 'text', label),
          paneWidth,
        ),
      )
    } else {
      const customActive = customText.length > 0 && draft.choice === null
      const label = customText
        ? `${customActive ? '✓ 自定义回答' : '未选草稿'}：${shortText(customText)}`
        : CUSTOM_OPTION_LABEL
      out.push(
        ...wrapWithPrefix(
          customPrefix,
          theme.fg(customFocused ? 'accent' : customActive ? 'success' : 'text', label),
          paneWidth,
        ),
      )
    }

    if (q.multiSelect) {
      const nextIndex = q.options.length + 1
      const nextFocused = cursor === nextIndex
      const isLast = state.tab === state.questions.length - 1
      const nextLabel = isLast ? '完成本题并进入审阅 →' : '完成本题 →'
      out.push(
        ...wrapWithPrefix(
          nextFocused ? theme.fg('accent', '› ') : '  ',
          theme.fg(nextFocused ? 'accent' : 'success', nextLabel),
          paneWidth,
        ),
      )
    }
    return out
  }

  function renderPreviewLines(text: string, paneWidth: number): string[] {
    const width = Math.max(1, Math.floor(paneWidth))
    let safe = sanitizeMultiline(text)
    if (safe.length > 12000) safe = `${safe.slice(0, 12000)}\n\n…（预览过长，已截断）`
    const markdown = new Markdown(safe, 0, 0, markdownTheme)
    return markdown
      .render(width)
      .map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, '') : line))
  }

  function clippedPreview(all: string[]): { visible: string[]; total: number; maxScroll: number } {
    const total = all.length
    const maxScroll = Math.max(0, total - PREVIEW_MAX_LINES)
    previewMaxScroll = maxScroll
    previewScroll = Math.max(0, Math.min(previewScroll, maxScroll))
    return {
      visible: all.slice(previewScroll, previewScroll + PREVIEW_MAX_LINES),
      total,
      maxScroll,
    }
  }

  function renderQuestionTab(
    width: number,
    lines: string[],
    pushBlank: () => void,
    pushPrefixed: (prefix: string, text: string) => void,
  ): void {
    const q = currentQuestion(state)
    if (!q) return
    const modeLabel = q.multiSelect ? '多选' : '单选'
    pushPrefixed(
      ' ',
      theme.fg('accent', theme.bold(`第 ${state.tab + 1}/${state.questions.length} 题`)) +
        theme.fg('dim', ` · ${modeLabel}` + headerSuffix(q, state.tab)),
    )
    pushPrefixed(' ', theme.fg('text', sanitizeMultiline(q.question)))
    pushBlank()

    const cursor = state.cursors[state.tab] ?? 0
    const focused = state.mode === 'nav' && cursor < q.options.length ? q.options[cursor] : undefined
    const focusedPreview = focused?.preview ? { preview: focused.preview, label: focused.label } : undefined

    if (focusedPreview && width >= SIDE_BY_SIDE_MIN_WIDTH) {
      const leftWidth = Math.floor((width - 3) / 2)
      const rightWidth = width - 3 - leftWidth
      const leftLines = buildOptionLines(leftWidth, q)
      const rawPreview = renderPreviewLines(focusedPreview.preview, rightWidth)
      const { visible, total, maxScroll } = clippedPreview(rawPreview)
      const rightLines: string[] = []
      rightLines.push(
        ...wrapWithPrefix(
          '',
          theme.fg('accent', theme.bold(`预览 · ${sanitizeInline(focusedPreview.label)}`)),
          rightWidth,
        ),
      )
      rightLines.push(...visible)
      if (maxScroll > 0) {
        rightLines.push(
          ...wrapWithPrefix(
            '',
            theme.fg(
              'dim',
              `预览 ${previewScroll + 1}-${previewScroll + visible.length}/${total} 行 · PgUp/PgDn 滚动`,
            ),
            rightWidth,
          ),
        )
      }
      const rows = Math.max(leftLines.length, rightLines.length)
      for (let i = 0; i < rows; i++) {
        const left = padToWidth(leftLines[i] ?? '', leftWidth)
        const right = rightLines[i] ?? ''
        lines.push(left + theme.fg('dim', ' │ ') + right)
      }
      return
    }

    lines.push(...buildOptionLines(width, q))
    if (!focusedPreview) return
    pushBlank()
    const innerWidth = Math.max(1, width - 2)
    const rawPreview = renderPreviewLines(focusedPreview.preview, innerWidth)
    const { visible, total, maxScroll } = clippedPreview(rawPreview)
    lines.push(theme.fg('dim', '─'.repeat(width)))
    pushPrefixed(' ', theme.fg('accent', theme.bold(`预览 · ${sanitizeInline(focusedPreview.label)}`)))
    for (const line of visible) lines.push(`  ${line}`)
    if (maxScroll > 0) {
      pushPrefixed(
        ' ',
        theme.fg(
          'dim',
          `预览 ${previewScroll + 1}-${previewScroll + visible.length}/${total} 行 · PgUp/PgDn 滚动`,
        ),
      )
    }
  }

  function headerSuffix(q: QuestionData, i: number): string {
    return q.header === 'Q' + (i + 1) ? '' : ' · ' + sanitizeInline(q.header)
  }

  function formatDraftAnswer(draftIndex: number): { text: string; answered: boolean } {
    const qData = state.questions[draftIndex]
    const draft = state.drafts[draftIndex]
    const answer = getAnswer(qData, draft)
    if (answer === undefined) return { text: '（未回答）', answered: false }
    if (Array.isArray(answer)) {
      const labels = qData.options
        .filter((_, index) => draft.selected.includes(index))
        .map((option) => sanitizeInline(option.label))
      const custom = sanitizeMultiline(draft.custom)
      if (custom && !labels.includes(custom)) {
        return {
          text: `${labels.length > 0 ? `${displayChoices(labels)}；` : ''}自定义：${custom}`,
          answered: true,
        }
      }
      return { text: displayChoices(answer), answered: true }
    }
    if (draft.choice === null && draft.custom.trim()) {
      return { text: `自定义：${sanitizeMultiline(answer)}`, answered: true }
    }
    return { text: sanitizeMultiline(answer), answered: true }
  }

  function renderReview(pushBlank: () => void, pushPrefixed: (prefix: string, text: string) => void): void {
    pushPrefixed(' ', theme.fg('accent', theme.bold('审阅并提交')))
    const unanswered = unansweredIndexes(state)
    pushPrefixed(
      ' ',
      theme.fg(
        'muted',
        `已答 ${state.questions.length - unanswered.length} 题 · 未答 ${unanswered.length} 题`,
      ),
    )
    pushBlank()
    for (let i = 0; i < state.questions.length; i++) {
      const q = state.questions[i]
      const { text, answered } = formatDraftAnswer(i)
      pushPrefixed(
        ' ',
        theme.fg(
          answered ? 'accent' : 'warning',
          `第 ${i + 1} 题${headerSuffix(q, i)}${q.multiSelect ? ' · 多选' : ' · 单选'}`,
        ),
      )
      pushPrefixed('  ', theme.fg('text', sanitizeMultiline(q.question)))
      pushPrefixed('  ', theme.fg('muted', '回答：') + theme.fg(answered ? 'text' : 'warning', text))
      const note = state.notes[i]?.trim()
      if (note) pushPrefixed('  ', theme.fg('muted', `单题备注：${sanitizeMultiline(note)}`))
      pushBlank()
    }
    const globalNote = state.globalNote.trim()
    if (globalNote) {
      pushPrefixed(' ', theme.fg('muted', '全局备注：') + theme.fg('text', sanitizeMultiline(globalNote)))
    }
  }

  function renderActions(pushPrefixed: (prefix: string, text: string) => void): void {
    const cursor = state.cursors[state.tab] ?? 0
    const canSubmit = hasAnyInput(state)
    const missing = unansweredIndexes(state).length
    const submitSelected = cursor === 0
    pushPrefixed(
      submitSelected ? theme.fg('accent', '› ') : '  ',
      theme.fg(
        submitSelected ? 'accent' : canSubmit ? 'success' : 'dim',
        !canSubmit ? '提交回答（空白）' : missing ? `提交回答（未答 ${missing} 题）` : '提交回答',
      ),
    )
    const cancelSelected = cursor === 1
    pushPrefixed(
      cancelSelected ? theme.fg('accent', '› ') : '  ',
      theme.fg(cancelSelected ? 'accent' : 'muted', '取消并丢弃草稿'),
    )
  }

  function renderEditMode(
    width: number,
    lines: string[],
    pushBlank: () => void,
    pushPrefixed: (prefix: string, text: string) => void,
  ): void {
    if (state.mode === 'custom') {
      const q = currentQuestion(state)
      if (q) {
        pushPrefixed(
          ' ',
          theme.fg('accent', theme.bold(`第 ${state.tab + 1}/${state.questions.length} 题 · 自定义回答`)),
        )
        pushPrefixed(' ', theme.fg('dim', `${q.multiSelect ? '多选' : '单选'} · ${sanitizeInline(q.header)}`))
        pushBlank()
        pushPrefixed(' ', theme.fg('text', sanitizeMultiline(q.question)))
        pushBlank()
        lines.push(...buildOptionLines(width, q))
        pushBlank()
        pushPrefixed(
          ' ',
          theme.fg('muted', q.multiSelect ? '自定义回答（会与已勾选的选项一起提交）：' : '自定义回答：'),
        )
      }
    } else {
      if (state.editTab === state.questions.length) {
        pushPrefixed(' ', theme.fg('accent', theme.bold('全局备注')))
        pushPrefixed(' ', theme.fg('dim', '对整份问卷的补充说明（不会把题目标记为已回答）'))
      } else {
        const q = state.questions[state.editTab]
        pushPrefixed(
          ' ',
          theme.fg('accent', theme.bold(`第 ${state.editTab + 1}/${state.questions.length} 题 · 单题备注`)),
        )
        pushPrefixed(' ', theme.fg('dim', `${sanitizeInline(q.header)} · 备注不会改变该题是否已回答`))
        pushBlank()
        pushPrefixed(' ', theme.fg('text', sanitizeMultiline(q.question)))
      }
    }
    pushBlank()
    for (const line of editor.render(Math.max(1, width - 2))) {
      lines.push(` ${line}`)
    }
    pushBlank()
    const hint =
      state.mode === 'notes'
        ? 'Enter 保存备注 · Shift+Enter 换行 · Esc 返回（不保存）'
        : 'Enter 确认自定义回答 · Shift+Enter 换行 · Esc 返回（不保存）'
    pushPrefixed(' ', theme.fg('dim', hint))
  }

  function navHints(): string {
    const q = currentQuestion(state)
    if (!q) return '题号修改 · ↑↓ 选择 · Enter 确认 · n 全局备注 · Esc 取消'
    const select = q.multiSelect ? '数字/空格勾选 · Enter 操作' : '数字选择 · Enter 确认'
    const clear = isAnswered(state, state.tab) ? ' · 退格清空' : ''
    return '↑↓ 移动 · ' + select + clear + ' · Tab/←→ 切题 · n 备注 · Esc 取消'
  }

  function render(width: number): readonly string[] {
    const w = Math.max(1, Math.floor(width))
    const rows = tui.terminal?.rows ?? 24
    if (cached && cached.width === w && cached.rows === rows) return cached.lines
    previewMaxScroll = 0
    const lines: string[] = []
    const pushBlank = () => lines.push('')
    const pushPrefixed = (prefix: string, text: string) => {
      lines.push(...wrapWithPrefix(prefix, text, w))
    }

    lines.push(theme.fg('accent', '─'.repeat(w)))
    if (state.mode === 'nav') renderTabs(w, lines)
    let reviewStart = -1
    let reviewEnd = -1
    if (state.mode !== 'nav') {
      renderEditMode(w, lines, pushBlank, pushPrefixed)
    } else if (state.tab === state.questions.length) {
      reviewStart = lines.length
      renderReview(pushBlank, pushPrefixed)
      reviewEnd = lines.length
      renderActions(pushPrefixed)
    } else {
      renderQuestionTab(w, lines, pushBlank, pushPrefixed)
    }

    if (state.mode === 'nav') {
      if (state.hint) {
        pushBlank()
        pushPrefixed(' ', theme.fg('warning', state.hint))
      }
      pushBlank()
      pushPrefixed(' ', theme.fg('dim', navHints()))
    }
    lines.push(theme.fg('accent', '─'.repeat(w)))
    if (reviewStart >= 0) {
      // Keep actions and shortcuts visible when the answers exceed the terminal height.
      const count = reviewEnd - reviewStart
      const budget = Math.max(1, rows - (lines.length - count) - 3)
      reviewMaxScroll = Math.max(0, count - budget)
      reviewScroll = Math.min(reviewScroll, reviewMaxScroll)
      reviewPage = Math.max(1, budget - 1)
      if (reviewMaxScroll) {
        const page = lines.slice(reviewStart + reviewScroll, reviewStart + reviewScroll + budget)
        lines.splice(reviewStart, count, ...page, theme.fg('dim', 'PgUp/PgDn ' + (reviewScroll + 1) + '/' + count))
      }
    }
    const safe = lines.map((line) => (visibleWidth(line) > w ? truncateToWidth(line, w, '') : line))
    cached = { width: w, rows, lines: safe }
    return safe
  }

  return {
    render,
    invalidate: () => {
      cached = undefined
    },
    handleInput,
    dispose: () => {
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

interface RenderArgs {
  questions?: unknown
}

interface RenderResultLike {
  content?: Array<{ type?: string; text?: string }>
  details?: unknown
}

export function renderAskCall(args: RenderArgs, theme: Theme): Text {
  const { questions } = (questionArgs(args) ?? {}) as RenderArgs
  const list = Array.isArray(questions) ? questions : []
  const headers = list
    .map((item, index) => {
      const record = item as { header?: unknown } | null | undefined
      return sanitizeInline(record?.header) || `Q${index + 1}`
    })
    .join(' / ')
  let text = theme.fg('toolTitle', theme.bold('询问用户'))
  text += theme.fg('muted', ` · ${list.length} 题`)
  if (headers) text += theme.fg('dim', ` · ${headers}`)
  return new Text(text, 0, 0)
}

export function renderAskResult(
  result: RenderResultLike,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: { toolCallId?: string },
): Text {
  const details = result?.details as QuestionnaireDetails | undefined
  if (!details || typeof details !== 'object' || !Array.isArray(details.answers)) {
    return new Text(theme.fg('warning', '问卷调用失败或权限受限'), 0, 0)
  }
  if (details.uiMessage) return new Text(theme.fg('warning', sanitizeInline(details.uiMessage) + ' · 未提交回答'), 0, 0)
  if (details.status === 'cancelled') {
    return new Text(theme.fg('warning', '已取消 · 未提交回答'), 0, 0)
  }
  if (details.status === 'unavailable') {
    return new Text(theme.fg('warning', '不可用 · 未询问用户'), 0, 0)
  }
  const callId = sanitizeInline(context?.toolCallId ?? '')
  const byIndex = new Map(details.answers.map((answer) => [answer.questionIndex, answer]))
  const indexes = [
    ...new Set([...details.answers.map((answer) => answer.questionIndex), ...(details.unanswered ?? [])]),
  ].sort((a, b) => a - b)
  const lines: string[] = []
  for (const index of indexes) {
    const ref = callId && (options.expanded || callId.length <= 16) ? questionRef(callId, index) : `#${index + 1}`
    const answer = byIndex.get(index)
    if (!answer) {
      lines.push(
        theme.fg('warning', '○ ') + theme.fg('accent', ref) + ' ' + theme.fg('warning', '（未回答）'),
      )
      const note = details.unansweredNotes?.[index]
      if (note) lines.push('  ' + theme.fg('muted', '备注：' + sanitizeMultiline(note)))
      continue
    }
    const answerText = displayAnswer(answer.answer)
    lines.push(theme.fg('success', '✓ ') + theme.fg('accent', ref) + ' ' + theme.fg('text', answerText))
    if (answer.notes) lines.push('  ' + theme.fg('muted', `备注：${sanitizeMultiline(answer.notes)}`))
  }
  if (details.globalNote) lines.push(theme.fg('muted', `全局备注：${sanitizeMultiline(details.globalNote)}`))
  return new Text(lines.length > 0 ? lines.join('\n') : theme.fg('dim', '（无回答）'), 0, 0)
}
