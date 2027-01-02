import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import type { TaskView } from './contracts.ts'

export type State =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'paused'
  | 'interrupted'
  | 'blocked'
  | 'failed'
  | 'completed'
  | 'stopped'
export interface Round extends TaskView {
  state: State
  order: number
  version?: string
  notice?: 'pending' | 'sent' | 'read' | 'silent'
  messages: { id: string; text: string; state: 'queued' | 'sent' | 'delivered' | 'unused' }[]
}
export interface Task {
  id: string
  role: string
  task: string
  refs?: string[]
  refsOnly?: boolean
  effects?: Record<string, string>
  childFile?: string
  childId?: string
  rounds: Round[]
}
export const current = (task: Task) => task.rounds.at(-1)!
export const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))
const canon = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))
function validate(tasks: Task[]) {
  const ids = new Set<string>()
  for (const task of tasks) {
    if (
      !task.id ||
      ids.has(task.id) ||
      !task.role ||
      !task.task ||
      (task.refsOnly !== undefined && (task.refsOnly !== true || !task.refs?.length)) ||
      !task.rounds.length ||
      task.rounds.some(
        (r, i) =>
          r.id !== task.id ||
          r.role !== task.role ||
          r.run !== i + 1 ||
          !Number.isSafeInteger(r.order) ||
          !Array.isArray(r.messages) ||
          ![
            'queued',
            'running',
            'stopping',
            'paused',
            'interrupted',
            'blocked',
            'failed',
            'completed',
            'stopped',
          ].includes(r.state),
      )
    ) {
      throw new Error('Corrupt task records')
    }
    ids.add(task.id)
  }
}

// Publish an already written claim. A second owner cannot replace a live claim.
function claim(dir: string) {
  const lock = join(dir, 'owner.json')
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() })
  const tmp = join(dir, randomUUID() + '.claim')
  writeFileSync(tmp, owner, { flag: 'wx' })
  try {
    try {
      linkSync(tmp, lock)
    } catch (error: any) {
      if (error.code !== 'EEXIST') throw error
      const old = readFileSync(lock, 'utf8')
      const { pid, token } = JSON.parse(old)
      if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[\da-f-]{36}$/.test(token))
        throw new Error('Cannot verify task owner')
      try {
        process.kill(pid, 0)
        throw new Error('Parent session active in another window (PID ' + pid + ')')
      } catch (e: any) {
        if (e.code !== 'ESRCH') throw e
      }
      // Serialize attempts to reclaim the same dead owner.
      const guard = join(dir, token + '.reclaim')
      linkSync(tmp, guard)
      try {
        if (readFileSync(lock, 'utf8') !== old) throw new Error('Task owner changed. Reload required')
        renameSync(tmp, lock)
      } finally {
        rmSync(guard, { force: true })
      }
    }
  } finally {
    rmSync(tmp, { force: true })
  }
  return () => {
    if (existsSync(lock) && readFileSync(lock, 'utf8') === owner) rmSync(lock)
  }
}

export function openStore(root: string, parent: string, file?: string) {
  if (!/^[\w-]+$/.test(parent)) throw new Error('Invalid parent session ID')
  const dir = join(root, 'state', parent)
  const tasks: Task[] = []
  if (!file) return { tasks, dir, close() {}, save() {} }
  mkdirSync(dir, { recursive: true })
  const close = claim(dir)
  const path = join(dir, 'tasks.json')
  try {
    if (existsSync(path)) {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      if (
        data.schema !== 1 ||
        data.parent !== parent ||
        canon(data.file) !== canon(file) ||
        !Array.isArray(data.tasks)
      )
        throw new Error('Task index does not match parent session ' + path)
      validate(data.tasks)
      tasks.push(...data.tasks)
    }
  } catch (error) {
    close()
    throw error
  }
  return {
    tasks,
    dir,
    close,
    save() {
      const temp = path + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify({ schema: 1, parent, file, tasks }), { flag: 'wx', flush: true })
        renameSync(temp, path)
      } finally {
        rmSync(temp, { force: true })
      }
    },
  }
}
