import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { detailPath, labels, readDetail, sections, type Section } from './common/storage.ts'
import { applyChanges, ensureTodo, listHistory, refreshPanel, type TodoCtx } from './core.ts'
import { detailCountsText, progressStats, safeText, taskStatusLabel, treeEntries } from './render.ts'
import type { ChangeResult, TaskChange } from './types.ts'

const BACK = '返回'

function notify(ctx: ExtensionContext, text: string, level: 'info' | 'warning' | 'error' = 'info'): void {
  if (ctx.hasUI && ctx.ui) ctx.ui.notify(text.slice(0, 800), level)
}

function fail(ctx: ExtensionContext, err: any): void {
  notify(ctx, String(err?.message || err), 'error')
}

async function safeRun(ctx: ExtensionContext, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (e) {
    fail(ctx, e)
  }
}

async function prompt(
  ctx: ExtensionContext,
  title: string,
  placeholder?: string,
): Promise<string | undefined> {
  const v = await ctx.ui.input(title, placeholder)
  return v === undefined || v === null ? undefined : v.trim()
}

function mutate(pi: ExtensionAPI, ctx: ExtensionContext, changes: TaskChange[]) {
  const state = ensureTodo(pi, ctx as TodoCtx)
  const result = applyChanges(pi, ctx as TodoCtx, { version: state.version, changes })
  return result
}

function notifyUpdate(ctx: ExtensionContext, result: ReturnType<typeof mutate>): void {
  notify(ctx, `已更新待办 · 版本 v${result.version} · 完成 ${result.counts.completed}/${result.total}`)
}

export async function todoCommand(pi: ExtensionAPI, ctx: ExtensionContext, raw: string): Promise<void> {
  const text = String(raw ?? '').trim()
  const m = text.match(/^(\S+)\s*([\s\S]*)$/)
  const sub = (m?.[1] ?? '').toLowerCase()
  const rest = (m?.[2] ?? '').trim()
  try {
    if (!ctx.hasUI) {
      if (!sub || sub === 'show') {
        notify(ctx, '请使用 todo_read 查看待办清单。')
        return
      }
      if (sub === 'add' || sub === 'done') {
        const state = ensureTodo(pi, ctx as TodoCtx)
        if (sub === 'add') {
          if (!rest) throw Error('用法：/todo add 任务标题')
          const r = applyChanges(pi, ctx as TodoCtx, {
            version: state.version,
            changes: [{ op: 'add', title: rest }],
          })
          notify(ctx, '已添加任务 ' + (r.applied[0]?.id ?? ''))
        } else {
          if (!rest) throw Error('用法：/todo done 任务编号')
          const r = applyChanges(pi, ctx as TodoCtx, {
            version: state.version,
            changes: [{ op: 'complete', id: rest }],
          })
          notify(ctx, '已更新待办（v' + r.version + '）')
        }
        return
      }
      notify(ctx, '当前无交互界面；可用 /todo add <标题>、/todo done <编号> 或 todo_* 工具。', 'warning')
      return
    }
    switch (sub) {
      case '':
      case 'menu':
        return await mainMenu(pi, ctx)
      case 'show':
        return await showView(pi, ctx)
      case 'add':
        return await addFlow(pi, ctx, rest)
      case 'done':
        return await doneFlow(pi, ctx, rest)
      case 'import':
        return await importFlow(pi, ctx)
      case 'history':
        return await historyFlow(pi, ctx)
      case 'archive':
        return await archiveFlow(pi, ctx)
      case 'clear':
        return await clearFlow(pi, ctx)
      case 'help':
        notify(ctx, '用法：/todo [show|add [标题]|done [编号]|import|history|archive|clear]')
        return
      default:
        notify(ctx, '未知子命令：' + safeText(sub, 20), 'warning')
        return await mainMenu(pi, ctx)
    }
  } catch (e) {
    fail(ctx, e)
  }
}

