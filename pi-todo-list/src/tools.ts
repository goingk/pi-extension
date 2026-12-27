import { Type as T } from 'typebox'
import { Value } from 'typebox/value'
import { Text } from '@earendil-works/pi-tui'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { applyChanges, operation, readTodo } from './core.ts'
import { errorZh, renderReadText, renderUpdateText, safeText } from './render.ts'
import type { Patch, ReadSummary, Section, TaskChange, TaskSummary, UpdateInput, UpdateResult } from './types.ts'

const str = T.String()
const opt = T.Optional
const strict = { additionalProperties: false }
const section = T.String({ enum: ['constraints', 'suggestions', 'acceptance'] })
const detail = T.Object({
  constraints: opt(T.Array(str)),
  suggestions: opt(T.Array(str)),
  acceptance: opt(T.Array(str)),
}, { ...strict, description: 'Initial rules. Item IDs are automatic.' })
const links = {
  parentId: opt(T.Union([str, T.Null()], { description: 'Direct parent or null for root.' })),
  refs: opt(T.Array(T.String({ pattern: '^work:' }), { description: 'External work only. [] unlinks.' })),
}
const prerequisites = opt(T.Array(str, { description: 'Direct prerequisite IDs in source order. [] clears.' }))
const source = { ref: str, version: str }
const review = T.Union([
  T.Object({ ...source, evidence: str }, strict),
  T.Object({ ...source, reason: T.String({ description: 'Why inapplicable' }) }, strict),
])
const change = T.Union([
  T.Object({
    op: T.Literal('add'),
    id: opt(T.String({ description: 'Set for requested IDs or same-batch references.' })),
    title: T.String({ description: 'Exact title without the ID.' }),
    dependsOn: prerequisites,
    goal: opt(T.String({ description: 'Outcome assigned to this task. Omit if unspecified. Share only if explicit.' })),
    ...links, detail: opt(detail),
  }, strict),
  T.Object({
    op: T.Literal('update', { description: 'Reopen closed tasks before editing.' }),
    id: str, title: opt(str),
    goal: opt(T.String({ description: 'Omit to keep. Only "" clears the goal. Whitespace alone is invalid.' })),
    ...links, dependsOn: prerequisites,
    status: opt(T.String({
      enum: ['pending', 'in_progress', 'blocked'],
      description: 'Checks status at this step. Use a separate operation to change it.',
    })),
  }, strict),
  T.Object({ op: T.Literal('add_detail'), id: str, section, text: str }, strict),
  T.Object({ op: T.Literal('replace_detail'), id: str, section, itemId: str, text: str }, strict),
  T.Object({ op: T.Literal('remove_detail'), id: str, section, itemId: str }, strict),
  T.Object({ op: T.Literal('move_detail', { description: 'Change category, retaining ID and text.' }), id: str, section, itemId: str, to: section }, strict),
  T.Object({
    op: T.Literal('complete', { description: 'Finish or add evidence after completion. Skip start unless requested.' }), id: str,
    evidence: opt(T.String({ description: 'This task\'s results with exact values and IDs. Required for linked tasks and re-verification.' })),
    reviews: opt(T.Array(review, { minItems: 1, description: 'Changed sources only. Copy ref and current version.' })),
    verifiedVersions: opt(T.Record(str, str, { description: 'Legacy alternative to reviews.' })),
  }, strict),
  T.Object({ op: T.Literal('block'), id: str, reason: opt(str) }, strict),
  T.Object({ op: T.String({ enum: ['start', 'pending', 'unblock', 'cancel', 'reopen', 'remove'] }), id: str }, strict),
  T.Object({ op: T.String({ enum: ['archive', 'clear'], description: 'Archive the active list.' }) }, strict),
  T.Object({ op: T.Literal('restore'), listId: str }, strict),
])
const readParams = T.Object({
  id: opt(T.String({ description: 'Local task. Required with section or ref.' })),
  section: opt(T.String({ enum: ['constraints', 'suggestions', 'acceptance', 'all'] })),
  ref: opt(T.String({ description: 'Exact refs[].ref for a linked source.' })),
  includeHistory: opt(T.Boolean()),
}, strict)
const updateParams = T.Object({
  version: opt(T.Integer({ description: 'Latest todo_read version. Required for edits, remove, archive, clear, restore and re-verification.' })),
  changes: T.Array(change, { minItems: 1, description: 'Up to 100 changes. Consecutive detail edits per task count as one.' }),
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
  // Check the original JSON before that can change evidence or list versions.
  if (!Value.Check(updateParams, updated)) {
    const i = updated.changes.findIndex((r: unknown) => !Value.Check(change, r))
    if (i < 0) throw Error('Invalid batch. Supply version and a non-empty changes array')
    const row = updated.changes[i]
    const schema = change.anyOf.find(s => Value.Check(s.properties.op, row?.op))
    const issue = schema && [...Value.Errors(schema, row)][0]
    const why = issue ? (issue.instancePath + ' ' + issue.message).trim() : 'Unknown operation'
    const hint = row?.detail && Object.hasOwn(row.detail, 'goal') ? 'Put goal next to title, outside detail.'
      : Array.isArray(row?.refs) && row.refs.some((r: unknown) => typeof r === 'string' && !r.startsWith('work:'))
        ? 'Use dependsOn for prerequisite task IDs. Only external work: references go in refs.'
        : why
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
  todo_read: 'For one known task, pass id directly for its summary, handoff ref and list version. Use {} to find tasks or check overall progress. Add section "all" for item IDs, details and evidence.',
  todo_update: 'Submit exactly the requested steps in one ordered atomic batch. Group fields per task in one add or update. ' +
    'Select the effective revision first. Match each ID and title to its own goal and direct prerequisites. Cross-check repeated dependencies against both records. ' +
    'Copy verbatim text without delimiters. Detail files are read-only. Complete children before parents. ' +
    '"Review required" means nothing was saved. Check changed sources and resubmit the full batch.',
}
const info = { todo_read: '查看待办进度、关联来源和详情', todo_update: '批量更新任务、依赖和验收证据' }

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

function modelTask({ statusLabel, detailText, warnings, detailError, id, title, goal, parentId, dependsOn, ...task }: TaskSummary) {
  return { id, title, goal: goal ?? '', parentId: parentId ?? null, dependsOn, ...task, refs: task.refs ?? [], detail: task.detail ?? null, ...(warnings?.length ? { warnings } : {}) }
}

function modelRead(result: ReadSummary) {
  const { stateKey, item, items, warnings, workText, workBodyStart, workHeaderZh, counts, title, goal, ...data } = result
  return JSON.stringify({
    ...data,
    title: result.source === 'manual' && title === '待办清单' ? undefined : title,
    goal: result.source === 'manual' && goal === '独立任务清单' ? undefined : goal,
    item: item && modelTask(item),
    // A task's own handoff ref is available by id. It is not a linked requirement.
    items: items?.map(row => {
      const { ref, refs, ...summary } = modelTask(row)
      return refs.length ? { ...summary, refs } : summary
    }),
    ...(result.ref || !result.listId ? {} : {
      write: {
        tool: 'todo_update',
        example: { version: result.version, changes: [{ op: 'add', id: 'T', title: 'Export', dependsOn: ['A'] }] },
        fields: 'Edit with update. Include each assigned goal. Use parent or sibling goals only if explicitly shared. Omit unchanged fields.',
        status: 'Omit to keep. Use pending to pause, unblock to return to pending, reopen before editing closed tasks.',
        ...((item?.detail || items?.some(t => t.detail)) ? {
          detail: 'Edit by section and itemId. Use move_detail to change category without replacing the item.',
        } : {}),
      },
    }),
    history: result.history?.map((h) => ({ ...h, title: h.source === 'manual' && h.title === '待办清单' ? undefined : h.title })),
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
      const options = args.section === 'all' ? { ...args, section: undefined, detail: true } : args
      const details = readTodo(pi, ctx, options as Parameters<typeof readTodo>[2])
      return { content: [{ type: 'text', text: modelRead(details) }], details }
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
      return { content: [{ type: 'text', text: JSON.stringify({ ...details, applied }) }], details }
    },
    renderCall: () => new Text('更新待办', 0, 0),
    renderResult({ details, content }, _, _theme, ctx) {
      return ctx?.isError || !details ? failure(content) : new Text(renderUpdateText(details as UpdateResult), 0, 0)
    },
  })
  registerInfo(pi)
}
