import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import type { ExtensionAPI, ExtensionFactory, ToolInfo } from '@earendil-works/pi-coding-agent'
import type { RunnerOptions } from './contracts.ts'
import { mcpScope } from './mcp-scope.ts'

export const builtins = new Set(['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', 'powershell'])
export const extensionTool = /^ext:((?:@[\w.-]+\/)?[\w.][\w.-]*)\/([\w.][\w.-]*)$/
export const mcpTool = /^mcp__[\w.][\w.-]*?__[\w.][\w.-]*$/
const reserved = new Set(['spawn_agent', 'list_agents', 'wait_agent', 'stop_agent', 'resume_agent', 'followup_agent', 'send_message',
  'codemode', 'tool_search', 'list_mcp_resources', 'read_mcp_resource', 'list_mcp_resource_templates'])

function aliases(file: string) {
  const name = basename(file, extname(file))
  const names = new Set([name === 'index' ? basename(dirname(file)) : name])
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')).name
      if (typeof pkg === 'string') {
        names.add(pkg)
        names.add(pkg.split('/').at(-1)!)
      }
      break
    }
    if (dir === dirname(dir)) break
  }
  return names
}

function resolveExtension(opts: RunnerOptions, tool: ToolInfo, owner: string) {
  if (tool.sourceInfo.scope === 'project' && !opts.ctx.isProjectTrusted())
    throw Error('Untrusted project cannot load extension ' + owner)
  if (!isAbsolute(tool.sourceInfo.path)) throw Error('Unknown extension path ' + owner)
  const path = realpathSync.native(tool.sourceInfo.path)
  const names = aliases(path)
  if (names.has('pi-subagents') || !names.has(owner) || !statSync(path).isFile())
    throw Error('Extension source mismatch or recursive load ' + owner)
  return path
}

function sameSource(expected: string, actual: string) {
  if (expected === actual) return true
  return isAbsolute(expected) && isAbsolute(actual) && !relative(expected, realpathSync.native(actual))
}

export async function selectTools(opts: RunnerOptions) {
  const paths = new Set<string>()
  const expected = new Map<string, string>()
  const host = opts.pi.getAllTools()
  const mcp: ToolInfo[] = []
  if (opts.refsOnly && (!opts.currentWork || !opts.role.tools.includes('read')))
    throw Error('refsOnly requires assigned work and read access')
  for (const selector of opts.role.tools) {
    // Keep role extensions loaded for their policy hooks, even when their tools are disabled.
    if (opts.refsOnly && selector !== 'read' && !selector.startsWith('ext:')) continue
    if (builtins.has(selector)) {
      expected.set(selector, 'builtin:' + selector)
      continue
    }
    const ext = extensionTool.exec(selector)
    const name = ext ? ext[2] : selector
    if (builtins.has(name) || reserved.has(name) || expected.has(name) || (ext && name.startsWith('mcp__')))
      throw Error('Conflicting or restricted tool ' + selector)
    const matches = host.filter(t => t.name === name)
    if (matches.length !== 1 || matches[0].exposure === 'hidden')
      throw Error('Host tool unavailable or ambiguous ' + selector)
    const tool = matches[0]
    if (ext) {
      const path = resolveExtension(opts, tool, ext[1])
      paths.add(path)
      if (!opts.refsOnly) expected.set(name, path)
    } else if (mcpTool.test(name)) {
      mcp.push(tool)
    } else throw Error('Unknown tool ' + selector)
  }
  const scope = await mcpScope(opts, mcp, host)
  for (const [name, source] of scope.sources) expected.set(name, source)

  function check(name: string, tools: ToolInfo[]) {
    const source = expected.get(name)
    const tool = tools.find(t => t.name === name)
    if (!source || !tool || tool.exposure === 'hidden' || !sameSource(source, tool.sourceInfo.path))
      throw Error('Child tool missing or source mismatch ' + name)
  }
  const gate: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.on('tool_call', event => {
      try {
        check(event.toolName, pi.getAllTools())
      } catch (error) {
        return { block: true, reason: String(error) }
      }
    })
  }
  return {
    names: [...expected.keys()],
    exclude: mcp.length ? [] : ['mcp__*', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
    paths: [...paths],
    factories: [...scope.factories, gate],
    validate(tools: ToolInfo[]) {
      for (const name of expected.keys()) {
        // A server may still be connecting. Its exact name and source are checked at execution.
        if (!name.startsWith('mcp__') || tools.some(t => t.name === name)) check(name, tools)
      }
    },
  }
}
