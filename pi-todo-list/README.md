# pi-todo-list

用一份清单跟踪本次会话的任务、依赖和阻塞。按需拆分工作或记录结果。可以独立使用，也可以显式关联外部工作项。

## 安装与命令

在仓库根目录执行 `pi install ./pi-todo-list`。已运行的 Pi 可执行 `/reload`。

- `/todo` 打开菜单，`/todo show` 查看清单，`/todo add 标题` 添加任务，`/todo done t1` 完成任务。
- 清单管理仅供用户在交互界面操作。`/todo archive` 和 `/todo clear` 均保留历史清单。用 `/todo history` 查看或恢复。确认期间若切换会话、待办分支或发生其他待办写入，菜单会取消这次操作。
- 在菜单中选择「完成任务」可直接完成。选中已完成任务后，用「更新完成结果」填写或替换结果。

若规划模式或角色配置按名称授权，请将旧 `todo_read` 按需改为 `todo_list`、`todo_get`，将旧 `todo_update` 按需改为 `todo_create`、`todo_edit`、`todo_status`。原先只授权 `todo_edit` 的角色如需创建任务，请单独授权 `todo_create`。旧名称不再注册。工具授权区分操作类型，不限制可访问的任务编号，也不会把父会话清单自动传给子会话。

## 按需读取

| 调用 | 模型收到的内容 |
| --- | --- |
| `todo_list({})` | 清单版本、进度和所有任务的编号、标题、状态等摘要。有提示的任务带 `warningCount` |
| `todo_get({id:"W1"})` | 清单版本、单项摘要、交接用的 `selfRef`，以及已有的来源 `sources`、参与者和提示 |
| `todo_get({id:"W1", section:"all"})` | 一次读取本地约束、建议、验收条件、条目编号和完成结果，不展开关联来源的正文。兼容旧版 `detail:true` |
| `todo_get({ref:"<来源 ref>"})` | 当前活动清单关联的外部来源、全局要求和详情正文，不指定本地任务 |
| `todo_get({id:"W1", ref:"<来源 ref>", section:"constraints"})` | 校验该任务的关联后，返回来源的全局约束和该分类正文 |

按标题找编号或查看整体进度时用 `todo_list`。已知编号时可直接用 `todo_get` 取得单项和清单版本，普通状态变更可直接用 `todo_status`。`todo_get` 必须给出本地任务 `id` 或以 `work:` 开头的 `ref`，空参数或单传 `section:"all"` 会报错。旧清单仍可恢复，旧报告、复核理由和补证正文可用 `section:"all"` 查看。

读取开放任务的全部本地详情后，可直接用返回的条目编号和版本编辑，无需逐个分类重读。移动条目时用 `move_detail` 保留编号。关联来源、关闭任务和交接限制按需提示。

## 更新进度

只改状态时使用 `todo_status`。单项直接传 `id` 和目标 `status`，多项放进 `changes`。两种形式不能混用。请求和模型收到的回执都用 `status` 表示状态，不含 `op`。

```js
todo_status({id:"W1", status:"in_progress"})
todo_status({changes:[
  {id:"W1", status:"completed", evidence:"导出列顺序测试通过"},
  {id:"W2", status:"in_progress"}
]})
```

可选状态为 `pending`、`in_progress`、`blocked`、`completed`、`cancelled`。用 `pending` 解除阻塞或重开任务。仅阻塞时可附 `reason`，仅完成时可附 `evidence`。替换或清除已有结果时须在请求顶层提供当前清单 `version`。此工具拒绝标题、依赖、详情等任务定义字段。

## 创建和编辑任务

`todo_create` 只接收 `tasks` 数组，单项也放进数组。没有活动清单时自动建单，否则追加。每项必填 `title`，可选 `id`、`goal`、`parentId`、`dependsOn`、`refs`、`detail`。省略编号时自动分配。若同批任务互有关联，请给被引用的父项或前置指定编号并排在前面。创建请求不接受 `op`、`status` 或 `version`。

`todo_edit` 只支持 `patch`、`remove` 和下表中的四种详情操作，须在 `changes` 同级传入当前清单 `version`。`patch` 只修改传入的字段。旧的 `op:"add"` 会使整批编辑被拒绝。

```js
todo_create({tasks:[
  {id:"W1", title:"修复导出", goal:"保留列顺序"},
  {id:"W2", title:"验证表头", dependsOn:["W1"]}
]})
todo_edit({version:1, changes:[
  {op:"patch", id:"W2", title:"验证导出表头"},
  {op:"add_detail", id:"W2", section:"acceptance", text:"首行包含全部列名"}
]})
```

- `goal` 与 `title` 同级，按任务填写。更新时省略保留原值，`goal:""` 清空，纯空白和 `null` 会被拒绝。
- `parentId` 指定父任务，`dependsOn` 列出清单内的直接前置，按首次出现顺序去重。子任务继承父任务的依赖。完成前须满足前置、解除阻塞并完成或取消子任务。
- 新任务初始为 `pending`。编辑工具不接受状态字段，也不会自动重开子任务或依赖任务。若调整层级或依赖会让执行中或已完成的任务出现未完成的前置，整批拒绝。
- 修改已完成或已取消的任务时，先用 `todo_status` 将它重开为 `pending`，再用回执中的 `version` 调用 `todo_edit`。确认工作完成后，单独用 `todo_status` 提交结果。

