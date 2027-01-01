import { Type as T } from 'typebox'
import { Value } from 'typebox/value'
import { Text } from '@earendil-works/pi-tui'
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { plain, sections, validId } from './common/storage.ts'
import { applyChanges, operation, readTodo, type TodoCtx } from './core.ts'
import { StaleVersion } from './state.ts'
import { errorZh, renderReadText, renderUpdateText, safeText } from './render.ts'
import { STATUSES } from './types.ts'
import type { Patch, ReadOptions, ReadSummary, Section, TaskChange, TaskSummary, UpdateInput, UpdateResult } from './types.ts'

const str = T.String()
const opt = T.Optional
const strict = { additionalProperties: false }
const section = T.Enum(sections)
const workRef = T.String({ pattern: '^work:' })
const detail = T.Object({
  constraints: opt(T.Array(str)),
  suggestions: opt(T.Array(str)),
  acceptance: opt(T.Array(str)),
}, strict)
const links = {
  parentId: opt(T.Union([str, T.Null()])),
  refs: opt(T.Array(workRef)),
  dependsOn: opt(T.Array(str)),
}
// Keep creation, edits and status changes independently grantable.
const task = T.Object({
  id: opt(str), title: str, goal: opt(str),
  ...links, detail: opt(detail),
}, strict)
const createParams = T.Object({
  tasks: T.Array(task, { minItems: 1, maxItems: 100 }),
}, strict)
const change = T.Union([
  T.Object({
    op: T.Enum(['patch']), id: str, title: opt(str),
    goal: opt(T.String({ description: 'Omit to keep, "" clears.' })),
    ...links,
  }, strict),
  T.Object({ op: T.Enum(['remove']), id: str }, strict),
  T.Object({ op: T.Enum(['add_detail']), id: str, section, text: str }, strict),
  T.Object({ op: T.Enum(['replace_detail']), id: str, section, itemId: str, text: str }, strict),
  T.Object({ op: T.Enum(['remove_detail']), id: str, section, itemId: str }, strict),
  T.Object({ op: T.Enum(['move_detail']), id: str, section, itemId: str, to: section }, strict),
])
const listParams = T.Object({}, strict)
const taskId = T.String({ pattern: '\\S' })
const getParams = T.Object({
  id: opt(taskId),
  ref: opt(workRef),
  section: opt(T.Enum([...sections, 'all'])),
}, { ...strict, minProperties: 1 })
const statusChange = T.Object({
  id: taskId, status: T.Enum(STATUSES), reason: opt(str), evidence: opt(str),
}, strict)
const statusParams = T.Object({
  ...T.Partial(statusChange).properties,
  changes: opt(T.Array(statusChange, { minItems: 1, maxItems: 100 })),
  version: opt(T.Integer({ description: 'Required to replace or clear prior evidence.' })),
}, { ...strict, minProperties: 1 })
const editParams = T.Object({
  version: T.Integer(),
  changes: T.Array(change, { minItems: 1 }),
}, strict)

// Check raw JSON before Pi coerces arguments. Direct callers also use these guards.
function prepareList(args: unknown) {
  if (!Value.Check(listParams, args))
    throw Error('Invalid list arguments\nUse todo_list({}) for the current list or todo_get({id:"..."}) for one task.')
  return {}
}

function prepareGet(args: unknown) {
  // Accept the former detail flag only on a targeted read.
  if (args && typeof args === 'object' && 'detail' in args && typeof args.detail === 'boolean') {
    const { detail, ...fields } = args
    args = detail && !('section' in fields) ? { ...fields, section: 'all' } : fields
  }
  if (!Value.Check(getParams, args) || (!args.id && !args.ref))
    throw Error('Invalid get arguments\nUse local id or ref from sources[].ref. For the list use todo_list({}).')
  return args
}

function checkVersion(version: unknown) {
  if (version !== undefined && !Number.isSafeInteger(version))
    throw Error('Invalid version')
}

const statusUsage = 'Change status separately with todo_status({id,status}).'

