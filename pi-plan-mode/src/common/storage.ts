import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function agentHome() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  return resolve(dir.replace(/^~(?=[\\/]|$)/, homedir()))
}

type Ctx = Pick<ExtensionContext, 'sessionManager'>

export function saveState<T>(pi: ExtensionAPI, ctx: Ctx, key: string, data: T) {
  pi.appendEntry(key, { pw: 1, owner: ctx.sessionManager.getSessionId(), value: structuredClone(data) })
}

export function loadState<T>(ctx: Ctx, key: string): T | undefined {
  const entries = ctx.sessionManager.getBranch()
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.type !== 'custom' || e.customType !== key) continue
    const x = e.data as { pw?: number; value?: T }
    if (x?.pw === 1) return structuredClone(x.value)
  }
}
