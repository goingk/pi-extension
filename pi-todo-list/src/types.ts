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

export type SourceReview = { ref: string; version: string } & (
  | { evidence: string; reason?: never }
  | { reason: string; evidence?: never }
)

export interface TaskEvidenceEntry {
  text: string
  /** 记录该验收证据时的待办清单版本号。 */
  version: number
  at: number
  /** 记录该验收证据时的任务修订号。 */
  taskVersion?: number
  reviews?: SourceReview[]
  /** 验收时关联工作项的内容指纹。 */
  versions?: Record<string, string>
}

export interface TaskEvidence extends TaskEvidenceEntry {
  /** 后续补充的证据；原证据及其验证版本保持不变。 */
  supplements?: TaskEvidenceEntry[]
}

export interface SourceBaseline {
  version: string
  detail?: DetailIndex
  constraintsHash: string
  inapplicable?: boolean
}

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
  /** 独立验收证据；修订后复验必填。 */
  evidence?: TaskEvidence
  /** 执行中被复制分叉后，等待新的执行者接手。 */
  takeover?: boolean
  /** 任务范围修订后需要重新验收。 */
  reverify?: boolean
  scopeRevision?: number
  baseline?: Record<string, SourceBaseline>
  /** 解除关联后保留原基线。null 表示已见但仍需复核，不能按首次关联处理。 */
  sourceHistory?: Record<string, SourceBaseline | null>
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

/** 旧版本地数据兼容字段；新流程不再自动导入或同步计划。 */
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
  /** 完成或补充验收证据。 */
  evidence?: string
  /** 本次实际验收的来源引用与内容指纹。 */
  reviews?: SourceReview[]
  verifiedVersions?: Record<string, string>
  /** update 仅断言本步的当前开放状态；旧 status 操作用此字段指定目标状态。 */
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
  warning?: string
}

export interface UpdateResult {
  ok: true
  version: number
  listId?: string
  applied: ChangeResult[]
  counts: Record<TaskStatus, number>
  total: number
  warnings?: string[]
}

export interface WorkRefSummary {
  revision?: number
  globalGoal?: string
  constraintsCount?: number
  changedSections?: Section[]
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
  versions: Record<string, string>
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
  blockReason?: string
  takeover?: boolean
  reverify?: boolean
  /** 本任务在待办来源中的稳定工作项引用。 */
  ref?: string
  /** 关联的外部工作项摘要、版本与分类索引。 */
  refs?: WorkRefSummary[]
  participants?: ParticipantSummary[]
  warnings?: string[]
  evidence?: {
    version: number
    at: number
    text?: string
    taskVersion?: number
    versions?: Record<string, string>
    reviews?: SourceReview[]
    supplements?: TaskEvidenceEntry[]
  }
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
  ref?: string
  workText?: string
  workBodyStart?: number
  workHeaderZh?: string
  detailText?: string
  detailError?: string
  warnings?: string[]
  historyCount: number
  history?: HistorySummary[]
  message?: string
}

export interface ReadOptions {
  id?: string
  detail?: boolean
  section?: Section
  /** 读取任务关联的外部工作项正文。 */
  ref?: string
  includeHistory?: boolean
}
