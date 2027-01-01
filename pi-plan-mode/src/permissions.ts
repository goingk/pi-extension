import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { permissionRow, pickPermission } from './ui-permissions.ts'
import { agentHome } from './common/storage.ts'

type Rules = Record<string, boolean>
type Config = { tools: Rules; skills: Rules }
const builtins = ['read', 'ls', 'find', 'grep']
const fixed = ['plan_read', 'plan_write', 'plan_edit']
const file = () => join(agentHome(), 'pi-plan-mode.json')
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function load() {
  const path = file()
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  const data: unknown = raw !== undefined ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {}
  if (!record(data)) throw Error('pi-plan-mode.json 必须是对象')
  function rules(key: string, value: unknown): Rules {
    if (value === undefined) return {}
    if (
      !record(value) ||
      Object.entries(value).some(
        ([k, v]) =>
          !k.trim() ||
          k !== k.trim() ||
          /[\x00-\x1f]/.test(k) ||
          typeof v !== 'boolean' ||
          (key === 'tools' && (k === '*' || fixed.includes(k))),
      )
    )
      throw Error(key + ' 需要按名称设置 true / false，工具不支持通配符或固定项')
    return value as Rules
  }
  return { raw, data, config: { tools: rules('tools', data.tools), skills: rules('skills', data.skills) } }
}