async function mainMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  for (;;) {
    const state = ensureTodo(pi, ctx as TodoCtx)
    const list = state.active
    const summary = list
      ? `当前：${safeText(list.title, 30)} · 完成 ${progressStats(list.tasks).completed}/${list.tasks.length} · v${state.version}`
      : '当前没有活动清单'
    const items: { label: string; run: () => Promise<void> }[] = [
      { label: '查看清单与任务', run: () => showView(pi, ctx) },
      { label: '添加任务', run: () => addFlow(pi, ctx, '') },
      { label: '完成任务', run: () => doneFlow(pi, ctx, '') },
      { label: '导入已批准计划', run: () => importFlow(pi, ctx) },
      { label: '历史清单（可恢复）', run: () => historyFlow(pi, ctx) },
      { label: '归档当前清单', run: () => archiveFlow(pi, ctx) },
      { label: '清空当前清单', run: () => clearFlow(pi, ctx) },
      {
        label: '刷新面板',
        run: async () => {
          refreshPanel(ctx as TodoCtx, ensureTodo(pi, ctx as TodoCtx))
          notify(ctx, '面板已刷新')
        },
      },
      { label: BACK, run: async () => {} },
    ]
    const sel = await ctx.ui.select(
      `待办菜单 · ${summary}`,
      items.map((i) => i.label),
    )
    if (!sel || sel === BACK) return
    const item = items.find((i) => i.label === sel)
    if (!item) return
    await safeRun(ctx, item.run)
    if (sel === '导入已批准计划') return
  }
}

async function showView(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  let fold = true
  for (;;) {
    const state = ensureTodo(pi, ctx as TodoCtx)
    const list = state.active
    if (!list) {
      notify(ctx, '当前没有待办清单。可用 /todo add 添加任务，或 /todo import 导入已批准计划。')
      return
    }
    const stats = progressStats(list.tasks)
    const entries = treeEntries(list.tasks, { fold })
    const foldLabel = fold ? '展开已折叠的已完成子树' : '折叠已完成的任务子树'
    const opts = [foldLabel, ...entries.map((e) => '  ' + e.text), BACK]
    const header = `待办 · ${safeText(list.title, 40)} · v${state.version} · 完成 ${stats.completed}/${stats.total} (${stats.percent}%) · 执行中 ${stats.in_progress} · 待办 ${stats.pending} · 阻塞 ${stats.blocked}`
    const sel = await ctx.ui.select(header, opts)
    if (!sel || sel === BACK) return
    if (sel === foldLabel) {
      fold = !fold
      continue
    }
    const entry = entries[opts.indexOf(sel) - 1]
    if (!entry?.id) return
    const id = entry.id
    await safeRun(ctx, () => taskMenu(pi, ctx, id))
  }
}