function prepareStatus(args: unknown) {
  if (args && typeof args === 'object' && 'version' in args) checkVersion(args.version)
  if (!Value.Check(statusParams, args) ||
      (args.changes ? Object.keys(args).some(k => k !== 'changes' && k !== 'version') : !args.id || !args.status)) {
    const [issue] = Value.Errors(statusParams, args)
    if (issue?.keyword === 'maxItems') throw Error('Change limit 100')
    const row = issue?.instancePath.match(/^\/changes\/(\d+)/)
    const at = row ? 'Change ' + (Number(row[1]) + 1) + ': ' : ''
    throw Error(at + 'Invalid status arguments\nUse {id,status} or {changes:[{id,status}, ...]} without op. Put version at the top level.')
  }
  for (const [i, row] of (args.changes ?? [args]).entries()) {
    const at = args.changes ? 'Change ' + (i + 1) + ': ' : ''
    if (row.reason !== undefined && row.status !== 'blocked')
      throw Error(at + 'Only blocked accepts reason')
    if (row.evidence !== undefined && row.status !== 'completed')
      throw Error(at + 'Only completed accepts evidence')
  }
  return args
}

const createUsage = 'Use todo_create({tasks:[{title:"..."}]}) without op, status or version.'
const refUsage = 'Use dependsOn for prerequisite task IDs. Only external work: references go in refs.'

function prepareCreate(args: unknown) {
  if (!Value.Check(createParams, args)) {
    const [issue] = Value.Errors(createParams, args)
    if (issue?.keyword === 'maxItems') throw Error('Change limit 100')
    const match = issue?.instancePath.match(/^\/tasks\/(\d+)/)
    if (!match) throw Error('Invalid create arguments\n' + createUsage)
    const hint = issue.instancePath.includes('/detail/goal') ? 'Put goal next to title, outside detail.'
      : issue.instancePath.includes('/refs') ? refUsage
      : [issue.instancePath, issue.message, createUsage].join(' ')
    throw Error('Change ' + (Number(match[1]) + 1) + ': Invalid arguments: ' + hint)
  }
  return args
}

function prepareEdit(args: any) {
  checkVersion(args?.version)
  if (!Array.isArray(args?.changes))
    throw Error('Missing changes\n' + (args?.status !== undefined ? statusUsage : 'Supply a non-empty changes array. Use todo_list({}) for existing IDs.'))
  if (!Value.Check(editParams, args)) {
    const i = args.changes.findIndex((r: unknown) => !Value.Check(change, r))
    if (i < 0 && args.version === undefined && args.changes.length)
      recover(Error('Missing version'))
    if (i < 0) throw Error('Invalid batch. Supply version and a non-empty changes array')
    const row = args.changes[i]
    const schema = change.anyOf.find(s => Value.Check(s.properties.op, row?.op))
    const issue = schema && Value.Errors(schema, row)[0]
    let hint = issue ? (issue.instancePath + ' ' + issue.message).trim() : 'Unknown operation'
    if (row?.op === 'add')
      hint = createUsage
    else if (schema && !row?.id)
      hint = 'Missing task id. Use todo_list({}) for IDs and titles.'
    else if (row?.status !== undefined || ['status', 'start', 'pending', 'complete', 'block', 'unblock', 'reopen', 'cancel'].includes(row?.op))
      hint = statusUsage
    else if (row?.op === 'update')
      hint = 'Use patch with id and the fields to change.'
    else if (['archive', 'clear', 'restore'].includes(row?.op))
      hint = 'List management is available to the user in /todo.'
    else if (row?.detail && Object.hasOwn(row.detail, 'goal'))
      hint = 'Put goal next to title, outside detail.'
    else if (Array.isArray(row?.refs) && row.refs.some((r: unknown) => typeof r === 'string' && !r.startsWith('work:')))
      hint = refUsage
    else if (issue?.keyword === 'boolean')
      hint = 'Unexpected field ' + issue.instancePath
    throw Error('Change ' + (i + 1) + ': Invalid arguments: ' + hint)
  }
  return args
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
      changes.push(row.op === 'patch' ? { ...row, op: 'update' } : { ...row })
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
  todo_list: 'Find task IDs or check progress. Known IDs need no list lookup. todo_get also returns version.',
  todo_get: 'Get task by id (version, selfRef for handoff) or source by ref (sources[].ref). Pass both to check the link. Local section "all" includes details, item IDs and evidence. After writes use applied and version. Reread only on request or for missing data.',
  todo_status: 'Set {id,status} directly or atomic changes in order. reason only for blocked. For completed omit evidence unless given an explicit result to record. Reopen with pending before edits. Finish children first.',
  todo_create: 'Create or append pending tasks in order (atomic). Keep id separate from title. Put parents and prerequisites first. dependsOn uses local IDs.',
  todo_edit: 'Patch or remove existing tasks and edit details in order (atomic). dependsOn uses local IDs. refs replaces direct sources.',
}
const info = {
  todo_list: '查看当前待办清单和进度',
  todo_get: '读取单项待办详情或关联来源',
  todo_status: '更新待办状态、阻塞原因和完成结果',
  todo_create: '创建或追加待办',
  todo_edit: '编辑或移除待办及详情',
}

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
  return { id, title, status, goal, parentId, dependsOn: dependsOn?.length ? dependsOn : undefined, blockReason, takeover }
}

