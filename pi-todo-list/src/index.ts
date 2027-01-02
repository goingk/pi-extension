import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getCurrentTools } from '@earendil-works/pi-ai'
import { peekState, registerCopyHooks } from './common/storage.ts'
import { updatePanel } from './common/panel.ts'
import { registerSource } from './work-refs.ts'
import { errorZh } from './render.ts'
import { ensureTodo, refreshPanel, STATE_KEY, type TodoCtx } from './core.ts'
import type { TodoState } from './types.ts'
import { publishList } from './links.ts'
import { registerTools } from './tools.ts'
import { todoCommand } from './menu.ts'

const COMPLETIONS = ['show', 'add', 'done', 'history', 'archive', 'clear', 'menu', 'help']

// Omit verbatim echoes only while the corresponding call is still visible.
// Keep IDs, titles (including generated-ID mappings), version, progress and warnings.
function projectReceipts(pi: ExtensionAPI) {
  pi.on('context_with_system', ({ messages }) => {
    const calls = new Map<string, { name: string; args: Record<string, unknown> }>()
    let projected: typeof messages | undefined
    for (const [i, m] of messages.entries()) {
      if (m.role === 'assistant') {
        for (const part of m.content) {
          if (part.type === 'toolCall' && ['todo_create', 'todo_status', 'todo_edit'].includes(part.name))
            calls.set(part.id, { name: part.name, args: part.arguments })
        }
        continue
      }
      if (m.role !== 'toolResult' || m.isError || m.content.length !== 1 || m.content[0].type !== 'text') continue
      const call = calls.get(m.toolCallId)
      if (!call?.args || call.name !== m.toolName) continue
      calls.delete(m.toolCallId)
      const rows = call.name === 'todo_create' ? call.args.tasks : call.args.changes ?? [call.args]
      if (!Array.isArray(rows)) continue
      let receipt
      try { receipt = JSON.parse(m.content[0].text) } catch { continue }
      if (receipt?.ok !== true || !Array.isArray(receipt.applied) || receipt.applied.length !== rows.length) continue
      let changed = false
      for (const [j, row] of receipt.applied.entries()) {
        const input = rows[j]
        if (!row?.id || !input || (input.id ?? row.id) !== row.id || row.truncated) continue
        for (const key of ['goal', 'reason', 'evidence']) {
          if (typeof row[key] !== 'string' || input[key] !== row[key]) continue
          delete row[key]
          changed = true
        }
      }
      if (!changed) continue
      projected ??= messages.slice()
      projected[i] = { ...m, content: [{ ...m.content[0], text: JSON.stringify(receipt) }] }
    }
    if (projected) return { messages: projected }
  })
}

export default function todoExtension(pi: ExtensionAPI): void {
  // 复制分叉时恢复详情副本的通用钩子需要先注册，确保随后待办恢复时详情文件已经就绪。
  registerCopyHooks(pi, errorZh)
  registerSource(pi, 'todo')
  projectReceipts(pi)
  const available = registerTools(pi)
  // Only project declarations. Keep execution permissions and nested reads intact,
  // including the handoff lookup performed inside the first todo_create.
  const targeted = new Set(['todo_get', 'todo_edit', 'todo_status'])
  const keep = (tool: { name: string }) => !targeted.has(tool.name)
  pi.on('context_with_system', ({ messages }, ctx) => {
    if (peekState<TodoState>(ctx, STATE_KEY)?.active?.tasks?.length) return
    // Models may check feasibility before creating anything. Advertise the next
    // step without loading its schema or promising a permission the host denied.
    const allowed = new Set(getCurrentTools(messages).map(tool => tool.name))
    if (ctx.model && allowed.has('todo_create') && available('todo_create')) {
      let stable = false
      pi.events?.emit?.('pi:stable-tools', {
        sessionId: ctx.sessionManager.getSessionId(), provider: ctx.model.provider, model: ctx.model.id,
        enable: () => { stable = true },
      })
      if (stable) return
    }
    const next = [...targeted].filter(name => allowed.has(name) && available(name))
      .map(name => name === 'todo_status' ? 'todo_status (batch completion, prerequisites first)' : name)
    const hint = next.length ? ' After creation if allowed: ' + next.join(', ') + '.' : ''
    return { messages: messages.map(m => {
      if (m.role !== 'system' || (!m.toolsAdded && !m.toolsRemoved)) return m
      const { toolsAdded, toolsRemoved, ...rest } = m
      const added = toolsAdded?.filter(keep).map(tool => tool.name === 'todo_create' && hint
        ? { ...tool, description: tool.description + hint } : tool)
      const removed = toolsRemoved?.filter(keep)
      return { ...rest, ...(added?.length && { toolsAdded: added }), ...(removed?.length && { toolsRemoved: removed }) }
    }) }
  })
  pi.registerCommand('todo', {
    description: '待办清单：查看/添加/完成/历史/归档/清空 · /todo',
    getArgumentCompletions: (prefix: string) => {
      const p = String(prefix ?? '')
        .trim()
        .toLowerCase()
      const list = COMPLETIONS.filter((x) => x.startsWith(p))
      return list.length ? list.map((x) => ({ value: x, label: x })) : null
    },
    handler: async (args: string, ctx) => {
      try {
        await todoCommand(pi, ctx, args)
      } finally {
        try {
          refreshPanel(ctx as TodoCtx, ensureTodo(pi, ctx as TodoCtx))
        } catch {
          /* 面板刷新失败不影响命令结果 */
        }
      }
    },
  })
  const restore = (_event: unknown, ctx: ExtensionContext): void => {
    try {
      const state = ensureTodo(pi, ctx)
      if (state.active) publishList(pi, ctx, state.active)
      refreshPanel(ctx as TodoCtx, state)
    } catch {
      // 状态读取异常不应中断会话恢复；后续操作会再次校验。
    }
  }
  pi.on('session_start', restore)
  pi.on('session_tree', restore)
  pi.on('session_shutdown', (_event, ctx) => {
    try {
      if (ctx.hasUI && ctx.mode === 'tui') updatePanel(ctx, 'todo', [])
    } catch {
      /* 忽略面板清理异常 */
    }
  })
}