async function taskMenu(pi: ExtensionAPI, ctx: ExtensionContext, id: string): Promise<void> {
  for (;;) {
    const state = ensureTodo(pi, ctx as TodoCtx)
    const list = state.active
    const task = list?.tasks.find((t) => t.id === id)
    if (!list || !task) {
      notify(ctx, '任务已不存在', 'warning')
      return
    }
    const terminal = ['completed', 'cancelled'].includes(task.status)
    const opts: { label: string; run: () => Promise<void> }[] = []
    const add = (label: string, run: () => Promise<void>) => opts.push({ label, run })
    add('查看任务详情（本地读取）', () => viewDetail(pi, ctx, id))
    if (task.parentId)
      add('查看父任务 ' + task.parentId + ' 的详情', () => viewDetail(pi, ctx, task.parentId!))
    if (task.status === 'pending' || task.status === 'blocked')
      add('开始执行', async () => {
        notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'start', id }]))
      })
    if (!terminal) add('完成任务（需验收）', () => completeViaMenu(pi, ctx, id))
    if (!terminal)
      add('登记执行者编号', async () => {
        const aid = await prompt(ctx, '分派执行者', '输入执行者标识（留空取消）')
        if (aid) notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'assign', id, agentId: aid }]))
      })
    if (task.agentId && !terminal)
      add('解除分派（标记待接手）', async () => {
        notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'unassign', id }]))
      })
    if (task.status === 'blocked')
      add('解除阻塞', async () => {
        notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'unblock', id }]))
      })
    else if (!terminal)
      add('标记阻塞', async () => {
        const reason = await prompt(ctx, '阻塞原因', '可选，简要说明')
        if (reason !== undefined) notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'block', id, reason }]))
      })
    if (!terminal && !task.approved)
      add('取消任务', async () => {
        const ok = await ctx.ui.confirm(
          '取消任务',
          '确定取消 ' + safeText(task.id, 40) + '？如有未完成子任务需先处理。',
        )
        if (ok) notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'cancel', id }]))
      })
    if (terminal)
      add('重新打开任务', async () => {
        notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'reopen', id }]))
      })
    if (!terminal)
      add('添加子任务', async () => {
        const title = await prompt(ctx, '子任务标题', '输入子任务标题（留空取消）')
        if (!title) return
        const r = mutate(pi, ctx, [{ op: 'add', parentId: id, title }])
        const added = r.applied.find((a) => a.op === 'add')
        notify(ctx, '已添加子任务 ' + (added?.id ?? ''))
      })
    if (task.approved) {
      opts.push({
        label: '（已批准任务：仅可跟踪状态与增补子任务，改目标/依赖需修订计划）',
        run: async () => {},
      })
    } else if (!terminal) {
      add('编辑标题 / 目标 / 依赖（手动任务）', () => editManual(pi, ctx, id))
      add('追加详情条目（手动任务）', () => appendDetail(pi, ctx, id))
    }
    if (!task.approved && !terminal && !task.agentId)
      add('移除手动任务', async () => {
        const ok = await ctx.ui.confirm('移除任务', '确定移除 ' + safeText(task.id, 40) + '？')
        if (ok) notifyUpdate(ctx, mutate(pi, ctx, [{ op: 'remove', id }]))
      })
    add(BACK, async () => {})
    const header = `任务 ${safeText(task.id, 40)} · ${safeText(task.title, 60)} · ${taskStatusLabel(task)}${task.agentId ? ' @' + safeText(task.agentId, 32) : ''}`
    const sel = await ctx.ui.select(
      header,
      opts.map((o) => o.label),
    )
    if (!sel || sel === BACK) return
    const action = opts.find((o) => o.label === sel)
    if (action) await safeRun(ctx, action.run)
  }
}

async function completeViaMenu(pi: ExtensionAPI, ctx: ExtensionContext, id: string): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  const task = state.active?.tasks.find((t) => t.id === id)
  if (!task) return
  let evidence: string | undefined
  if (task.approved || task.reverify) {
    evidence = await prompt(ctx, '独立验收证据（必填）', '写明已验证的结果与依据（留空取消）')
    if (!evidence) {
      notify(ctx, '完成已批准任务必须填写独立验收证据。', 'warning')
      return
    }
  }
  const r = applyChanges(pi, ctx, {
    version: state.version,
    changes: [{ op: 'complete', id, ...(evidence ? { evidence } : {}) }],
  })
  notifyUpdate(ctx, r)
}

async function viewDetail(pi: ExtensionAPI, ctx: ExtensionContext, id: string): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  const task = state.active?.tasks.find((t) => t.id === id)
  if (!task) return
  if (!task.detail) {
    notify(ctx, '任务 ' + safeText(id, 40) + ' 暂无详情索引')
    return
  }
  const d = task.detail
  const file = detailPath(ctx as TodoCtx, d)
  const indexLine = `详情 v${d.revision} · ${detailCountsText(d.counts)} · 文件 ${safeText(file, 200)}`
  const opts = [
    '折叠查看（仅索引与数量）',
    ...sections.map((k) => labels[k] + '（' + d.counts[k] + '）'),
    '全部详情',
    BACK,
  ]
  const sel = await ctx.ui.select(
    `任务 ${safeText(task.id, 40)} 详情 · v${d.revision} · ${detailCountsText(d.counts)}`,
    opts,
  )
  if (!sel || sel === BACK) return
  if (sel === opts[0]) {
    await ctx.ui.select('详情索引（折叠）', [indexLine, BACK])
    return
  }
  let section: Section | undefined
  const idx = opts.indexOf(sel)
  if (idx >= 1 && idx <= sections.length) section = sections[idx - 1]
  let text: string
  try {
    text = readDetail(ctx as TodoCtx, d, section)
  } catch (e: any) {
    notify(ctx, '详情读取失败：' + String(e?.message || e), 'error')
    return
  }
  const lines = text.split('\n').flatMap((line) => safeText(line, 32768).match(/.{1,34}/gu) ?? [])
  let page = 0
  const pages = Math.max(1, Math.ceil(lines.length / 24))
  for (;;) {
    const options = [
      ...(page > 0 ? ['上一页'] : []),
      ...lines.slice(page * 24, (page + 1) * 24).map((l) => '  ' + l),
      ...(page + 1 < pages ? ['下一页'] : []),
      BACK,
    ]
    const selected = await ctx.ui.select(
      `任务 ${safeText(task.id, 40)} · ${section ? labels[section] : '全部详情'} · v${d.revision} · ${page + 1}/${pages}`,
      options,
    )
    if (selected === '上一页' && page > 0) page--
    else if (selected === '下一页' && page + 1 < pages) page++
    else return
  }
}

