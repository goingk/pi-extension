import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from '@earendil-works/pi-coding-agent'
import type { Role, Settings } from './contracts.ts'
import { builtins, extensionTool, mcpTool } from './runner-tools.ts'

const levels = new Set<Role['thinking']>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(field + ' must be an object')
  return value as Record<string, unknown>
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw Error(field + ' must be a boolean')
  return value
}

function parseRole(name: string, text: string): Role {
  const { frontmatter, body } = parseFrontmatter(text)
  const { description, tools, model, thinking, instructions = {} } = frontmatter
  if (!name.trim()) throw Error('Empty role filename')
  if (typeof description !== 'string' || !description.trim()) throw Error('Missing or invalid description')
  if (!body.trim()) throw Error('Missing role prompt')
  if (!Array.isArray(tools)) throw Error('tools must be a string array')
  for (const tool of tools) {
    if (typeof tool !== 'string' || !(builtins.has(tool) || extensionTool.test(tool) || mcpTool.test(tool)))
      throw Error('Invalid tool name ' + JSON.stringify(tool))
  }
  if (model !== undefined && (typeof model !== 'string' || !/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/.test(model)))
    throw Error('model must be provider/id')
  if (thinking !== undefined && !levels.has(thinking as Role['thinking']))
    throw Error('thinking must be one of ' + [...levels].join(', '))
  const { project = true, global = false } = object(instructions, 'instructions')
  return {
    name, description: description.trim(), prompt: body.trim(), tools: [...new Set<string>(tools)],
    model, thinking: thinking as Role['thinking'],
    instructions: { project: flag(project, 'instructions.project'), global: flag(global, 'instructions.global') },
  }
}

function roleFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.md$/i.test(entry.name))
    .map(entry => entry.name).sort()
}

export function readRoles(root: string): { roles: Role[]; errors: string[] } {
  const roles: Role[] = []
  const errors: string[] = []
  const files = new Map<string, string[]>()
  try {
    for (const file of roleFiles(root)) {
      const key = file.toLowerCase()
      files.set(key, [...(files.get(key) ?? []), file])
    }
  } catch (error) {
    return { roles, errors: [String(error)] }
  }
  if (!files.size) errors.push(root + ' has no role files (*.md)')
  for (const group of files.values()) {
    if (group.length > 1) {
      errors.push('Case-insensitive role conflict ' + group.join(', '))
      continue
    }
    const [file] = group
    try {
      roles.push(parseRole(file.slice(0, -3), readFileSync(join(root, file), 'utf8')))
    } catch (error) {
      errors.push(file + ' ' + String(error))
    }
  }
  return { roles, errors }
}

function limit(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw Error('settings.json concurrency.' + field + ' must be a positive integer')
  return value
}

function settings(raw: unknown): Settings {
  const { concurrency = {}, widget = false } = object(raw, 'settings.json')
  const { total = 4, roles = { Executor: 3, Reviewer: 1 } } = object(concurrency, 'settings.json concurrency')
  const names = new Set<string>()
  const entries = Object.entries(object(roles, 'settings.json concurrency.roles')).map(([name, count]) => {
    if (!name.trim() || names.has(name.toLowerCase())) throw Error('settings.json empty or duplicate role ' + name)
    names.add(name.toLowerCase())
    return [name, limit(count, 'roles.' + name)]
  })
  return {
    concurrency: { total: limit(total, 'total'), roles: Object.fromEntries(entries) },
    widget: flag(widget, 'settings.json widget'),
  }
}

function readDocument(root: string) {
  const path = join(root, 'settings.json')
  try {
    return object(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')), path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    if (error instanceof SyntaxError) throw Error(path + ' invalid JSON ' + error.message)
    throw error
  }
}

export function defaultSettings(): Settings {
  return settings({})
}

export function readSettings(root: string): Settings {
  return settings(readDocument(root))
}

export function writeSettings(root: string, value: Settings): void {
  const next = settings(value)
  const raw = readDocument(root)
  const concurrency = { ...object(raw.concurrency ?? {}, 'settings.json concurrency'), ...next.concurrency }
  const content = JSON.stringify({ ...raw, ...next, concurrency }, null, 2) + '\n'
  mkdirSync(root, { recursive: true })
  const temp = join(root, randomUUID() + '.tmp')
  try {
    writeFileSync(temp, content, { flag: 'wx' })
    renameSync(temp, join(root, 'settings.json'))
  } finally {
    rmSync(temp, { force: true })
  }
}

function seed(path: string, text: string) {
  try {
    writeFileSync(path, text, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

export function initConfig(root: string): void {
  mkdirSync(root, { recursive: true })
  const marker = join(root, '.initialized')
  if (existsSync(marker)) return
  const files = new Set(roleFiles(root).map(file => file.toLowerCase()))
  for (const file of ['Executor.md', 'Reviewer.md', 'Explorer.md']) {
    if (files.has(file.toLowerCase())) continue
    seed(join(root, file), readFileSync(new URL('../templates/' + file, import.meta.url), 'utf8'))
  }
  seed(join(root, 'settings.json'), JSON.stringify(defaultSettings(), null, 2) + '\n')
  seed(marker, '')
}
