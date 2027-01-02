import { Type as T } from 'typebox'
import { Value } from 'typebox/value'
import { Text } from '@earendil-works/pi-tui'
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { plain, sections, validId } from './common/storage.ts'
import { taskRef } from './links.ts'
import { hasLocalWork } from './work-refs.ts'
import { applyChanges, ensureTodo, operation, readTodo, type TodoCtx } from './core.ts'
import { StaleVersion } from './state.ts'
import { errorZh, renderReadText, renderUpdateText, safeText } from './render.ts'
import { STATUSES } from './types.ts'
import type { ReadOptions, ReadSummary, TaskChange, TaskSummary, UpdateInput, UpdateResult } from './types.ts'

const str = T.String()
const opt = T.Optional
const batch = { minItems: 1, maxItems: 100 }
const strict = { additionalProperties: false }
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
  tasks: T.Array(task, batch),
}, strict)
const change = T.Union([
  T.Object({
    op: opt(T.Enum(['patch'])), id: str, title: opt(str),
    goal: opt(T.String({ description: 'Omit to keep, "" clears.' })),
    ...links, detail: opt(T.Object(detail.properties, { ...strict, minProperties: 1 })),
  }, strict),
  T.Object({ op: T.Enum(['remove']), id: str }, strict),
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
  changes: opt(T.Array(statusChange, batch)),
  version: opt(T.Integer({ description: 'Omit unless replacing or clearing prior evidence.' })),
}, { ...strict, minProperties: 1 })
const editParams = T.Object({
  version: T.Integer(),
  changes: T.Array(change, batch),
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
    throw Error('Invalid get arguments\nUse id, or pass selfRef or sources[].ref as ref. For the list use todo_list({}).')
  return args
}

// A repeated list version is unambiguous only when every row supplies it.
function normalizeVersion(args: any) {
  if (args?.version !== undefined && !Number.isSafeInteger(args.version))
    throw Error('Invalid version')
  const changes = args?.changes
  if (!Array.isArray(changes) || changes.length > batch.maxItems ||
      !changes.some(row => row && Object.hasOwn(row, 'version'))) return args
  const version = changes[0]?.version
  if (Object.hasOwn(args, 'version') || !Number.isSafeInteger(version) ||
      !changes.every(row => row && typeof row === 'object' && !Array.isArray(row) &&
        Object.hasOwn(row, 'version') && row.version === version))
    throw Error('Invalid version. Supply one integer version at the top level.')
  return { ...args, version, changes: changes.map(({ version, ...row }) => row) }
}

const statusUsage = 'Change status separately with todo_status({id,status}).'

function prepareStatus(args: unknown) {
  args = normalizeVersion(args)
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
  args = normalizeVersion(args)
  if (!Array.isArray(args?.changes))
    throw Error('Missing changes\n' + (args?.status !== undefined ? statusUsage : 'Supply a non-empty changes array. Use todo_list({}) for existing IDs.'))
  if (!Value.Check(editParams, args)) {
    if (args.changes.length > batch.maxItems) throw Error('Change limit 100')
    const i = args.changes.findIndex((r: unknown) => !Value.Check(change, r))
    if (i < 0 && args.version === undefined && args.changes.length)
      recover(Error('Missing version'))
    if (i < 0) throw Error('Invalid batch. Supply version and a non-empty changes array')
    const row = args.changes[i]
    const schema = row?.op === undefined ? change.anyOf[0] : change.anyOf.find(s => Value.Check(s.properties.op, row?.op))
    const issue = schema && Value.Errors(schema, row)[0]
    let hint = issue ? (issue.instancePath + ' ' + issue.message).trim() : 'Unknown operation'
    if (row?.op === 'add')
      hint = createUsage
    else if (schema && !row?.id)
      hint = 'Missing task id. Use todo_list({}) for IDs and titles.'
    else if (row?.status !== undefined || ['status', 'start', 'pending', 'complete', 'block', 'unblock', 'reopen', 'cancel'].includes(row?.op))
      hint = statusUsage
    else if (typeof row?.op === 'string' && row.op.endsWith('_detail'))
      hint = 'Use {id,detail:{constraints:[...]}}. Include the whole changed section.'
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

const descriptions = {
  todo_list: 'IDs, progress and version. Skip for known IDs.',
  todo_get: 'Task by id or ref=selfRef (version, selfRef for handoff). Source by ref=sources[].ref. Add id to verify link. Local section="all" adds details and evidence. Use applied/version. Reread only on request or for missing data.',
  todo_status: '{id,status} or batch changes atomically, prerequisites and children first. Skip in_progress for immediate completion. reason only if blocked. For completed omit evidence unless given a result. Reopen via pending.',
  todo_create: 'Create/append pending tasks atomically without listing first. Separate id and title. Parents and dependsOn targets first.',
  todo_edit: 'Atomic patch by id or op=remove. Omit unchanged fields. Replace whole detail sections, [] clears.',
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
  // The corresponding source row already reports these flags and the full work ref.
  const notices = warnings?.filter(w => !/^(Changed|Offline snapshot|Unavailable) /.test(w))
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
    hints.push('All sections included. Replace only changed sections using the current version.')
  if (item.refs?.length)
    hints.push('Read sources with sources[].ref alone. Source IDs are external.')
  if (item.ref && !detailError) {
    const cancelled = item.parents?.find(parent => parent.status === 'cancelled')
    if (cancelled) hints.push('Reopen cancelled parent ' + cancelled.id + ' before handing off selfRef.')
    else if (item.status === 'cancelled') hints.push('Reopen before handing off selfRef.')
    else if (item.refs?.length) hints.push('Use selfRef for handoff or local reads.')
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
  // File verification errors can include a private absolute path.
  error.message = error.message.replace(/(work:[a-f0-9]{32} detail verification failed) [\s\S]*/, '$1')
  const message = error.message
  let tip = ''
  if (message === 'Unlinked ref')
    tip = 'For local details use todo_get({id:"...", section:"all"}) without ref. For linked sources use sources[].ref from todo_get({id:"..."}).'
  else if (/Work reference|work ref|detail verification failed/i.test(message))
    tip = 'Use todo_get({id:"..."}) for linked sources[].ref. For local tasks use the current id.'
  else if (/Detail requires id|Unknown section/.test(message))
    tip = 'Use todo_list({}) for IDs, then todo_get({id:"...", section:"all"}) or pass a linked ref.'
  else if (/Missing version|Stale version/.test(message))
    tip = 'Check the targets and retry with version at the top level.' + (current ? '\n' + current : '')
  else if (/Item not found|detail item/i.test(message))
    tip = 'Use todo_get({id:"...", section:"all"}) to check the current sections.'
  else if (/No (active )?list/i.test(message))
    tip = createUsage
  else if (/Unknown task|Missing task id|Invalid task id|Unknown parent|Unknown dependency|Task id exists/.test(message))
    tip = 'Use todo_list({}) for current task IDs and titles.'
  else if (/Reopen before editing|Cancel before removing/.test(message)) {
    const status = message.includes('Reopen before editing') ? 'pending' : 'cancelled'
    tip = 'Use todo_status({id,status:"' + status + '"}) and retry with its version.'
  }
  else if (/Incomplete dependencies for/.test(message))
    tip = 'Complete the listed prerequisites first.'
  else if (/Open subtasks for|Close subtasks before cancelling/.test(message))
    tip = 'Complete or cancel the listed subtasks first.'
  else if (/Unblock or reopen|Reopen before (completing|cancelling)|Reopen parent|Cannot start:|Cannot block closed task|(?:Cancelled|Blocked|Completed) parent:/.test(message))
    tip = 'Set the indicated task to pending with todo_status first.'
  if (/^Change \d+|Missing version|Stale version/.test(message))
    tip = 'No changes saved.' + (tip ? ' ' + tip : '')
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

// A local alias must pass the same id-based permission hooks as an explicit read.
// Never fall back to a direct read after a denied or stale nested call.
async function readSelf(pi: ExtensionAPI, ctx: ExtensionToolContext, ref: string, section?: string) {
  const { active, version } = ensureTodo(pi, ctx)
  if (!active) return
  const matches = active.tasks.filter(task => taskRef(active, task) === ref)
  if (!matches.length) return
  const [task] = matches
  if (matches.length !== 1 || task.status === 'cancelled' ||
      active.tasks.some(other => other !== task && other.id === task.id))
    throw Error('Unlinked ref')
  const { id } = task
  if (!hasLocalWork(ctx, 'todo:' + active.listId, id, ref))
    throw Error('Work reference removed or outside this branch ' + ref)
  const sm = ctx.sessionManager
  const session = sm.getSessionId()
  const leaf = sm.getLeafId()
  if (!ctx.executeTool) throw Error('Local task read unavailable')
  const { result, isError } = await ctx.executeTool('todo_get', section ? { id, section } : { id })
  if (isError || !result) throw Error('Local task read unavailable')
  const block = result.content[0]
  const details = result.details as ReadSummary | undefined
  if (session !== sm.getSessionId() || leaf !== sm.getLeafId() ||
      details?.version !== version || details.listId !== active.listId ||
      details.item?.id !== id || details.item.ref !== ref || details.ref ||
      block?.type !== 'text')
    throw Error('Unlinked ref')
  let data
  try { data = JSON.parse(block.text) } catch { throw Error('Local task read unavailable') }
  if (data?.version !== version || data.item?.id !== id || data.item.selfRef !== ref)
    throw Error('Local task read unavailable')
  return result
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
  const detail = rows.some(c => c.detail)
  try {
    const categories = new Set(rows.flatMap(c => Object.keys(c.detail ?? {})))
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
  input: UpdateInput, canGet: () => boolean,
) {
  let details: UpdateResult
  try {
    details = applyChanges(pi, ctx, input, 'unchangedTargets')
  } catch (error) {
    const current = error instanceof Error && (error instanceof StaleVersion || /Missing version, current v/.test(error.message))
      && canGet() ? await conflictTarget(ctx, input.changes, error) : undefined
    recover(error, current)
  }
  // A creation receipt must not bypass independent read permissions or nested tool hooks.
  if (kind === 'create' && canGet() && ctx.executeTool) {
    for (const row of details.applied) {
      if (!row.id) continue
      try {
        const { result, isError } = await ctx.executeTool('todo_get', { id: row.id })
        const block = result.content[0]
        if (isError || block?.type !== 'text') continue
        const { version, item } = JSON.parse(block.text)
        if (version === details.version && item?.id === row.id && typeof item.selfRef === 'string' && item.selfRef.startsWith('work:'))
          row.selfRef = item.selfRef
      } catch {
        // Already committed. A denied or unavailable lookup only omits the optional handoff.
      }
    }
  }
  const applied = details.applied.map((result, i) => {
    if (result.op === 'update') result.op = 'patch'
    const { op, warning, detailItemIds, result: outcome, ...row } = result
    const entry = input.changes[i]
    return {
      op: kind === 'status' ? undefined : op, ...row,
      ...(op === 'patch' && { result: outcome }),
      ...(entry.op === 'update' && entry.detail && { replacedSections: Object.keys(entry.detail) }),
      ...receiptPreview('evidence', entry.op === 'complete' ? entry.evidence : undefined),
    }
  })
  const { ok, version, warnings, counts, total, reopenedWithEvidence } = details
  // Keep every operation identifiable, even for batches with very long goals or dependency lists.
  const compact = JSON.stringify(applied).length > 12000
  const rows = compact ? applied.map(row => {
    const { text, evidence, truncated, ...core } = row
    const { goal, parentId, dependsOn, refs, reason, ...summary } = core
    return summary
  }) : applied
  const message = reopenedWithEvidence
    ? 'To complete ' + reopenedWithEvidence.join(', ') + ' again, pass top-level version. Omitting evidence clears the prior result.'
    : undefined
  const receipt = {
    ok, version, applied: rows, compact: compact || undefined, warnings: warnings && [...new Set(warnings)], message,
    progress: { total, completed: counts.completed },
  }
  return { content: [{ type: 'text' as const, text: JSON.stringify(receipt) }], details }
}

const renderRead: ToolDefinition['renderResult'] = ({ details, content }, _, _theme, ctx) =>
  ctx?.isError || !details ? failure(content) : new Text(renderReadText(details as ReadSummary), 0, 0)

const renderWrite: ToolDefinition['renderResult'] = ({ details, content }, _, _theme, ctx) =>
  ctx?.isError || !details ? failure(content) : new Text(renderUpdateText(details as UpdateResult), 0, 0)

export function registerTools(pi: ExtensionAPI) {
  // Pi fills hiddenTools after before_agent_start. Skip known denials up front.
  let loadout: { hiddenTools: string[] } | undefined
  pi.on?.('before_agent_start', event => { loadout = event.systemPromptOptions })
  // Automatic continuations reuse this prompt's permissions after agent_end.
  pi.on?.('agent_settled', () => { loadout = undefined })
  const available = (name: string) => !loadout?.hiddenTools?.includes(name) && !!pi.getActiveTools?.().includes(name)
  const canGet = () => available('todo_get')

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
      if (id === undefined && ref !== undefined) {
        try {
          const local = await readSelf(pi, ctx, ref, section)
          if (local) return local
        } catch (error) {
          recover(error)
        }
      }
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
      return write(pi, ctx, 'create', { changes }, () => available('spawn_agent') && canGet())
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
      const { version, changes } = prepareEdit(args)
      return write(pi, ctx, 'edit', {
        version, changes: changes.map(row => ({ ...row, op: row.op === 'remove' ? 'remove' : 'update' })),
      }, canGet)
    },
    renderCall: () => new Text('编辑待办', 0, 0),
    renderResult: renderWrite,
  })
  registerInfo(pi)
  return available
}