function modelTask(item: TaskSummary, showResults: boolean) {
  const { ref, refs, participants, warnings, detail, evidence, report } = item
  // sources[].changed already identifies these refs on a targeted read.
  const notices = warnings?.filter(w => !w.startsWith('Changed '))
  return {
    ...taskRow(item), selfRef: ref,
    detail: detail && { counts: detail.counts },
    sources: refs?.map(({ ref, indirect, id, title, goal, globalGoal, counts, constraintsCount, changed, offline, error }) => ({
      ref, indirect, id, title, goal, globalGoal, changed, offline: offline || undefined, error,
      counts: counts && Object.values(counts).some(Boolean) ? counts : undefined,
      constraintsCount: constraintsCount || undefined,
    })),
    participants,
    warnings: notices?.length ? notices : undefined,
    evidence: showResults && evidence?.text ? {
      text: evidence.text,
      previous: item.status !== 'completed' || undefined,
      reviews: evidence.reviews,
      supplements: evidence.supplements,
    } : undefined,
    report: showResults && report ? { ok: report.ok, summary: report.summary } : undefined,
  }
}

// Keep guidance local to the read that exposes the corresponding choice.
function readHint({ message, ref, item, detailError }: ReadSummary, full: boolean) {
  if (message || ref || !item) return message
  const hints: string[] = []
  const closed = item.status === 'completed' || item.status === 'cancelled'
  if (full && item.detail && !detailError && !closed)
    hints.push('All sections included. Edit with these item IDs and version.')
  if (item.refs?.length)
    hints.push('Read sources with sources[].ref alone. Source IDs are external.')
  if (item.ref && !detailError) {
    const cancelled = item.parents?.find(parent => parent.status === 'cancelled')
    if (cancelled) hints.push('Reopen cancelled parent ' + cancelled.id + ' before handing off selfRef.')
    else if (item.status === 'cancelled') hints.push('Reopen before handing off selfRef.')
    else if (item.refs?.length) hints.push('selfRef is for handoff.')
  }
  if (closed)
    hints.push('Before editing, reopen with todo_status({id,status:"pending"}) and use its version.')
  return hints.join(' ') || undefined
}

function modelRead(result: ReadSummary, showResults: boolean) {
  const { version, title, goal, progress, item, items, ref, detailText, detailError } = result
  return JSON.stringify({
    version, message: readHint(result, showResults),
    title: result.source === 'manual' && title === '待办清单' ? undefined : title,
    goal: result.source === 'manual' && goal === '独立任务清单' ? undefined : goal,
    constraintsCount: result.constraintsCount || undefined,
    progress: progress && { total: progress.total, completed: progress.completed },
    items: items?.map(task => ({ ...taskRow(task), warningCount: task.warnings?.length || undefined })),
    item: item && modelTask(item, showResults),
    ref, source: result.sourceInfo, detailText, detailError,
  })
}

