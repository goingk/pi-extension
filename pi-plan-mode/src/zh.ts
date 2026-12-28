const errors = new Map([
  ['Text cannot be empty', '内容不能为空'],
  ['Detail path must be a regular directory', '详情目录必须是普通目录'],
  ['Invalid session ID', '会话标识无效'],
  ['Invalid detail file ID', '详情文件标识无效'],
  ['Invalid detail file', '详情文件无效'],
  ['Existing file differs. Original preserved', '已有文件与内容不符，已保留原文件'],
  ['Unknown detail section', '未知详情分类'],
  ['Invalid detail format', '详情文件格式无效'],
  ['Task details exceed 300 items or 256 KiB', '单任务详情超过 300 项或 256 KiB'],
  ['Supply either text or ref per item', '详情条目须提供 text 或 ref 之一'],
  ['Invalid or duplicate item ID', '条目编号无效或重复'],
  ['Reference unavailable on this branch', '引用不属于当前分支或已失效'],
  ['Invalid detail section', '详情分类无效'],
  ['Expected an array of section items', '分类内容须为数组'],
  ['Invalid section', '分类无效'],
  ['Item not found in this section', '找不到当前分类的目标条目'],
  ['Unsupported operation', '不支持的操作'],
  ['Decision still referenced by tasks. Update references first', '仍有任务使用该决策，请先调整引用'],
  ['Invalid work index', '工作项索引无效'],
  ['Invalid work detail ID', '工作项详情标识无效'],
  ['Invalid work directory', '工作项目录无效'],
  ['Invalid work detail file', '工作项详情文件无效'],
  ['Work detail checksum mismatch', '工作项详情校验失败'],
  ['Invalid work section', '工作项分类无效'],
  ['Open the archived plan from history to revise it', '请从历史版本打开要修订的方案'],
  ['Invalid or oversized list', '列表过长或格式错误'],
  ['Section IDs must be unique and start with S', '章节编号应以 S 起始且不能重复'],
  ['Section to remove not found', '待删除章节不存在'],
  ['Section requires title, body or refs', '章节需要标题、正文或决策引用'],
  ['Decision IDs must be unique and start with D', '决策编号应以 D 起始且不能重复'],
  ['Decision to remove not found', '待删除决策不存在'],
  ['Use a decision ref or text, never both', '只可引用决策编号，不能同时提交正文'],
  ['Missing decision text', '请提供决策正文'],
  ['Invalid or cyclic reference', '引用无效或形成循环'],
  ['Decision reference unavailable on this branch', '引用不可用，请检查当前分支中的决策编号'],
  ['Duplicate task ID or over 300 tasks', '任务编号重复或超过 300 项'],
  ['Task dependency cycle', '任务依赖形成循环'],
  ['Task dependency not found', '依赖的任务不存在'],
  ['Ready requires title, goal and body', '定稿需要标题、目标和方案正文'],
  ['Resolve open questions before review', '仍有未决问题，先澄清并更新 open'],
  ['User must start planning or revision first', '请先由用户进入规划或修订状态'],
  ['Stale draft. Read again', '草案已更新，请重新读取'],
  ['Use either body or sections', 'body 和 sections 不能同时提交'],
  ['Invalid or duplicate task ID', '任务编号无效或重复'],
  ['Task to remove not found', '待删除任务不存在'],
  ['Use either details or detailPatch', '详情替换与增量修改不能同时提交'],
  ['Existing details require current baseDraft or baseHash', '更新已有详情请提供当前 baseDraft 或 baseHash'],
  ['Stale details. Read again', '详情已更新，请重新读取'],
  ['Create details before patching', '请先为任务填写约束、建议或验收条目'],
  ['Cannot mix details with task constraints, suggestions or acceptance', '旧版 details 不能与任务的约束、建议或验收字段混用'],
  ['Invalid move target', '请指定不同的目标分类'],
  ['Invalid remove flag', 'remove 只能为布尔值'],
  ['Expected non-empty detailPatch', '详情修改列表不能为空'],
  ['Conflicting id and taskId', 'id 与旧版 taskId 不一致'],
  ['Skill access denied', '规划期间未允许读取该技能'],
  ['Remove glob or narrow the search to exclude disabled skills', '搜索范围含已禁用的技能，请去掉 glob 或缩小搜索目录'],
  ['Narrow the search to exclude disabled skills', '无法排除已禁用的技能，请缩小搜索目录'],
  ['Cancelled', '已取消'],
  ['No active plan', '当前没有活动方案'],
  ['Section not found', '章节不存在'],
  ['Decision not found', '决策不存在'],
  ['Task details unavailable', '该任务没有可用的详情'],
  ['Investigation unavailable', '调查视图不可用'],
  ['Tool unavailable in this phase', '当前阶段不可用'],
  ['Tool denied during planning', '规划期间未允许该工具，可在 /plan settings 调整'],
  ['Invalid search path', '搜索路径无效'],
])

export function errorZh(message: string) {
  if (message.startsWith('Unexpected field in ')) return '当前操作不支持此字段：' + message.slice(message.lastIndexOf(': ') + 2)
  const limit = /^Expected non-empty text of at most (\d+) characters$/.exec(message)
  if (limit) return '文字不能为空，最多 ' + limit[1] + ' 个字符'
  if (message.startsWith('Detail file missing. Restore ')) return '详情文件缺失，请恢复 ' + message.split(' ').at(-1)
  if (message.startsWith('Detail checksum mismatch. Restore ')) return '详情校验失败，请恢复 ' + message.split(' ').at(-1)
  if (message.startsWith('Work reference removed or outside this branch ')) return '工作项引用已移除或不在当前分支'
  if (message.startsWith('Cyclic work reference ')) return '工作项引用形成循环'
  if (message.includes(' detail verification failed ')) return '工作项详情校验失败'
  if (message.startsWith('Missing decision ') && message.includes(' in ')) return '章节引用了不存在的决策 ' + message.split(' ')[2]
  if (/^(ls|grep|find) denied during planning$/.test(message)) return '规划期间未允许 ' + message.split(' ')[0]
  if (/role|permission|denied|not allowed|blocked/i.test(message) && !errors.has(message)) return '当前角色或权限不允许此操作'
  return errors.get(message) ?? (/[一-龥]/.test(message) ? message : '规划操作失败，请检查参数、权限和方案文件')
}