## 批次和回执

三个写入工具各自按顺序处理 `tasks` 或 `changes`，每批最多 100 项逻辑变更。编辑和状态批次可连续操作同一任务。任何一项校验失败，当前批次都不写入，之前成功的调用保持生效。例如，先创建前置任务，再修改已有任务的依赖，若第二次调用失败，新任务仍然保留。清单和引用索引在同一条会话记录中提交。

写入成功后，用 `applied` 确认变更，后续编辑或状态更新可沿用回执的 `version`。用户要求复核或回执缺少所需信息时，再按需读取。三个写入工具和 `todo_list` 都用 `progress: {total, completed}` 返回进度，终端界面仍显示五种状态的计数。

同一分支只维护一个待办状态 `version`，有变化的批次递增一次。任务、完成结果和新详情不再各自维护修订号。切换会话或分支后请重新读取，数字版本在不同分支上可能相同。

- 标题、目标、详情及状态更新遇到旧版本时，插件用当前分支已有记录核对任务身份、内容和相关依赖。只有能确认期间未受影响的目标才允许继续写入。移除任务或更改已有任务的父项、前置和来源时，版本必须与当前版本一致。
- 编辑请求缺少版本时在参数校验阶段拒绝。版本冲突或更新已有完成结果缺少必需版本时，若能定位目标且有单项读取权限，插件通过 Pi 内部调用至多一次 `todo_get`，随错误返回最新 `version` 和一项 `current` 摘要。请核对后再重试。回显缺失、标记 `truncated:true` 或涉及多个冲突时，按需重新读取。

成功回执 `applied` 按提交顺序列出各步当时的任务编号、标题和本次指定的目标等字段。创建回执中的 `op:"add"` 仅标识已完成的操作。详情操作包含分类和条目编号。`add_detail`、`replace_detail` 返回规范化后的 `text`，完成任务时只回显本次写入的 `evidence`。这两种正文超过 240 个 Unicode 码点时仅预览前 240 个并标记 `truncated:true`，存储内容不受影响。若 `applied` 的 JSON 超过 12,000 字符，回执标记 `compact:true`，保留操作顺序、任务编号、标题和条目标识，省略正文、目标、父任务、前置、关联与阻塞原因。

## 详情和引用

`tasks[].detail` 可一次提供 `constraints`（约束）、`suggestions`（建议）、`acceptance`（验收条件）三个分类的字符串数组。编辑已有条目时用 `id` 指定任务，`section` 指定当前分类，`itemId` 来自详情读取结果。

| 操作 | 其他字段 | 效果 |
| --- | --- | --- |
| `add_detail` | `text` | 追加，自动分配编号 |
| `replace_detail` | `itemId`、`text` | 保留编号并修改正文 |
| `move_detail` | `itemId`、`to` | 保留编号并移到目标分类末尾 |
| `remove_detail` | `itemId` | 删除条目 |

同一任务连续的详情操作合并为一次逻辑更新，也可并入紧邻的前一项同任务 `patch`。每个任务最多 300 个条目，详情文件上限为 256 KiB。快照只供读取，已有文件丢失或损坏时拒绝编辑。

本地任务用 `id` 定位。`selfRef` 用于交接，已取消的任务须先重开。读取自身引用需同时传该任务 `id`。读取外部来源时将 `sources[].ref` 传给 `ref`，`sources[].id` 属于来源。只能访问当前分支活动清单直接或间接关联的来源。多个任务共享来源时，单传 `ref` 只返回来源信息。已归档清单的关联不会授予访问权限。

创建任务和 `patch` 时用 `refs` 指定完整的直接关联列表。`sources` 中标有 `indirect:true` 的条目由其他来源间接引入，保留原关联时请勿将它们写进 `refs`。更新时省略保留原关联，传 `[]` 解除关联。重新关联时以最新内容为准。删除后重建同编号任务会生成新引用，不同分支独立创建的任务也各有引用。

## 完成和结果

- `todo_status({id:"W2", status:"completed"})` 即可完成。仅在有明确结果要记录时填写 `evidence`，单纯标记完成时省略。对已完成任务重复提交时，省略 `evidence` 会保留原值。
- 本批重开的任务若提交后仍开放且保留旧结果，回执会提示再次完成时在顶层传 `version`。旧结果在完整读取时标为 `previous:true`。再次完成时传入新结果会替换旧结果，省略则会清除旧结果。
- 每个关联来源只保存关联时的内容指纹。来源变化时，单项读取返回 `sources[].changed:true`，可按需用 `todo_get({ref})` 查看最新内容。来源变化、不可用或参与者仍在执行时只提示。外部变化和迟到报告不会自动重开任务。
- 由主智能体判断是否复查或返工。新调用不再接受 `reviews` 或 `verifiedVersions`。本地任务与上级任务的详情完整性、依赖和状态检查仍生效。

## 开发与测试

使用 Node 24，在本包目录依次执行 `npm ci`、`npm run check` 和 `npm test`。
