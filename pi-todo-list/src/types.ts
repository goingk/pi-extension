import type { Approved, DetailIndex, DetailInput, Patch, Section, TaskSpec } from './common/storage.ts'

export type { Approved, DetailIndex, DetailInput, Patch, Section, TaskSpec }

export const STATUSES = ['pending', 'in_progress', 'blocked', 'completed', 'cancelled'] as const
export type TaskStatus = (typeof STATUSES)[number]

export interface TaskReport {
  agentId: string
  ok: boolean
  summary: string
  at: number
}

export interface TaskEvidence {
  text: string
  /** 记录该验收证据时的待办清单版本号。 */
  version: number
  at: number
}

/** Task shape shared with delegate.ts. Only fields used by delegation are mandatory. */
export interface Task extends TaskSpec {
  status: TaskStatus
  agentId?: string
  approved?: boolean
  origin?: 'plan' | 'manual'
  planId?: string
  approvalId?: string
  planRevision?: number
  revision?: number
  createdAt?: number
  updatedAt?: number
  completedAt?: number
  blockReason?: string
  report?: TaskReport
  /** 独立验收证据；批准任务完成必填，修订后旧证据不足以直接完成。 */
  evidence?: TaskEvidence
  /** 执行中被复制分叉或解除分派后，等待新的执行者接手。 */
  takeover?: boolean
  /** 已完成任务因计划修订或上级变更而需要重新验收。 */
  reverify?: boolean
  scopeRevision?: number
}

export type ListSource = 'manual' | 'plan'
export type ArchiveReason = 'switch' | 'archive' | 'clear'

export interface TodoList {
  listId: string
  sourceListId?: string
  title: string
  goal: string
  constraints: string[]
  tasks: Task[]
  version: number
  source: ListSource
  planId?: string
  approvalId?: string
  planRevision?: number
  createdAt: number
  updatedAt: number
  archivedAt?: number
  archiveReason?: ArchiveReason
}

export interface ImportRecord {
  planId: string
  approvalId: string
  revision: number
  listId: string
  importedAt: number
}

export interface PlanRecord {
  listId: string
  revision: number
  approvalId: string
}

export interface TodoState {
  schema: 1
  ownerSessionId: string
  version: number
  active?: TodoList
  history: TodoList[]
  imports: Record<string, ImportRecord>
  plans: Record<string, PlanRecord>
  updatedAt: number
}

export const CHANGE_OPS = [
  'add',
  'update',
  'complete',
  'start',
  'block',
  'unblock',
  'cancel',
  'reopen',
  'assign',
  'unassign',
  'remove',
  'status',
  'archive',
  'clear',
  'restore',
] as const
export type ChangeOp = (typeof CHANGE_OPS)[number]

export interface TaskChange {
  op: ChangeOp | string
  id?: string
  title?: string
  goal?: string | null
  parentId?: string | null
  dependsOn?: string[]
  detail?: DetailInput
  detailPatch?: Patch[]
  agentId?: string | null
  reason?: string
  /** 完成批准任务时必填的独立验收证据。 */
  evidence?: string
  status?: TaskStatus | string
  listId?: string
}

export interface UpdateInput {
  version?: number
  changes: TaskChange[]
}

export interface ChangeResult {
  op: string
  id?: string
  status?: string
  listId?: string
  result?: 'added' | 'updated' | 'unchanged' | 'removed' | 'archived' | 'cleared' | 'restored'
}

export interface UpdateResult {
  ok: true
  version: number
  listId?: string
  applied: ChangeResult[]
  counts: Record<TaskStatus, number>
  total: number
}

export interface TaskSummary {
  id: string
  title: string
  status: TaskStatus
  statusLabel: string
  dependsOn: string[]
  approved?: boolean
  parentId?: string
  parents?: Pick<TaskSummary, 'id' | 'detail'>[]
  approvalId?: string
  planRevision?: number
  goal?: string
  agentId?: string
  blockReason?: string
  takeover?: boolean
  reverify?: boolean
  evidence?: { version: number; at: number; text?: string }
  detail?: { revision: number; hash: string; counts: Record<Section, number>; file: string }
  detailText?: string
  detailError?: string
  report?: { agentId: string; ok: boolean; at: number; summary?: string }
}

export interface HistorySummary {
  listId: string
  title: string
  source: ListSource
  total: number
  completed: number
  counts: Record<TaskStatus, number>
  archivedAt?: number
  archiveReason?: ArchiveReason
  planId?: string
  planRevision?: number
}

export interface ReadSummary {
  version: number
  stateKey: string
  listId: string | null
  title?: string
  goal?: string
  source?: ListSource
  planId?: string
  approvalId?: string
  planRevision?: number
  constraintsCount?: number
  counts?: Record<TaskStatus, number>
  progress?: {
    total: number
    pending: number
    in_progress: number
    blocked: number
    completed: number
    cancelled: number
  }
  items?: TaskSummary[]
  item?: TaskSummary
  detailText?: string
  detailError?: string
  historyCount: number
  history?: HistorySummary[]
  message?: string
}

export interface ReadOptions {
  id?: string
  detail?: boolean
  section?: Section
  includeHistory?: boolean
}

export interface DelegationView {
  waiting?: boolean
  task: Task
  listId: string
  goal: string
  constraints: string[]
  parents: Task[]
  blockedReason?: string
}
