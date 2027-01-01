import type { DetailIndex, Section, TaskSpec } from './common/storage.ts'

export type { DetailIndex, Section, TaskSpec }

export const STATUSES = ['pending', 'in_progress', 'blocked', 'completed', 'cancelled'] as const
export type TaskStatus = (typeof STATUSES)[number]

export interface TaskReport {
  agentId: string
  ok: boolean
  summary: string
  at: number
}

/** Only historical results carry review notes. New completions store text and time. */
type LegacyReview = { ref: string; evidence?: string; reason?: string }
export interface TaskEvidence {
  text: string
  at: number
  reviews?: LegacyReview[]
  supplements?: { text: string; reviews?: LegacyReview[] }[]
}

export interface Task extends TaskSpec {
  status: TaskStatus
  agentId?: string
  createdAt?: number
  updatedAt?: number
  completedAt?: number
  blockReason?: string
  report?: TaskReport
  /** 可选的完成结果。 */
  evidence?: TaskEvidence
  /** 执行中被复制分叉后，等待新的执行者接手。 */
  takeover?: boolean
  /** 关联时的来源内容指纹，含间接来源。 */
  baseline?: Record<string, string>
  /** 显式关联的外部工作项引用。 */
  refs?: string[]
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
  source: ListSource
  createdAt: number
  updatedAt: number
  archivedAt?: number
  archiveReason?: ArchiveReason
}

export interface TodoState {
  schema: 1
  ownerSessionId: string
  version: number
  active?: TodoList
  history: TodoList[]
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
  'remove',
  'pending',
  'status',
  'archive',
  'clear',
  'restore',
] as const
export type ChangeOp = (typeof CHANGE_OPS)[number]

export type DetailInput = Partial<Record<Section, string[]>>
export type Patch =
  | { op: 'add'; section: Section; text: string }
  | { op: 'replace'; section: Section; id: string; text: string }
  | { op: 'remove'; section: Section; id: string }
  | { op: 'move'; section: Section; id: string; to: Section }

export interface TaskChange {
  op: ChangeOp | string
  id?: string
  title?: string
  /** Omit to preserve an existing goal. Only the empty string clears it. */
  goal?: string
  parentId?: string | null
  dependsOn?: string[]
  refs?: string[]
  detail?: DetailInput
  detailPatch?: Patch[]
  reason?: string
  /** 可选的完成结果。 */
  evidence?: string
  /** update 仅断言本步的当前开放状态；旧 status 操作用此字段指定目标状态。 */
  status?: TaskStatus | string
  listId?: string
}

export interface UpdateInput {
  version?: number
  changes: TaskChange[]
}

export interface ChangeResult {
  selfRef?: string
  title?: string
  goal?: string
  parentId?: string | null
  dependsOn?: string[]
  refs?: string[]
  reason?: string
  detailItemIds?: string[]
  op: string
  id?: string
  status?: string
  listId?: string
  result?: 'added' | 'updated' | 'unchanged' | 'removed' | 'archived' | 'cleared' | 'restored'
  warning?: string
}

export interface UpdateResult {
  ok: true
  version: number
  listId?: string
  applied: ChangeResult[]
  /** Reopened in this batch and still carrying a prior result. */
  reopenedWithEvidence?: string[]
  counts: Record<TaskStatus, number>
  total: number
  warnings?: string[]
}

export interface WorkRefSummary {
  indirect?: boolean
  globalGoal?: string
  constraintsCount?: number
  changed?: boolean
  ref: string
  id?: string
  title?: string
  goal?: string
  version?: string
  offline?: boolean
  counts?: Record<Section, number>
  refs?: string[]
  error?: string
}

export interface ParticipantSummary {
  id: string
  run: number
  role: string
  state: string
}

export interface TaskSummary {
  id: string
  title: string
  status: TaskStatus
  statusLabel: string
  dependsOn: string[]
  parentId?: string
  parents?: Pick<TaskSummary, 'id' | 'detail' | 'status'>[]
  goal?: string
  blockReason?: string
  takeover?: boolean
  /** 本任务在待办来源中的稳定工作项引用。 */
  ref?: string
  /** 关联的外部工作项摘要、版本与分类索引。 */
  refs?: WorkRefSummary[]
  participants?: ParticipantSummary[]
  warnings?: string[]
  evidence?: Omit<TaskEvidence, 'text'> & { text?: string }
  detail?: { hash: string; counts: Record<Section, number>; file: string }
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
}

export interface ReadSummary {
  version: number
  stateKey: string
  listId: string | null
  title?: string
  goal?: string
  source?: ListSource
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
  ref?: string
  sourceInfo?: Pick<WorkRefSummary, 'id' | 'title' | 'goal' | 'globalGoal'>
  workText?: string
  workBodyStart?: number
  workHeaderZh?: string
  detailText?: string
  detailError?: string
  warnings?: string[]
  historyCount: number
  message?: string
}

export interface ReadOptions {
  id?: string
  detail?: boolean
  section?: Section
  /** 读取任务关联的外部工作项正文。 */
  ref?: string
}
