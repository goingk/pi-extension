import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  getPackageDir,
  type ExtensionContext,
  type LoadedMcpConfig,
  type ModelRuntime,
} from '@earendil-works/pi-coding-agent'

// Pi 1.12 exposes a registry facade to extensions, but createAgentSession needs
// its runtime to retain temporary credentials and dynamically registered providers.
export function sharedRuntime(registry: ExtensionContext['modelRegistry']): ModelRuntime {
  const runtime = Reflect.get(registry, 'runtime') as ModelRuntime | undefined
  if (typeof runtime?.getModel !== 'function' || typeof runtime.checkAuth !== 'function') {
    throw Error('Cannot share model runtime. Check Pi compatibility')
  }
  return runtime
}

// Use the host's own trust, override and credential checks before selecting
// individual servers. Never fall back to connecting every configured server.
export async function nativeConfig(input: {
  cwd: string
  agentDir: string
  projectTrusted: boolean
}): Promise<LoadedMcpConfig> {
  const url = pathToFileURL(join(getPackageDir(), 'dist', 'extensions', 'mcp', 'config.js'))
  const module = await import(url.href).catch((cause) => {
    throw Error('Cannot load Pi MCP config parser', { cause })
  })
  if (typeof module.loadMcpConfig !== 'function') throw Error('Pi does not support MCP server filtering')
  const config = module.loadMcpConfig(input)
  if (!Array.isArray(config?.servers)) throw Error('Incompatible Pi MCP configuration')
  return config
}
