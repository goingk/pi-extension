import { join } from 'node:path'
import {
  createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  type ExtensionAPI, type InlineExtension, type ToolInfo,
} from '@earendil-works/pi-coding-agent'
import type { RunnerOptions } from './contracts.ts'
import { nativeConfig } from './pi-compat.ts'

export async function mcpScope(
  opts: RunnerOptions, selected: ToolInfo[], host: ToolInfo[], load = nativeConfig,
) {
  const factories: InlineExtension[] = []
  const sources = new Map<string, string>()
  if (!selected.length) return { factories, sources }
  const names = new Set<string>()
  const bridges = new Set<string>()
  for (const tool of selected) {
    const server = /^mcp__(.+?)__(.+)$/.exec(tool.name)?.[1]
    if (!server || tool.sourceInfo.path !== 'builtin:mcp' || tool.exposure === 'hidden')
      throw Error('MCP tool disabled or unverified ' + tool.name)
    names.add(server)
    sources.set(tool.name, '<inline:child-mcp>')
    if (tool.exposure === 'codemode') bridges.add('codemode')
    if (tool.exposure === 'deferred') bridges.add('tool_search')
  }
  const loaded = await load({ cwd: opts.cwd, agentDir: opts.agentDir, projectTrusted: opts.ctx.isProjectTrusted() })
  const servers = loaded.servers.filter(server => names.has(server.name))
  for (const server of names) {
    if (!servers.some(s => s.name === server)) {
      const registered = opts.pi.getMcpServers().find(s => s.name === server)
      if (registered) servers.push({ name: server, source: registered.extensionPath, config: registered.config })
    }
    const matching = servers.filter(s => s.name === server)
    if (matching.length !== 1 || matching[0].config.enabled === false)
      throw Error('MCP server disabled or ambiguous ' + server)
  }
  for (const bridge of bridges) {
    const name = bridge === 'codemode' ? 'codemode' : 'tool-search'
    if (!host.some(t => t.name === bridge && t.sourceInfo.path === 'builtin:' + name && t.exposure !== 'hidden'))
      throw Error('Host has not authorized MCP bridge ' + bridge)
    if (bridge === 'codemode' && loaded.autoEnableCodemode === false && !opts.pi.getActiveTools().includes(bridge))
      throw Error('Host codemode disabled')
    const factory = bridge === 'codemode' ? createCodemodeExtension() : createToolSearchExtension()
    factories.push({ name: 'child-' + name, factory })
    sources.set(bridge, '<inline:child-' + name + '>')
  }
  const factory = createMcpExtension({
    loadConfig: () => ({ ...loaded, servers, errors: [] }),
    logPath: join(opts.agentDir, 'mcp.log'),
  })
  factories.push({
    name: 'child-mcp',
    factory: pi => {
      // The MCP extension also consults runtime registrations on every change.
      // Permitted registrations are already in the snapshot above.
      const scoped: ExtensionAPI = Object.create(pi)
      scoped.getMcpServers = () => []
      scoped.registerTool = tool => {
        if (sources.get(tool.name) === '<inline:child-mcp>') pi.registerTool(tool)
      }
      return factory(scoped)
    },
  })
  return { factories, sources }
}
