const errors = new Map([
  ['Markdown body cannot be empty', '方案正文不能为空'],
  ['Markdown exceeds 64000 characters', '方案正文最多 64000 个字符'],
  ['Invalid control character in Markdown', '方案正文含无效控制字符'],
  ['Missing baseDraft. Use the latest receipt or plan_read({})', '请提供最近一次写入或读取返回的草稿标识'],
  ['Stale draft. Read again with plan_read({})', '草案已更新，请重新读取'],
  ['Supply body or mark the existing draft ready', '请填写正文或将已有草稿提交审阅'],
  ['Choose body or replace, not both', '整篇写入和局部替换只能选一种'],
  ['No draft to edit. Write body first', '请先写入完整草稿'],
  ['Overlapping replacements. Combine them into one edit', '替换范围重叠，请合并修改'],
  ['Use {} to read the plan', '读取方案正文无需参数'],
  ['ls does not accept a pattern', '列目录时不能指定搜索条件'],
  ['Supply a search pattern', '请填写查找或搜索条件'],
  ['Skill access denied', '规划期间未允许读取该技能'],
  ['Remove glob or narrow the search to exclude disabled skills', '搜索范围含已禁用的技能，请去掉 glob 或缩小搜索目录'],
  ['Narrow the search to exclude disabled skills', '无法排除已禁用的技能，请缩小搜索目录'],
  ['Cancelled', '已取消'],
  ['No active plan', '当前没有活动方案'],
  ['Tool unavailable in this phase', '当前阶段不可用'],
  ['Tool denied during planning', '规划期间未允许该工具，可在 /plan settings 调整'],
  ['Invalid search path', '搜索路径无效'],
])

export function errorZh(message: string) {
  if (message.startsWith('replace[')) return '原文须非空且仅出现一次，请核对最新方案'
  if (message.startsWith('Omit pattern for ls.')) return '列目录时请省略 pattern'
  if (message.startsWith('Supply a glob pattern.')) return '请填写文件匹配模式，如 *.ts'
  if (message.startsWith('Supply a regex pattern.')) return '请填写搜索内容或正则表达式'
  if (message.startsWith('Invalid argument ')) return '方案工具参数无效，请检查字段和类型'
  if (/^(ls|grep|find) denied during planning$/.test(message)) return '规划期间未允许 ' + message.split(' ')[0]
  if (/role|permission|denied|not allowed|blocked/i.test(message) && !errors.has(message)) return '当前角色或权限不允许此操作'
  return errors.get(message) ?? (/[一-龥]/.test(message) ? message : '规划操作失败，请检查参数、权限和方案文件')
}
