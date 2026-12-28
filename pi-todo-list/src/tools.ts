import { Type as T } from 'typebox'
import { Value } from 'typebox/value'
import { Text } from '@earendil-works/pi-tui'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { applyChanges, operation, readTodo } from './core.ts'
import { errorZh, renderReadText, renderUpdateText, safeText } from './render.ts'
import type { Patch, ReadOptions, ReadSummary, Section, SourceReview, TaskChange, TaskSummary, UpdateInput, UpdateResult } from './types.ts'

const str = T.String()
const opt = T.Optional
const strict = { additionalProperties: false }
const section = T.String({ enum: ['constraints', 'suggestions', 'acceptance'] })
const detail = T.Object({
  constraints: opt(T.Array(str)),
  suggestions: opt(T.Array(str)),
  acceptance: opt(T.Array(str)),
}, strict)
const links = {
  parentId: opt(T.Union([str, T.Null()])),
  refs: opt(T.Array(T.String({ pattern: '^work:' }))),
  dependsOn: opt(T.Array(str)),
}
const change = T.Union([
  T.Object({
    op: T.Literal('add'),
    id: opt(str), title: str, goal: opt(str),
    ...links, detail: opt(detail),
  }, strict),
  T.Object({
    op: T.Literal('update'), id: str, title: opt(str),
    goal: opt(T.String({ description: 'Omit to keep, "" to clear.' })),
    ...links,
    status: opt(T.String({
      enum: ['pending', 'in_progress', 'blocked'],
      description: 'Assert current status only.',
    })),
  }, strict),
  T.Object({ op: T.Literal('add_detail'), id: str, section, text: str }, strict),
  T.Object({ op: T.Literal('replace_detail'), id: str, section, itemId: str, text: str }, strict),
  T.Object({ op: T.Literal('remove_detail'), id: str, section, itemId: str }, strict),
  T.Object({ op: T.Literal('move_detail'), id: str, section, itemId: str, to: section }, strict),
  T.Object({ op: T.Literal('complete'), id: str, evidence: opt(str) }, strict),
  T.Object({ op: T.Literal('block'), id: str, reason: opt(str) }, strict),
  T.Object({ op: T.String({ enum: ['start', 'pending', 'unblock', 'cancel', 'reopen', 'remove'] }), id: str }, strict),
  T.Object({ op: T.String({ enum: ['archive', 'clear'] }) }, strict),
  T.Object({ op: T.Literal('restore'), listId: str }, strict),
])
const readParams = T.Object({
  id: opt(T.String({ description: 'Local task. Required with section or ref.' })),
  section: opt(T.String({ enum: ['constraints', 'suggestions', 'acceptance', 'all'] })),
  ref: opt(T.String({ description: 'Exact refs[].ref for a linked source.' })),
  includeHistory: opt(T.Boolean()),
}, strict)
const updateParams = T.Object({
  version: opt(T.Integer({ description: 'From todo_read. Required for edits, replacing evidence, remove, archive, clear and restore.' })),
  changes: T.Array(change, { minItems: 1 }),
}, strict)

// Accept earlier calls without advertising a second, overlapping way to request details.
function prepareRead(args: any) {
  if (typeof args?.detail !== 'boolean') return args
  const { detail, ...fields } = args
  return detail && !fields.section ? { ...fields, section: 'all' } : fields
}

function prepare(args: any) {
  if (args?.version !== undefined && !Number.isSafeInteger(args.version))
    throw Error('Invalid version')
  if (!Array.isArray(args?.changes)) throw Error('Missing changes')
  const updated = { ...args, changes: args.changes.map((row: any) => {
    if (row?.op !== 'status') return row
    const { status, ...fields } = row
    return { ...fields, op: operation(row) }
  }) }
  // Pi coerces booleans and fractions to integers, and null to string values.
  // Validate the original JSON before any conversion.
  if (!Value.Check(updateParams, updated)) {
    const i = updated.changes.findIndex((r: unknown) => !Value.Check(change, r))
    if (i < 0) throw Error('Invalid batch. Supply version and a non-empty changes array')
    const row = updated.changes[i]
    const schema = change.anyOf.find(s => Value.Check(s.properties.op, row?.op))
    const issue = schema && [...Value.Errors(schema, row)][0]
    let hint = issue ? (issue.instancePath + ' ' + issue.message).trim() : 'Unknown operation'
    if (row?.reviews !== undefined || row?.verifiedVersions !== undefined)
      hint = 'Use complete with optional evidence. Source reviews are no longer needed.'
    else if (row?.detail && Object.hasOwn(row.detail, 'goal'))
      hint = 'Put goal next to title, outside detail.'
    else if (Array.isArray(row?.refs) && row.refs.some((r: unknown) => typeof r === 'string' && !r.startsWith('work:')))
      hint = 'Use dependsOn for prerequisite task IDs. Only external work: references go in refs.'
    throw Error('Change ' + (i + 1) + ': Invalid arguments: ' + hint)
  }
  return updated
}

