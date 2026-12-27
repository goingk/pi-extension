import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type { Role } from './contracts.ts'

function missing(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Resolve symlinks even when the last part of a new file's path does not exist yet. */
export function physicalPath(path: string): string {
  let cursor = resolve(path)
  for (;;) {
    try {
      return resolve(realpathSync.native(cursor), relative(cursor, resolve(path)))
    } catch (err) {
      if (!missing(err) || cursor === dirname(cursor)) throw err
      cursor = dirname(cursor)
    }
  }
}

export function within(root: string, path: string) {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

function gitRoot(cwd: string) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir
    if (dir === dirname(dir)) return cwd
  }
}

function target(cwd: string, path: string) {
  if (path.startsWith('file://')) return fileURLToPath(path)
  if (path === '~' || /^~[\\/]/.test(path)) return resolve(homedir(), path.slice(2))
  return resolve(cwd, path)
}

type Rule = { path: string; content: string }

/** Each runner owns its own observed directories and model-visible rule versions. */
export function createRules(cwd: string, agentDir: string, policy: Role['instructions']) {
  const base = physicalPath(cwd)
  const root = policy.project ? gitRoot(base) : base
  const global = join(physicalPath(agentDir), 'AGENTS.md')
  const visited = new Set<string>()
  const known = new Map<string, string>()
  const active = new Map<string, Rule>()

  function read(path: string, project: boolean) {
    try {
      const actual = realpathSync.native(path)
      if (project && (!within(root, actual) || (!policy.global && !relative(global, actual)))) return
      return { path, content: readFileSync(actual, 'utf8').replace(/^\uFEFF/, '') }
    } catch (err) {
      if (!missing(err)) throw err
    }
  }

  function applicable(directory: string): Rule[] {
    if (!policy.project || !within(root, directory)) return []
    const dirs: string[] = []
    for (let dir = directory; ; dir = dirname(dir)) {
      dirs.unshift(dir)
      if (!relative(root, dir)) break
    }
    return dirs.flatMap(dir => read(join(dir, 'AGENTS.md'), true) ?? [])
  }

  const first = [...(policy.global ? [read(global, false)] : []), ...applicable(base)]
  const initial = first.filter((rule): rule is Rule => {
    if (!rule || known.has(rule.path)) return false
    known.set(rule.path, rule.content)
    return true
  })

  function inspect(tool: string, raw: string) {
    if (!policy.project || !['read', 'grep', 'find', 'ls', 'write', 'edit'].includes(tool)) return
    const dest = physicalPath(target(cwd, raw))
    if (!within(root, dest)) return
    let dir = dirname(dest)
    if (tool === 'ls' || tool === 'find' || (tool === 'grep' && statSync(dest, { throwIfNoEntry: false })?.isDirectory())) {
      dir = dest
    }
    visited.add(dir)
    const unseen: string[] = []
    for (const rule of applicable(dir)) {
      if (known.get(rule.path) !== rule.content) unseen.push(rule.path)
    }
    if (unseen.length && (tool === 'write' || tool === 'edit')) {
      return { block: true, reason: 'Write blocked pending new directory rules for ' + unseen.join(', ') }
    }
  }

  // Do not mark a rule as delivered from tool_call. Pi prepares every call in a
  // parallel batch before any of their results reach the model.
  function nextRequest() {
    for (const dir of visited) {
      for (const rule of applicable(dir)) {
        if (known.get(rule.path) !== rule.content) active.set(rule.path, rule)
        known.set(rule.path, rule.content)
      }
    }
    for (const path of active.keys()) {
      if (!existsSync(path)) {
        active.delete(path)
        known.delete(path)
      }
    }
    return [...active.values()]
  }

  const extension: ExtensionFactory = pi => {
    pi.on('tool_call', event => {
      const path = 'path' in event.input ? event.input.path : undefined
      if (typeof path === 'string') return inspect(event.toolName, path)
    })
    pi.on('context', event => {
      const files = nextRequest()
      if (!files.length) return
      const content = files.map(file => 'Directory rules for this subtree from ' + file.path + '\n' + file.content).join('\n\n')
      event.messages.push({ role: 'custom', customType: 'subagent.rules', display: false, content, timestamp: Date.now() })
    })
  }
  return { initial, extension, inspect, nextRequest }
}