async function editManual(pi: ExtensionAPI, ctx: ExtensionContext, id: string): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  const task = state.active?.tasks.find((t) => t.id === id)
  if (!task || task.approved) return
  const title = await prompt(ctx, `编辑标题（当前：${safeText(task.title, 60)}）`, '留空保持不变')
  const goal = await prompt(
    ctx,
    `编辑目标（当前：${safeText(task.goal ?? '无', 80)}）`,
    '留空保持不变；输入 - 清除目标',
  )
  const deps = await prompt(
    ctx,
    `编辑依赖（当前：${task.dependsOn.join(', ') || '无'}）`,
    '留空保持不变；输入 - 清空；逗号分隔编号',
  )
  if (title === undefined && goal === undefined && deps === undefined) return
  const change: TaskChange = { op: 'update', id }
  if (title) change.title = title
  if (goal) change.goal = goal === '-' ? '' : goal
  if (deps) change.dependsOn = deps === '-' ? [] : deps.split(/[,，\s]+/).filter(Boolean)
  notifyUpdate(ctx, applyChanges(pi, ctx, { version: state.version, changes: [change] }))
}

async function appendDetail(pi: ExtensionAPI, ctx: ExtensionContext, id: string): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  const task = state.active?.tasks.find((t) => t.id === id)
  if (!task || task.approved) return
  const choices = sections.map((k) => labels[k] + '（' + k + '）')
  const sel = await ctx.ui.select('选择要追加的详情分类', [...choices, BACK])
  if (!sel || sel === BACK) return
  const idx = choices.indexOf(sel)
  if (idx < 0) return
  const section = sections[idx]
  const text = await prompt(ctx, '追加到「' + labels[section] + '」的条目文字', '输入文字（留空取消）')
  if (!text) return
  const change: TaskChange = task.detail
    ? { op: 'update', id, detailPatch: [{ op: 'add', section, text }] }
    : { op: 'update', id, detail: { [section]: [text] } }
  notifyUpdate(ctx, applyChanges(pi, ctx, { version: state.version, changes: [change] }))
}

async function addFlow(pi: ExtensionAPI, ctx: ExtensionContext, arg: string): Promise<void> {
  const state = ensureTodo(pi, ctx)
  let parentId: string | undefined
  if (state.active?.source === 'plan') {
    const tasks = state.active.tasks.filter((t) => !['completed', 'cancelled'].includes(t.status))
    if (!tasks.length) {
      notify(ctx, '所有任务均已结束。可归档后新建清单，或重新打开父任务。')
      return
    }
    const names = tasks.map((t) => t.id + ' · ' + safeText(t.title, 60))
    const choice = await ctx.ui.select('选择拆分所属的父任务', names)
    parentId = tasks[names.indexOf(choice ?? '')]?.id
    if (!parentId) return
  }
  const title = arg || (await prompt(ctx, '新任务标题', '输入任务标题（留空取消）'))
  if (!title) return
  const r = applyChanges(pi, ctx, { version: state.version, changes: [{ op: 'add', title, parentId }] })
  const added: ChangeResult | undefined = r.applied.find((a) => a.op === 'add')
  notify(ctx, '已添加任务 ' + (added?.id ?? '') + ' · 版本 v' + r.version)
}

