import {
  type AnswerDetail,
  type AnswerValue,
  type QuestionData,
  type QuestionnaireDetails,
  sanitizeMultiline,
} from './types.ts'

export interface QuestionDraft {
  /** 单选题当前选中的选项下标；自定义回答生效时为 null。 */
  choice: number | null
  /** 多选题勾选的选项下标（升序）。 */
  selected: number[]
  /** 自定义回答草稿或已提交文本。 */
  custom: string
}

export type EditMode = 'nav' | 'custom' | 'notes'

export interface QuestionnaireState {
  questions: QuestionData[]
  /** 0..questions.length-1 为题目页，questions.length 为审阅/提交页。 */
  tab: number
  cursors: number[]
  drafts: QuestionDraft[]
  notes: string[]
  globalNote: string
  mode: EditMode
  /** 正在编辑的页：题目下标，或 questions.length 表示全局备注。 */
  editTab: number
  hint?: string
}

export type RowAction = 'none' | 'open-custom' | 'submit' | 'cancel' | 'blocked'

export function createQuestionnaireState(questions: QuestionData[]): QuestionnaireState {
  const n = questions.length
  return {
    questions,
    tab: 0,
    cursors: Array.from({ length: n + 1 }, () => 0),
    drafts: questions.map(() => ({ choice: null, selected: [], custom: '' })),
    notes: Array.from({ length: n }, () => ''),
    globalNote: '',
    mode: 'nav',
    editTab: 0,
  }
}

export function currentQuestion(state: QuestionnaireState): QuestionData | undefined {
  return state.tab < state.questions.length ? state.questions[state.tab] : undefined
}

export function rowCount(state: QuestionnaireState, tab = state.tab): number {
  const q = state.questions[tab]
  if (!q) return 2 // 审阅页：提交回答 / 取消问卷
  return q.options.length + 1 + (q.multiSelect ? 1 : 0)
}

export function getAnswer(q: QuestionData, draft: QuestionDraft): AnswerValue | undefined {
  if (q.multiSelect) {
    const out: string[] = []
    for (const idx of draft.selected) {
      const label = q.options[idx]?.label
      if (label && !out.includes(label)) out.push(label)
    }
    const custom = draft.custom.trim()
    if (custom) out.push(custom)
    return out.length > 0 ? out : undefined
  }
  if (draft.choice !== null) {
    const label = q.options[draft.choice]?.label
    if (label !== undefined) return label
  }
  const custom = draft.custom.trim()
  return custom ? custom : undefined
}

export function isAnswered(state: QuestionnaireState, questionIndex: number): boolean {
  const q = state.questions[questionIndex]
  if (!q) return false
  return getAnswer(q, state.drafts[questionIndex]) !== undefined
}

export function unansweredIndexes(state: QuestionnaireState): number[] {
  const out: number[] = []
  for (let i = 0; i < state.questions.length; i++) {
    if (!isAnswered(state, i)) out.push(i)
  }
  return out
}

export function hasAnyInput(state: QuestionnaireState): boolean {
  return state.globalNote.trim().length > 0 || state.notes.some((note) => note.trim()) || state.questions.some((_, i) => isAnswered(state, i))
}

export function moveCursor(state: QuestionnaireState, delta: number): void {
  const max = rowCount(state) - 1
  const next = Math.max(0, Math.min(max, state.cursors[state.tab] + delta))
  if (next !== state.cursors[state.tab]) {
    state.cursors[state.tab] = next
    state.hint = undefined
  }
}

export function switchTab(state: QuestionnaireState, delta: number): void {
  const total = state.questions.length + 1
  state.tab = (state.tab + delta + total) % total
  state.mode = 'nav'
  state.hint = undefined
}

export function advanceTab(state: QuestionnaireState): void {
  if (state.tab < state.questions.length) state.tab += 1
  state.mode = 'nav'
  state.hint = undefined
}

export function toggleMultiOption(state: QuestionnaireState, optionIndex: number): void {
  const q = currentQuestion(state)
  if (!q?.multiSelect || optionIndex < 0 || optionIndex >= q.options.length) return
  const draft = state.drafts[state.tab]
  const pos = draft.selected.indexOf(optionIndex)
  if (pos >= 0) draft.selected.splice(pos, 1)
  else {
    draft.selected.push(optionIndex)
    draft.selected.sort((a, b) => a - b)
  }
  state.hint = undefined
}

export function beginCustom(state: QuestionnaireState): void {
  if (state.mode !== 'nav' || state.tab >= state.questions.length) return
  state.mode = 'custom'
  state.editTab = state.tab
  state.hint = undefined
}

export function beginNotes(state: QuestionnaireState): void {
  if (state.mode !== 'nav') return
  state.mode = 'notes'
  state.editTab = state.tab
  state.hint = undefined
}

