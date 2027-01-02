import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Resolved } from './work-refs.ts'

export interface Role {
  name: string
  description: string
  prompt: string
  model?: string
  thinking?: ReturnType<ExtensionAPI['getThinkingLevel']>
  tools: string[]
  instructions: { project: boolean; global: boolean }
}
export interface RunnerOptions {
  role: Role
  cwd: string
  agentDir: string
  dir: string
  parentFile?: string
  childFile?: string
  childId?: string
  refsOnly?: boolean
  currentWork?: (ref: string) => Resolved | undefined
  pi: ExtensionAPI
  ctx: ExtensionContext
  signal: AbortSignal
  onTool?: (id: string, name: string, started: boolean) => void
  onDelivered?: (text: string) => void
  onActivity: (text: string) => void
}
export interface Runner {
  file?: string
  id: string
  model: string
  thinking: string
  run(prompt: string): Promise<string>
  steer(message: string): Promise<void>
  abort(): Promise<void>
  dispose(): Promise<void>
  hasMessage?(id: string): boolean
  pending(): string[]
}
export interface TaskView {
  id: string
  role: string
  task: string
  state: string
  run: number
  createdAt: number
  updatedAt: number
  startedAt?: number
  endedAt?: number
  activity?: string
  model?: string
  thinking?: string
  tools?: string[]
  refs?: string[]
  refsOnly?: boolean
  versions?: Record<string, string>
  offlineRefs?: string[]
  workWarning?: string
  result?: string
  error?: string
}
export interface Settings {
  concurrency: { total: number; roles: Record<string, number> }
  widget: boolean
}
export interface PanelAPI {
  list(): TaskView[]
  roles(): string[]
  settings(): Settings
  configure(settings: Settings): void
  send(id: string, message: string): Promise<unknown>
  stop(id: string): Promise<unknown>
  resume(id: string, message?: string): Promise<unknown>
}
