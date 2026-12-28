import { Type as T } from 'typebox'
import { Value } from 'typebox/value'
import { Text } from '@earendil-works/pi-tui'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { plain } from './common/storage.ts'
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
  id: opt(T.String({ description: 'Exact local task ID from todo_read({}).' })),
  section: opt(T.String({ enum: ['constraints', 'suggestions', 'acceptance', 'all'] })),
  ref: opt(T.String({ description: 'Exact sources[].ref. With id, check the task link.' })),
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
  if (!Array.isArray(args?.changes)) throw Error('Missing changes. Supply a non-empty changes array. Use todo_read({}) for existing IDs.')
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
    if (schema && 'id' in schema.properties && row?.op !== 'add' && !row?.id)
      hint = 'Missing task id. Use todo_read({}) for IDs and titles.'
    else if (row?.reviews !== undefined || row?.verifiedVersions !== undefined)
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
  todo_read: 'Use {} to list all task IDs, titles, status and version. Use id for one task, its selfRef and sources. Use ref alone for a linked source. Add section "all" to id or ref for full details.',
  todo_update: 'Up to 100 ordered atomic changes. Use id from todo_read({}). Set per-task goal and dependsOn IDs. refs replaces direct external sources. Complete children first. Reopen before editing closed tasks.',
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
    ...taskRow(item), selfRef: ref,
    detail: detail && { counts: detail.counts },
    sources: refs?.map(({ ref, indirect, id, title, goal, globalGoal, counts, constraintsCount, changedSections, offline, error }) => ({
      ref, indirect, id, title, goal, globalGoal, changedSections, offline: offline || undefined, error,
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

// Keep guidance local to the read that exposes the corresponding choice.
function readHint({ message, ref, item, detailText, detailError, progress }: ReadSummary, full: boolean) {
  if (message || ref) return message
  const hints: string[] = []
  if (full && item?.detail && detailText && !detailError)
    hints.push('All local sections and item IDs included. Use version for detail edits.')
  if (item?.refs?.length)
    hints.push('Read sources with sources[].ref alone. Source IDs are external.')
  else if (item?.ref && !detailError)
    hints.push('No linked sources.')
  if (item?.ref && !detailError)
    hints.push(item.status === 'cancelled' ? 'Reopen before handing off selfRef.' : 'selfRef is for handoff.')
  if (progress?.completed || progress?.cancelled || item?.status === 'completed' || item?.status === 'cancelled')
    hints.push('Same-task changes can share one ordered atomic batch, e.g. reopen, update, complete with confirmed evidence.')
  return hints.join(' ') || undefined
}

function modelRead(result: ReadSummary, showResults: boolean) {
  const { version, title, goal, progress, item, items, ref, detailText, detailError, history } = result
  return JSON.stringify({
    version, message: readHint(result, showResults),
    title: result.source === 'manual' && title === '待办清单' ? undefined : title,
    goal: result.source === 'manual' && goal === '独立任务清单' ? undefined : goal,
    constraintsCount: result.constraintsCount || undefined,
    progress: progress && { total: progress.total, completed: progress.completed },
    items: items?.map(task => ({ ...taskRow(task), warningCount: task.warnings?.length || undefined })),
    item: item && modelTask(item, showResults),
    ref, source: result.sourceInfo, detailText, detailError,
    history: history?.map(({ listId, source, title, total, completed, archivedAt }) => ({
      listId, title: source === 'manual' && title === '待办清单' ? undefined : title, total, completed, archivedAt,
    })),
  })
}

function recover(error: unknown): never {
  if (!(error instanceof Error)) throw error
  const message = error.message
  let tip = ''
  if (message === 'Unlinked ref')
    tip = 'For local details use todo_read({id:"...", section:"all"}) without ref. For linked sources use sources[].ref from todo_read({id:"..."}).'
  else if (/Work reference|work ref|detail verification failed/i.test(message))
    tip = 'Use todo_read({id:"..."}) for linked sources[].ref. A selfRef requires its own id.'
  else if (/Detail requires id|Unknown section/.test(message))
    tip = 'Use todo_read({}) for IDs, then todo_read({id:"...", section:"all"}) or pass a linked ref.'
  else if (/Missing version|Stale version/.test(message))
    tip = 'Recheck todo_read({}) and submit the current version alongside changes.'
  else if (/Item not found|detail item/i.test(message))
    tip = 'Use todo_read({id:"...", section:"all"}) to check the itemId and section.'
  else if (/No (active )?list/i.test(message))
    tip = 'Add a task or use todo_read({includeHistory:true}) to find a list to restore.'
  else if (/Unknown task|Missing task id|Invalid task id|Unknown parent|Unknown dependency|Task id exists/.test(message))
    tip = 'Use todo_read({}) for current task IDs and titles.'
  else if (/^Change /.test(message))
    tip = 'No changes saved. Check todo_read({}) and retry the corrected batch.'
  if (tip) error.message += '\n' + tip
  throw error
}

function failure(content: { type: string; text?: string }[]) {
  return new Text(errorZh(content.find((c) => c.type === 'text')?.text), 0, 0)
}

// Use storage's normalization on accepted writes. Later changes can overwrite the same item or reuse its ID.
function receiptPreview(field: 'text' | 'evidence', value?: string): { text?: string; evidence?: string; truncated?: boolean } {
  if (!value?.trim()) return {}
  const saved = plain(value, value.length)
  const chars = Array.from(saved)
  return chars.length > 240 ? { [field]: chars.slice(0, 240).join(''), truncated: true } : { [field]: saved }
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
      const listOnly = args.section === 'all' && args.id === undefined && args.ref === undefined
      const options: ReadOptions = args.section === 'all'
        ? { ...args, section: undefined, detail: !listOnly } : args as ReadOptions
      try {
        const details = readTodo(pi, ctx, options)
        if (listOnly) details.message = (details.message ? details.message + '. ' : '') +
          'List only. For details use todo_read({id:"...", section:"all"}) with an ID from items.'
        return { content: [{ type: 'text', text: modelRead(details, !!options.detail && !options.ref) }], details }
      } catch (error) {
        recover(error)
      }
    },
    renderCall: (args) => new Text('读取待办 ' + safeText(args?.id ?? args?.ref), 0, 0),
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
        recover(error)
      }
      // Report the submitted operations in order. The UI shows logical changes.
      let patchIndex = 0
      const applied = source.changes.map((entry, i) => {
        const { warning, detailItemIds, ...row } = details.applied[groups[i]]
        if (groups[i] !== groups[i - 1]) patchIndex = 0
        if (isDetail(entry)) return {
          op: entry.op, id: row.id, title: row.title, section: entry.section,
          itemId: detailItemIds?.[patchIndex++], to: entry.to,
          ...receiptPreview('text', entry.op === 'add_detail' || entry.op === 'replace_detail' ? entry.text : undefined),
        }
        return { ...row, ...receiptPreview('evidence', entry.op === 'complete' ? entry.evidence : undefined) }
      })
      const { ok, version, warnings, counts, total } = details
      // Keep every operation identifiable, even for batches with very long goals or dependency lists.
      const compact = JSON.stringify(applied).length > 12000
      const rows = compact ? applied.map(row => {
        const { text, evidence, truncated, ...core } = row
        if ('itemId' in core) return core
        const { goal, parentId, dependsOn, refs, reason, ...summary } = core
        return summary
      }) : applied
      const receipt = { ok, version, applied: rows, compact: compact || undefined, warnings, counts, total }
      return { content: [{ type: 'text', text: JSON.stringify(receipt) }], details }
    },
    renderCall: () => new Text('更新待办', 0, 0),
    renderResult({ details, content }, _, _theme, ctx) {
      return ctx?.isError || !details ? failure(content) : new Text(renderUpdateText(details as UpdateResult), 0, 0)
    },
  })
  registerInfo(pi)
}
