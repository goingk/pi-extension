import { Type as T } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { applyChanges, readTodo, type TodoCtx } from './core.ts'
import { renderReadText, renderUpdateText } from './render.ts'
import type { Section, UpdateInput } from './types.ts'

const optional = T.Optional
const sectionSchema = T.Union([T.Literal('constraints'), T.Literal('suggestions'), T.Literal('acceptance')])
const opSchema = T.Union([
  T.Literal('add'),
  T.Literal('update'),
  T.Literal('complete'),
  T.Literal('start'),
  T.Literal('block'),
  T.Literal('unblock'),
  T.Literal('cancel'),
  T.Literal('reopen'),
  T.Literal('assign'),
  T.Literal('unassign'),
  T.Literal('remove'),
  T.Literal('status'),
  T.Literal('archive'),
  T.Literal('clear'),
  T.Literal('restore'),
])
const detailItemSchema = T.Object({
  id: optional(T.String()),
  text: optional(T.String()),
  ref: optional(T.String()),
})
const itemsSchema = optional(T.Array(T.Union([T.String(), detailItemSchema])))
const detailInputSchema = T.Object({
  constraints: itemsSchema,
  suggestions: itemsSchema,
  acceptance: itemsSchema,
})
const patchSchema = T.Object({
  op: T.Union([T.Literal('add'), T.Literal('remove'), T.Literal('replace'), T.Literal('move')]),
  section: sectionSchema,
  id: optional(T.String()),
  text: optional(T.String()),
  ref: optional(T.String()),
  to: optional(sectionSchema),
})
const statusSchema = T.Union([
  T.Literal('pending'),
  T.Literal('in_progress'),
  T.Literal('blocked'),
  T.Literal('completed'),
  T.Literal('cancelled'),
])
const changeSchema = T.Object({
  op: opSchema,
  id: optional(T.String({ description: '任务编号' })),
  title: optional(T.String({ description: '任务标题（add/update）' })),
  goal: optional(T.String({ description: '任务目标（add/update，空串清除）' })),
  parentId: optional(T.Union([T.String(), T.Null()], { description: '上级任务编号；null 表示根任务' })),
  dependsOn: optional(T.Array(T.String(), { description: '依赖任务编号列表' })),
  detail: optional(detailInputSchema),
  detailPatch: optional(T.Array(patchSchema)),
  agentId: optional(
    T.Union([T.String(), T.Null()], { description: 'assign 执行者标识；空串或 null 解除分派' }),
  ),
  reason: optional(T.String({ description: 'block 阻塞原因' })),
  evidence: optional(T.String({ description: '完成已批准任务必填的独立验收证据' })),
  status: optional(statusSchema),
  listId: optional(T.String({ description: 'restore 使用的历史清单编号' })),
})

const readParams = T.Object({
  id: optional(T.String({ description: '只读取单个任务摘要；配合 detail/section 读取该任务详情正文' })),
  detail: optional(T.Boolean({ description: 'true 时从本地详情文件读取正文；默认仅返回索引与分类数量' })),
  section: optional(sectionSchema),
  includeHistory: optional(T.Boolean({ description: '包含历史清单摘要' })),
})

const updateParams = T.Object({
  version: optional(
    T.Integer({
      description: '读取待办时的版本号；update/remove/archive/clear/restore 必填，修订后完成待复验任务也必填',
    }),
  ),
  changes: T.Array(changeSchema, { description: '按顺序原子执行的待办变更；任一项校验失败则整批不保存' }),
})

export function registerTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'todo_read',
    label: '读取待办',
    exposure: 'direct',
    description:
      '读取当前待办清单摘要、进度、版本与详情索引；默认不返回详情正文。传 id + detail:true 或 section 时从本地详情文件读取正文；includeHistory 查看历史清单。',
    parameters: readParams,
    async execute(_callId, args: any, _signal, _onUpdate, ctx) {
      const result = readTodo(pi, ctx as TodoCtx, {
        id: args.id,
        detail: args.detail === true,
        section: args.section as Section | undefined,
        includeHistory: args.includeHistory === true,
      })
      return { content: [{ type: 'text' as const, text: renderReadText(result) }], details: result }
    },
  })
  pi.registerTool({
    name: 'todo_update',
    label: '更新待办',
    exposure: 'direct',
    executionMode: 'sequential',
    description:
      '批量更新待办清单：add 创建（可在 parentId 下增补子任务，允许独立任务）、update 局部修改（需 version）、complete/start/block/unblock/cancel/reopen 跟踪状态、assign 分派执行者、remove 移除手动任务、archive/clear/restore 管理清单。已批准计划任务只能跟踪状态；完成已批准任务必须提供 evidence，修订后待复验任务须携当前 version 与新证据。修改已有任务时旧 version 会被拒绝。',
    parameters: updateParams,
    async execute(_callId, args: any, _signal, _onUpdate, ctx) {
      const result = applyChanges(
        pi,
        ctx as TodoCtx,
        { version: args.version, changes: args.changes } as UpdateInput,
      )
      return { content: [{ type: 'text' as const, text: renderUpdateText(result) }], details: result }
    },
  })
}