export function cancelEdit(state: QuestionnaireState): void {
  state.mode = 'nav'
  state.hint = undefined
}

export function getEditorSeed(state: QuestionnaireState): string {
  if (state.mode === 'custom') return state.drafts[state.editTab]?.custom ?? ''
  if (state.mode === 'notes') {
    return state.editTab === state.questions.length ? state.globalNote : (state.notes[state.editTab] ?? '')
  }
  return ''
}

/** 返回 true 表示自定义回答非空且已提交，可立即刷新审阅内容。 */
export function commitCustom(state: QuestionnaireState, raw: string): boolean {
  if (state.mode !== 'custom') return false
  const qi = state.editTab
  const q = state.questions[qi]
  state.mode = 'nav'
  state.hint = undefined
  if (!q) return false
  const draft = state.drafts[qi]
  const value = sanitizeMultiline(raw)
  if (!value) {
    draft.custom = ''
    state.hint = '自定义回答为空，未记录'
    return false
  }
  draft.custom = value
  if (q.multiSelect) {
    advanceTab(state)
    return true
  }
  draft.choice = null
  advanceTab(state)
  return true
}

export function commitNotes(state: QuestionnaireState, raw: string): void {
  if (state.mode !== 'notes') return
  const value = sanitizeMultiline(raw)
  const idx = state.editTab
  if (idx === state.questions.length) state.globalNote = value
  else if (idx >= 0 && idx < state.questions.length) state.notes[idx] = value
  state.mode = 'nav'
  state.hint = value ? '备注已保存' : '备注已清除'
}

/** 当前页按下 Enter 的语义；调用方根据返回值打开编辑器或结束对话框。 */
export function activateRow(state: QuestionnaireState): RowAction {
  if (state.mode !== 'nav') return 'none'
  const n = state.questions.length
  const cursor = state.cursors[state.tab] ?? 0
  if (state.tab === n) {
    if (cursor === 0) {
      if (!hasAnyInput(state)) {
        state.hint = '尚未回答任何问题：请先作答，或填写全局备注（按 n）'
        return 'blocked'
      }
      return 'submit'
    }
    return 'cancel'
  }
  const q = state.questions[state.tab]
  if (!q) return 'none'
  if (cursor < q.options.length) {
    if (q.multiSelect) {
      toggleMultiOption(state, cursor)
      return 'none'
    }
    state.drafts[state.tab].choice = cursor
    advanceTab(state)
    return 'none'
  }
  if (cursor === q.options.length) return 'open-custom'
  if (q.multiSelect && cursor === q.options.length + 1) {
    advanceTab(state)
    return 'none'
  }
  return 'none'
}

function collectAnswered(state: QuestionnaireState): {
  answers: AnswerDetail[]
  unanswered: number[]
  globalNote?: string
} {
  const answers: AnswerDetail[] = []
  const unanswered: number[] = []
  for (let i = 0; i < state.questions.length; i++) {
    const q = state.questions[i]
    const answer = getAnswer(q, state.drafts[i])
    if (answer === undefined) {
      unanswered.push(i)
      continue
    }
    const notes = (state.notes[i] ?? '').trim()
    answers.push({
      questionIndex: i,
      question: q.question,
      answer,
      ...(notes ? { notes } : {}),
    })
  }
  const globalNote = state.globalNote.trim()
  return { answers, unanswered, ...(globalNote ? { globalNote } : {}) }
}

export function buildSubmitDetails(state: QuestionnaireState): QuestionnaireDetails {
  const collected = collectAnswered(state)
  const notes = collected.unanswered.filter((i) => state.notes[i]?.trim())
  return {
    status: 'answered',
    answers: collected.answers,
    unanswered: collected.unanswered,
    ...(notes.length ? { unansweredNotes: Object.fromEntries(notes.map((i) => [i, state.notes[i]])) } : {}),
    ...(collected.globalNote ? { globalNote: collected.globalNote } : {}),
    cancelled: false,
  }
}

export function buildCancelDetails(state: QuestionnaireState): QuestionnaireDetails {
  const globalNote = state.globalNote.trim()
  return {
    status: 'cancelled',
    answers: [],
    unanswered: state.questions.map((_, i) => i),
    ...(globalNote ? { globalNote } : {}),
    cancelled: true,
  }
}

export function allUnanswered(questions: readonly QuestionData[]): number[] {
  return questions.map((_, i) => i)
}

export function buildAbortedDetails(questions: readonly QuestionData[]): QuestionnaireDetails {
  return { status: 'cancelled', answers: [], unanswered: allUnanswered(questions), cancelled: true }
}

export function buildUnavailableDetails(questions: readonly QuestionData[]): QuestionnaireDetails {
  return { status: 'unavailable', answers: [], unanswered: allUnanswered(questions), cancelled: true }
}