// The public list is flat. Fold consecutive item edits into the corresponding
// logical update, preserving both operation order and the 100-change budget.
type DetailEdit = {
  op: 'add_detail' | 'replace_detail' | 'remove_detail' | 'move_detail'
  id: string
  section: Section
  itemId?: string
  to?: Section
  text?: string
}

function isDetail(row: TaskChange | DetailEdit): row is DetailEdit {
  return ['add_detail', 'replace_detail', 'remove_detail', 'move_detail'].includes(row.op)
}

function batch(input: { version?: number, changes: (TaskChange | DetailEdit)[] }) {
  const changes: UpdateInput['changes'] = []
  const groups: number[] = []
  for (const row of input.changes) {
    if (!isDetail(row)) {
      if ('detailPatch' in row) throw Error('Use detail operations for item edits')
      groups.push(changes.length)
      changes.push({ ...row })
      continue
    }
    const { op, id, itemId, ...fields } = row
    const prev = changes.at(-1)
    const update: TaskChange = prev?.op === 'update' && prev.id === id ? prev : { op: 'update', id }
    if (update !== prev) changes.push(update)
    groups.push(changes.length - 1)
    update.detailPatch ??= []
    update.detailPatch.push({ op: op.slice(0, -7), ...fields, ...(itemId !== undefined ? { id: itemId } : {}) } as Patch)
  }
  return { input: { ...input, changes }, groups }
}

const descriptions = {
  todo_read: 'Use {} for progress or id directly for a task, refs, warnings and list version. Add section "all" for details, item IDs and results.',
  todo_update: 'Apply up to 100 logical changes in order, atomically. Keep goals and direct dependsOn IDs specific to each task. Use refs for external work. Complete children first. Reopen closed tasks before editing.',
}
const info = { todo_read: '查看待办进度、关联来源和详情', todo_update: '批量更新任务、依赖和完成结果' }

function registerInfo(pi: ExtensionAPI) {
  let off: (() => void) | undefined
  let active = false
  const bind = () => {
    if (active) return
    active = true
    off = pi.events?.on?.('pi:tool-info:zh', (event: any) => {
      if (typeof event?.reply !== 'function') return
      const tools = pi.getAllTools?.()
      const entries = Object.entries(info).filter(([name]) => {
        if (!tools) return true
        const matches = tools.filter((tool) => tool.name === name)
        return matches.length === 1 && matches[0].description === descriptions[name as keyof typeof info]
      })
      if (entries.length) event.reply(Object.fromEntries(entries))
    })
  }
  bind()
  pi.on?.('session_shutdown', () => {
    if (typeof off !== 'function') return
    off()
    off = undefined
    active = false
  })
  pi.on?.('session_start', bind)
}

// Model views deliberately select fields. File paths, fingerprints and UI metadata stay in details.
function taskRow({ id, title, status, goal, parentId, dependsOn, blockReason, takeover }: TaskSummary) {
  return { id, title, status, goal, parentId, dependsOn: dependsOn.length ? dependsOn : undefined, blockReason, takeover }
}

// Only older sessions have source reviews. Preserve their findings on explicit detail reads.
function findings(reviews?: SourceReview[]) {
  return reviews?.map(({ ref, evidence, reason }) => ({ ref, evidence, reason }))
}