function recover(error: unknown, current?: string): never {
  if (!(error instanceof Error)) throw error
  const message = error.message
  let tip = ''
  if (message === 'Unlinked ref')
    tip = 'For local details use todo_get({id:"...", section:"all"}) without ref. For linked sources use sources[].ref from todo_get({id:"..."}).'
  else if (/Work reference|work ref|detail verification failed/i.test(message))
    tip = 'Use todo_get({id:"..."}) for linked sources[].ref. A selfRef requires its own id.'
  else if (/Detail requires id|Unknown section/.test(message))
    tip = 'Use todo_list({}) for IDs, then todo_get({id:"...", section:"all"}) or pass a linked ref.'
  else if (/Missing version|Stale version/.test(message))
    tip = 'No changes saved. Check the targets and retry with version at the top level.' + (current ? '\n' + current : '')
  else if (/Item not found|detail item/i.test(message))
    tip = 'Use todo_get({id:"...", section:"all"}) to check the itemId and section.'
  else if (/No (active )?list/i.test(message))
    tip = createUsage
  else if (/Unknown task|Missing task id|Invalid task id|Unknown parent|Unknown dependency|Task id exists/.test(message))
    tip = 'Use todo_list({}) for current task IDs and titles.'
  else if (/Reopen before editing|Cancel before removing/.test(message)) {
    const status = message.includes('Reopen before editing') ? 'pending' : 'cancelled'
    tip = 'No changes saved. Use todo_status({id,status:"' + status + '"}) and retry with its version.'
  }
  else if (/^Change /.test(message))
    tip = 'No changes saved. Check todo_get({id:"..."}) or todo_list({}) and retry.'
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

function read(pi: ExtensionAPI, ctx: TodoCtx, options: ReadOptions) {
  try {
    const details = readTodo(pi, ctx, options)
    const text = modelRead(details, !!options.detail && !options.ref)
    return { content: [{ type: 'text' as const, text }], details }
  } catch (error) {
    recover(error)
  }
}

// Resolve at most one target through Pi's permission hooks. Active tools can
// include hidden or denied declarations. Never read storage to bypass a denial.
async function conflictTarget(ctx: ExtensionToolContext, changes: TaskChange[], error: Error) {
  const ids = new Set(changes.flatMap(c => c.id && c.op !== 'add' ? [c.id] : []))
  const failed = error.message.match(/^Change (\d+) /)
  const target = error instanceof StaleVersion ? error.target : failed ? changes[Number(failed[1]) - 1]?.id : undefined
  const id = target ?? (ids.size === 1 ? [...ids][0] : undefined)
  if (!validId(id) || !ctx.executeTool) return
  const rows = changes.filter(c => c.id === id)
  const evidence = rows.some(c => c.op === 'complete')
  const detail = rows.some(c => c.detailPatch)
  try {
    const categories = new Set(rows.flatMap(c => c.detailPatch?.map(p => p.section) ?? []))
    const section = categories.size === 1 ? [...categories][0] : 'all'
    const args = evidence || detail ? { id, section } : { id }
    const { isError, result } = await ctx.executeTool('todo_get', args)
    const block = result.content[0]
    if (isError || block?.type !== 'text') return
    const { version, item, detailText, detailError } = JSON.parse(block.text)
    if (item?.id !== id || !Number.isSafeInteger(version)) return
    const current = {
      ...taskRow(item), selfRef: item.selfRef,
      ...(evidence && receiptPreview('evidence', item.evidence?.text)),
      ...(detail && { detailText, detailError }),
      ...(rows.some(c => c.refs !== undefined) && { sources: item.sources }),
    }
    const text = JSON.stringify({ version, current })
    if (text.length <= 4000) return text
    const { title, status, selfRef } = item
    return JSON.stringify({ version, current: { id, title, status, selfRef }, truncated: true })
  } catch {
    // Recovery is optional. Keep the original write error.
    return
  }
}

async function write(
  pi: ExtensionAPI, ctx: ExtensionToolContext, kind: 'create' | 'edit' | 'status',
  source: Parameters<typeof batch>[0], canGet: () => boolean,
) {
  const { input, groups } = batch(source)
  let details: UpdateResult
  try {
    details = applyChanges(pi, ctx, input, 'unchangedTargets')
  } catch (error) {
    const current = error instanceof Error && (error instanceof StaleVersion || /Missing version, current v/.test(error.message))
      && canGet() ? await conflictTarget(ctx, input.changes, error) : undefined
    // Locate rejected logical updates in the public (unfolded) request.
    if (error instanceof Error && error.message.startsWith('Change '))
      error.message = error.message.replace(/^Change (\d+) /, (s, n) => {
        const first = groups.indexOf(Number(n) - 1)
        const last = groups.lastIndexOf(Number(n) - 1)
        return first < 0 ? s : 'Change ' + (first + 1) + (last > first ? '-' + (last + 1) : '') + ' '
      })
    recover(error, current)
  }
  // Report the submitted operations in order. The UI shows logical changes.
  for (const row of details.applied) if (row.op === 'update') row.op = 'patch'
  let patchIndex = 0
  const applied = source.changes.map((entry, i) => {
    const { op, warning, detailItemIds, ...row } = details.applied[groups[i]]
    if (groups[i] !== groups[i - 1]) patchIndex = 0
    if (isDetail(entry)) return {
      op: entry.op, id: row.id, title: row.title, section: entry.section,
      itemId: detailItemIds?.[patchIndex++], to: entry.to,
      ...receiptPreview('text', entry.op === 'add_detail' || entry.op === 'replace_detail' ? entry.text : undefined),
    }
    return {
      op: kind === 'status' ? undefined : op, ...row,
      ...receiptPreview('evidence', entry.op === 'complete' ? entry.evidence : undefined),
    }
  })
  const { ok, version, warnings, counts, total, reopenedWithEvidence } = details
  // Keep every operation identifiable, even for batches with very long goals or dependency lists.
  const compact = JSON.stringify(applied).length > 12000
  const rows = compact ? applied.map(row => {
    const { text, evidence, truncated, ...core } = row
    if ('itemId' in core) return core
    const { goal, parentId, dependsOn, refs, reason, ...summary } = core
    return summary
  }) : applied
  const message = reopenedWithEvidence
    ? 'To complete ' + reopenedWithEvidence.join(', ') + ' again, pass top-level version. Omitting evidence clears the prior result.'
    : undefined
  const receipt = {
    ok, version, applied: rows, compact: compact || undefined, warnings, message,
    progress: { total, completed: counts.completed },
  }
  return { content: [{ type: 'text' as const, text: JSON.stringify(receipt) }], details }
}

const renderRead: ToolDefinition['renderResult'] = ({ details, content }, _, _theme, ctx) =>
  ctx?.isError || !details ? failure(content) : new Text(renderReadText(details as ReadSummary), 0, 0)

const renderWrite: ToolDefinition['renderResult'] = ({ details, content }, _, _theme, ctx) =>
  ctx?.isError || !details ? failure(content) : new Text(renderUpdateText(details as UpdateResult), 0, 0)

export function registerTools(pi: ExtensionAPI): void {
  // Pi fills hiddenTools after before_agent_start. Skip known denials up front.
  let loadout: { hiddenTools: string[] } | undefined
  pi.on?.('before_agent_start', event => { loadout = event.systemPromptOptions })
  pi.on?.('agent_end', () => { loadout = undefined })
  const canGet = () => !loadout?.hiddenTools?.includes('todo_get') && !!pi.getActiveTools?.().includes('todo_get')

  pi.registerTool({
    name: 'todo_list',
    label: '查看待办清单',
    exposure: 'direct',
    description: descriptions.todo_list,
    parameters: listParams,
    prepareArguments: prepareList,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      return read(pi, ctx, prepareList(args))
    },
    renderCall: () => new Text('查看待办清单', 0, 0),
    renderResult: renderRead,
  })
  pi.registerTool({
    name: 'todo_get',
    label: '读取待办详情',
    exposure: 'direct',
    description: descriptions.todo_get,
    parameters: getParams,
    prepareArguments: prepareGet,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const { id, ref, section } = prepareGet(args)
      return read(pi, ctx, section === 'all' ? { id, ref, detail: true } : { id, ref, section })
    },
    renderCall: (args) => new Text('读取待办 ' + safeText(args?.id ?? args?.ref), 0, 0),
    renderResult: renderRead,
  })
  pi.registerTool({
    name: 'todo_status',
    label: '更新待办状态',
    exposure: 'direct',
    executionMode: 'sequential',
    description: descriptions.todo_status,
    parameters: statusParams,
    prepareArguments: prepareStatus,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const { version, changes, ...single } = prepareStatus(args)
      const rows = (changes ?? [single]).map(({ status, ...fields }) =>
        ({ ...fields, op: operation({ op: 'status', status }) }))
      return write(pi, ctx, 'status', { version, changes: rows }, canGet)
    },
    renderCall: (args) => new Text('更新待办状态 ' + safeText(args?.id), 0, 0),
    renderResult: renderWrite,
  })
  pi.registerTool({
    name: 'todo_create',
    label: '创建待办',
    exposure: 'direct',
    executionMode: 'sequential',
    description: descriptions.todo_create,
    parameters: createParams,
    prepareArguments: prepareCreate,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const changes = prepareCreate(args).tasks.map(row => ({ ...row, op: 'add' }))
      return write(pi, ctx, 'create', { changes }, canGet)
    },
    renderCall: () => new Text('创建待办', 0, 0),
    renderResult: renderWrite,
  })
  pi.registerTool({
    name: 'todo_edit',
    label: '编辑待办',
    exposure: 'direct',
    executionMode: 'sequential',
    description: descriptions.todo_edit,
    parameters: editParams,
    prepareArguments: prepareEdit,
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      return write(pi, ctx, 'edit', prepareEdit(args), canGet)
    },
    renderCall: () => new Text('编辑待办', 0, 0),
    renderResult: renderWrite,
  })
  registerInfo(pi)
}