function save(snapshot: ReturnType<typeof load>) {
  const path = file()
  if (load().raw !== snapshot.raw) throw Error('权限配置已变化，请重新打开 /plan settings')
  const tmp = path + '.' + randomUUID() + '.tmp'
  mkdirSync(agentHome(), { recursive: true })
  try {
    writeFileSync(tmp, JSON.stringify({ ...snapshot.data, ...snapshot.config }, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    renameSync(tmp, path)
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}

function enabled(rules: Rules, name: string, fallback: boolean) {
  return Object.hasOwn(rules, name) ? rules[name] : fallback
}

function key(cwd: string, path: string) {
  let p = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ').replace(/^@/, '')
  if (process.platform === 'win32' && !p.includes('\\'))
    p = p.replace(/^\/(?:(?:mnt|cygdrive)\/)?([a-z])(?:\/|$)/i, '$1:/')
  p = p.replace(/^~(?=[\\/]|$)/, homedir())
  if (p.startsWith('file://')) p = fileURLToPath(p)
  p = resolve(cwd, p)
  try {
    p = realpathSync.native(p)
  } catch {
    /* Compare unresolved names for missing files. */
  }
  return p
}

// Resolve on demand so a reload or a change of tools cannot reuse stale metadata.
export function toolSummaries(pi: ExtensionAPI) {
  const summaries = new Map<string, string>()
  pi.events?.emit?.('pi:tool-info:zh', {
    reply(data: unknown) {
      if (!record(data)) return
      for (const [name, value] of Object.entries(data)) {
        if (typeof value !== 'string' || !value.trim()) continue
        const prior = summaries.get(name)
        summaries.set(name, prior === undefined || prior === value.trim() ? value.trim() : '')
      }
    },
  })
  return summaries
}

export function permissions(pi: ExtensionAPI) {
  let config: Config = { tools: {}, skills: {} }
  let invalid = false
  let restricted = false
  let visible: string[] = []
  let deniedFiles = new Set<string>()

  function refresh(c: ExtensionContext, lock: boolean, active = lock, writable = lock) {
    visible = writable ? fixed : active ? ['plan_read'] : []
    restricted = lock
    if (!lock) return
    try {
      config = load().config
      invalid = false
    } catch (e: any) {
      if (!invalid && c.hasUI) c.ui.notify('规划权限配置无效，暂停可选工具与技能。' + e.message, 'error')
      invalid = true
    }
    deniedFiles = new Set(
      pi
        .getCommands()
        .filter((x) => x.source === 'skill' && !skill(x.name.slice(6)))
        .map((x) => key(c.cwd, x.sourceInfo.path)),
    )
  }
  function skill(name: string) {
    return !invalid && enabled(config.skills, name, config.skills['*'] ?? true)
  }
  function defaultTool(name: string) {
    if (!builtins.includes(name)) return false
    const registered = pi.getAllTools().find((t) => t.name === name)
    return registered?.sourceInfo.source === 'builtin' && registered.exposure !== 'hidden'
  }
  function tool(name: string) {
    if (fixed.includes(name)) return visible.includes(name)
    return !invalid && enabled(config.tools, name, defaultTool(name))
  }
  function investigation(name: string) {
    // Pi registers these built-ins even when they aren't active declarations.
    // A local factory must never recreate a host-excluded or replaced tool.
    return !invalid && defaultTool(name) && enabled(config.tools, name, true)
  }
  function denied(c: ExtensionContext, path: unknown) {
    if (typeof path !== 'string' || !deniedFiles.size) return false
    try {
      const target = key(c.cwd, path)
      return [...deniedFiles].some((f) => relative(target, f) === '')
    } catch {
      return true
    }
  }
  // Pi forwards one --glob to rg. Exclude skill entry files before matching or counting.
  function grepGlob(c: ExtensionContext, path: string, glob?: string) {
    if (!deniedFiles.size) return glob
    const root = key(c.cwd, path)
    const exclude: string[] = []
    for (const file of deniedFiles) {
      const name = relative(root, file).replaceAll('\\', '/')
      if (!name) throw Error('Skill access denied')
      if (isAbsolute(name) || name === '..' || name.startsWith('../')) continue
      if (glob) throw Error('Remove glob or narrow the search to exclude disabled skills')
      if (/[?*{},[\]\\]/.test(name)) throw Error('Narrow the search to exclude disabled skills')
      exclude.push(name)
    }
    if (!exclude.length) return glob
    return '!/' + (exclude.length === 1 ? exclude[0] : '{' + exclude.join(',') + '}')
  }

  async function settings(c: ExtensionContext) {
    if (!c.hasUI) return
    const snapshot = load()
    const draft = snapshot.config
    const groups = ['工具', '技能', '恢复默认', '保存', '取消']
    for (;;) {
      const choice = await c.ui.select('规划权限 · 用户级 · 仅规划期间生效', groups)
      if (!choice || choice === '取消') return
      if (choice === '保存') {
        save(snapshot)
        c.ui.notify('规划权限已保存', 'info')
        return
      }
      if (choice === '恢复默认') {
        draft.tools = {}
        draft.skills = {}
        continue
      }
      const tools = choice === '工具'
      const rules = tools ? draft.tools : draft.skills
      const entries = tools
        ? pi.getAllTools().filter((t) => t.exposure !== 'hidden')
        : pi.getCommands().filter((x) => x.source === 'skill')
      const info = new Map(entries.map((entry) => [tools ? entry.name : entry.name.slice(6), entry]))
      const summaries = tools ? toolSummaries(pi) : undefined
      const available = new Set(tools ? info.keys() : ['*', ...info.keys()])
      const names = [...new Set([...available, ...Object.keys(rules)])].filter(
        (n) => !tools || !fixed.includes(n),
      )
      let focus: string | undefined
      for (;;) {
        const rows = names.map((n) => {
          const base = tools ? defaultTool(n) : n === '*' || (rules['*'] ?? true)
          const entry = info.get(n)
          const summary = entry && entry.sourceInfo?.source !== 'builtin' && entries.filter((e) => e.name === n).length === 1
            ? summaries?.get(n) : undefined
          return permissionRow({ n, base, on: enabled(rules, n, base) }, entry, available.has(n), summary)
        })
        const row = await pickPermission(
          c,
          tools ? '规划工具 · 固定保留 plan_read、plan_write 和 plan_edit' : '规划技能 · 单项优先',
          rows,
          focus,
        )
        if (!row) break
        focus = row.n
        if (
          tools &&
          !row.on &&
          !row.base &&
          !(await c.ui.confirm(
            '允许 ' + row.n + '？',
            '额外工具可能写入文件、执行命令或启动有独立权限的子智能体。此更改对所有项目生效。',
          ))
        )
          continue
        if (row.on !== row.base) delete rules[row.n]
        else rules[row.n] = !row.on
      }
    }
  }
  return {
    refresh,
    settings,
    skill,
    tool,
    investigation,
    denied,
    grepGlob,
    extended: () => !invalid && Object.keys(config.tools).some((n) => config.tools[n] && !defaultTool(n)),
    hidden: (names: string[]) => names.filter((n) => (restricted || fixed.includes(n)) && !tool(n)),
    filterSkills(c: ExtensionContext, skills: { name: string; filePath: string }[]) {
      for (const s of skills) if (!skill(s.name)) deniedFiles.add(key(c.cwd, s.filePath))
    },
  }
}
export type Permissions = ReturnType<typeof permissions>
