const phrases: Record<string, string> = {
  'refsOnly requires nonempty refs': 'refsOnly 需要至少一个工作引用',
  'refsOnly requires a role with read': 'refsOnly 需要角色拥有内置 read 权限',
  'Work reference removed or outside this branch': '工作引用已移除或不属于当前分支',
  'Cyclic work reference': '工作引用形成循环',
  'Invalid work index': '工作索引无效',
  'Invalid work detail ID': '工作详情标识无效',
  'Invalid work directory': '工作详情目录无效',
  'Invalid work detail file': '工作详情文件无效',
  'Work detail checksum mismatch': '工作详情文件校验和不匹配',
  'Invalid work section': '工作详情分类无效',
  'detail verification failed': '工作详情校验失败',
  'Corrupt task records': '任务记录损坏，无法恢复',
  'Cannot verify task owner': '无法确认执行者',
  'Parent session active in another window (PID ': '原会话正在另一个窗口运行 (PID ',
  'Task owner changed. Reload required': '执行者已改变，请重新加载',
  'Invalid parent session ID': '主会话 ID 无效',
  'Task index does not match parent session ': '任务索引与原会话不符 ',
  'MCP tool disabled or unverified ': 'MCP 工具未启用或来源无法确认 ',
  'MCP server disabled or ambiguous ': 'MCP 服务未启用或来源不唯一 ',
  'Host has not authorized MCP bridge ': '宿主未授权 MCP 所需的 ',
  'Host codemode disabled': '宿主未启用 codemode',
  'Untrusted project cannot load extension ': '当前项目未受信任，不能加载扩展 ',
  'Unknown extension path ': '无法确定扩展文件 ',
  'Extension source mismatch or recursive load ': '扩展来源不匹配或不允许递归加载 ',
  'Conflicting or restricted tool ': '工具名称冲突或不允许委派 ',
  'Host tool unavailable or ambiguous ': '宿主工具不可用或来源不唯一 ',
  'Unknown tool ': '未知工具 ',
  'Child tool missing or source mismatch ': '子会话工具不存在或来源不匹配 ',
  'Cannot share model runtime. Check Pi compatibility': '当前 Pi 无法共享模型运行时，请检查 pi-subagents 与 Pi 版本是否兼容',
  'Cannot load Pi MCP config parser': '无法加载 Pi 的 MCP 配置解析器，请检查 Pi 版本',
  'Pi does not support MCP server filtering': '当前 Pi 不支持按服务筛选 MCP',
  'Incompatible Pi MCP configuration': '当前 Pi 的 MCP 配置格式不兼容',
  ' must be an object': ' 必须是对象',
  ' must be a boolean': ' 必须是布尔值',
  'Empty role filename': '角色文件名不能为空',
  'Missing or invalid description': '缺少有效的 description',
  'Missing role prompt': '缺少系统提示词正文',
  'tools must be a string array': 'tools 必须是字符串数组，可用 [] 禁用全部工具',
  'Invalid tool name ': 'tools 包含无效工具名 ',
  'model must be provider/id': 'model 必须是 provider/id',
  'thinking must be one of ': 'thinking 必须是 ',
  ' has no role files (*.md)': ' 下没有角色文件 (*.md)',
  'Case-insensitive role conflict ': '角色名大小写冲突 ',
  ' must be a positive integer': ' 必须是正整数',
  'settings.json empty or duplicate role ': 'settings.json 角色名为空或重复 ',
  ' invalid JSON ': ' JSON 无效 ',
  'Temporary parent cannot open a persistent child session': '临时主会话无法打开持久化子会话',
  'Temporary child session expired': '临时子会话已失效',
  'Missing child session ID or path': '子会话标识或文件路径缺失',
  'Invalid child session path': '子会话路径无效',
  'Corrupt child session at line ': '子会话文件损坏，行号 ',
  'Child ID, parent or working directory mismatch': '子会话标识、归属或工作目录不匹配',
  'Corrupt child branch at line ': '子会话分支损坏，行号 ',
  'Child session has no history': '子会话没有历史记录',
  'Child session ID changed': '子会话 ID 已变化',
  'Model unavailable no parent model selected': '主会话尚未选择模型',
  'Model unavailable ': '无法使用模型 ',
  'no parent model selected': '主会话尚未选择模型',
  'Model name mismatch ': '模型名称不匹配 ',
  'Missing model credentials ': '模型未配置认证 ',
  'Subtask aborted': '子任务已中止',
  'Calling ': '调用 ',
  'Processing results': '整理结果',
  'Model request failed ': '模型调用失败 ',
  'Child output truncated': '子会话输出被截断',
  'No text returned by child': '子会话本轮没有返回文本',
  'Child session already running': '子会话正在运行',
  'Child session no longer accepts messages': '子会话不再接受本轮消息',
  'Extension intercepted follow-up': '补充消息被扩展截获',
  'Extension load failed ': '扩展加载失败 ',
  ' does not support thinking level ': ' 不支持指定思考等级 ',
  'Child extension initialization failed ': '子会话扩展初始化失败 ',
  'Child extension changed model ': '子会话扩展更改了指定模型 ',
  'Subagent manager not started': '子任务管理器尚未启动',
  'Empty message': '消息不能为空',
  'Check interrupted operations before resuming ': '请先核实中断时的操作再显式恢复 ',
  'No task in this branch with ID ': '当前会话分支没有任务 ',
  'Task save failed. Check disk and reload ': '任务存储失败，请检查磁盘后重新加载 ',
  'Session switching': '正在切换会话',
  'Unknown or invalid role ': '角色无效或已删除 ',
  'Run requires task ID': '查询轮次需要任务 ID',
  'Run not found': '找不到指定轮次',
  'Cannot resume in state ': '当前状态不允许恢复：',
  'Message rejected in state ': '消息未执行，当前状态 ',
  'Undelivered revisions. Verify current refs ': '本轮有未送达的修订，请核对最新工作引用 ',
  'At least one task ID required': '请指定至少一个任务',
}

function translateLine(line: string): string {
  const message = line.replace(/^Error: /, '')
  if (Object.hasOwn(phrases, message)) return phrases[message]
  const reference = /^(Work reference removed or outside this branch|Cyclic work reference) (.*)$/.exec(message)
  if (reference) return phrases[reference[1]] + ' ' + reference[2]
  const detail = /^(?:(\S+) )?detail verification failed(?: (.+))?$/.exec(message)
  if (detail) {
    const [, ref, cause] = detail
    return [ref, phrases['detail verification failed'], cause && translateLine(cause)].filter(Boolean).join(' · ')
  }
  const file = /^(.+?\.md) Error: (.*)$/i.exec(message)
  if (file) return file[1] + ' ' + translateLine(file[2])
  for (const [key, zh] of Object.entries(phrases)) {
    if (key.startsWith(' ') && message.includes(key)) return message.replace(key, zh)
    if (key.endsWith(' ') && message.startsWith(key)) return zh + message.slice(key.length)
  }
  return message
}

export const localize = (text: string) => text.split('\n').map(translateLine).join('\n')