function modelTask(item: TaskSummary, showResults: boolean) {
  const { ref, refs, participants, warnings, detail, evidence, report } = item
  return {
    ...taskRow(item), ref,
    detail: detail && { counts: detail.counts },
    refs: refs?.map(({ ref, id, title, goal, globalGoal, counts, constraintsCount, changedSections, offline, error }) => ({
      ref, id, title, goal, globalGoal, changedSections, offline: offline || undefined, error,
      counts: counts && Object.values(counts).some(Boolean) ? counts : undefined,
      constraintsCount: constraintsCount || undefined,
    })),
    participants: participants?.map(({ id, run, role, state }) => ({ id, run, role, state })),
    warnings,
    evidence: showResults && evidence?.text ? {
      text: evidence.text,
      previous: item.status !== 'completed' || undefined,
      reviews: findings(evidence.reviews),
      supplements: evidence.supplements?.map(({ text, reviews }) => ({ text, reviews: findings(reviews) })),
    } : undefined,
    report: showResults && report ? { ok: report.ok, summary: report.summary } : undefined,
  }
}

function modelRead(result: ReadSummary, showResults: boolean) {
  const { version, title, goal, progress, item, items, ref, detailText, detailError, message, history } = result
  return JSON.stringify({
    version, message,
    title: result.source === 'manual' && title === '待办清单' ? undefined : title,
    goal: result.source === 'manual' && goal === '独立任务清单' ? undefined : goal,
    constraintsCount: result.constraintsCount || undefined,
    progress: progress && { total: progress.total, completed: progress.completed },
    items: items?.map(task => ({ ...taskRow(task), warningCount: task.warnings?.length || undefined })),
    item: item && modelTask(item, showResults),
    ref, detailText, detailError,
    history: history?.map(({ listId, source, title, total, completed, archivedAt }) => ({
      listId, title: source === 'manual' && title === '待办清单' ? undefined : title, total, completed, archivedAt,
    })),
  })
}

function failure(content: { type: string; text?: string }[]) {
  return new Text(errorZh(content.find((c) => c.type === 'text')?.text), 0, 0)
}

export function registerTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'todo_read',
    label: '读取待办',
    exposure: 'direct',
    description: descriptions.todo_read,
    parameters: readParams,
    prepareArguments: prepareRead,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const options: ReadOptions = args.section === 'all' ? { ...args, section: undefined, detail: true } : args as ReadOptions
      const details = readTodo(pi, ctx, options)
      return { content: [{ type: 'text', text: modelRead(details, !!options.detail && !options.ref) }], details }
    },
    renderCall: (args) => new Text('读取待办 ' + safeText(args?.id), 0, 0),
    renderResult({ details, content }, _, _theme, ctx) {
      return ctx?.isError || !details ? failure(content) : new Text(renderReadText(details as ReadSummary), 0, 0)
    },
  })
  pi.registerTool({
    name: 'todo_update',
    label: '更新待办',
    exposure: 'direct',
    executionMode: 'sequential',
    description: descriptions.todo_update,
    parameters: updateParams,
    prepareArguments: prepare,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const source = args as Parameters<typeof batch>[0]
      const { input, groups } = batch(source)
      let details: UpdateResult
      try {
        details = applyChanges(pi, ctx, input)
      } catch (error) {
        // Locate rejected logical updates in the public (unfolded) request.
        if (error instanceof Error && error.message.startsWith('Change '))
          error.message = error.message.replace(/^Change (\d+) /, (s, n) => {
            const first = groups.indexOf(Number(n) - 1)
            const last = groups.lastIndexOf(Number(n) - 1)
            return first < 0 ? s : 'Change ' + (first + 1) + (last > first ? '-' + (last + 1) : '') + ' '
          })
        throw error
      }
      // Report the submitted operations in order. The UI shows logical changes.
      const applied = source.changes.map((entry, i) => {
        const { warning, ...row } = details.applied[groups[i]]
        if (isDetail(entry)) return { op: entry.op, id: entry.id, itemId: entry.itemId }
        return row
      })
      const { ok, version, warnings, counts, total } = details
      return { content: [{ type: 'text', text: JSON.stringify({ ok, version, applied, warnings, counts, total }) }], details }
    },
    renderCall: () => new Text('更新待办', 0, 0),
    renderResult({ details, content }, _, _theme, ctx) {
      return ctx?.isError || !details ? failure(content) : new Text(renderUpdateText(details as UpdateResult), 0, 0)
    },
  })
  registerInfo(pi)
}
