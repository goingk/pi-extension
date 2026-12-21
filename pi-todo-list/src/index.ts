import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { registerCopyHooks, type Approved } from './common/storage.ts'
import { updatePanel } from './common/panel.ts'
import { registerDelegation } from './delegate.ts'
import {
  bindTask,
  ensureTodo,
  getDelegation,
  importApproved,
  refreshPanel,
  reportTask,
  restoreAssignments,
  type TodoCtx,
} from './core.ts'
import { registerTools } from './tools.ts'
import { todoCommand } from './menu.ts'

const COMPLETIONS = ['show', 'add', 'done', 'import', 'history', 'archive', 'clear', 'menu', 'help']

export default function todoExtension(pi: ExtensionAPI): void {
  // 复制分叉时恢复详情副本的通用钩子需要先注册，确保随后待办恢复时详情文件已经就绪。
  registerCopyHooks(pi)
  const stale = registerDelegation(pi, {
    get: (ctx: ExtensionContext, id: string) => getDelegation(pi, ctx as TodoCtx, id),
    bind: (ctx: ExtensionContext, id: string, agentId: string | null | undefined) =>
      bindTask(pi, ctx as TodoCtx, id, agentId),
    report: (ctx: ExtensionContext, id: string, agentId: string, ok: boolean, summary: string) =>
      reportTask(pi, ctx as TodoCtx, id, agentId, ok, summary),
  })
  registerTools(pi)
  pi.registerCommand('todo', {
    description: '待办清单：查看/添加/完成/导入已批准计划/历史/归档/清空 · /todo',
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
      const state = restoreAssignments(pi, ctx, stale)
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
  pi.events.on('pw:todo:probe', (req: any) => {
    try {
      req?.accept?.({
        version: 1,
        importPlan: (ctx: ExtensionContext, approved: Approved) =>
          importApproved(pi, ctx as TodoCtx, approved),
      })
    } catch {
      // 探测请求方已退出时忽略。
    }
  })
}