async function doneFlow(pi: ExtensionAPI, ctx: ExtensionContext, arg: string): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  const list = state.active
  if (!list) {
    notify(ctx, '当前没有待办清单', 'warning')
    return
  }
  let id = arg
  if (!id) {
    const candidates = list.tasks.filter((t) => !['completed', 'cancelled'].includes(t.status))
    if (!candidates.length) {
      notify(ctx, '没有可完成的任务')
      return
    }
    const labelsMap = candidates.map(
      (t) => `${safeText(t.id, 40)} · ${safeText(t.title, 60)} · ${taskStatusLabel(t)}`,
    )
    const sel = await ctx.ui.select('选择要完成的任务', [...labelsMap, BACK])
    if (!sel || sel === BACK) return
    const idx = labelsMap.indexOf(sel)
    if (idx < 0) return
    id = candidates[idx].id
  }
  const task = list.tasks.find((t) => t.id === id)
  if (!task) throw Error('任务不存在: ' + safeText(id, 40))
  await completeViaMenu(pi, ctx, task.id)
}

async function importFlow(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const req: any = { ctx }
  pi.events.emit('pw:plan:implement', req)
  if (req.handled) await req.result
  else notify(ctx, '未找到可导入的已批准计划，请先在 /plan review 中批准方案。', 'warning')
}

async function historyFlow(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const hist = listHistory(pi, ctx as TodoCtx)
  if (!hist.length) {
    notify(ctx, '暂无历史清单')
    return
  }
  const opts = hist.map(
    (h, i) =>
      `${i + 1}. ${safeText(h.title, 40)} · ${h.completed}/${h.total} 完成 · ${h.source === 'plan' ? '计划' : '手动'}${h.planRevision ? ' v' + h.planRevision : ''}`,
  )
  const sel = await ctx.ui.select('历史清单（可恢复）', [...opts, BACK])
  if (!sel || sel === BACK) return
  const h = hist[opts.indexOf(sel)]
  if (!h) return
  const action = await ctx.ui.select(`历史清单：${safeText(h.title, 40)}`, [
    '恢复为当前清单',
    '查看任务摘要',
    BACK,
  ])
  if (action === '恢复为当前清单') {
    const ok = await ctx.ui.confirm('恢复历史清单', '恢复后当前活动清单会自动存入历史，可随时切回。继续？')
    if (!ok) return
    const r = mutate(pi, ctx, [{ op: 'restore', listId: h.listId }])
    notify(ctx, '已恢复历史清单（v' + r.version + '）')
  } else if (action === '查看任务摘要') {
    const state = ensureTodo(pi, ctx as TodoCtx)
    const list = state.history.find((l) => l.listId === h.listId)
    if (!list) return
    const lines = treeEntries(list.tasks, { fold: true, maxLines: 60 }).map(
      (e) => (e.depth > 0 ? '  '.repeat(e.depth - 1) + '└ ' : '') + e.text,
    )
    await ctx.ui.select(
      `历史清单 · ${safeText(list.title, 40)} · v${list.version} · 共 ${list.tasks.length} 项`,
      [...(lines.length ? lines : ['（无任务）']), BACK],
    )
  }
}

async function archiveFlow(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  if (!state.active) {
    notify(ctx, '当前没有活动清单', 'warning')
    return
  }
  const ok = await ctx.ui.confirm('归档当前清单', '归档后可在历史清单中恢复。继续？')
  if (!ok) return
  const r = mutate(pi, ctx, [{ op: 'archive' }])
  notify(ctx, '已归档当前清单（v' + r.version + '）')
}

async function clearFlow(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const state = ensureTodo(pi, ctx as TodoCtx)
  if (!state.active) {
    notify(ctx, '当前没有活动清单', 'warning')
    return
  }
  const ok = await ctx.ui.confirm('清空当前清单', '当前清单会先存入历史（可恢复），随后清空活动清单。继续？')
  if (!ok) return
  const r = mutate(pi, ctx, [{ op: 'clear' }])
  notify(ctx, '已清空当前清单，原清单已存入历史（v' + r.version + '）')
}
