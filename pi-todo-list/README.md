# pi-todo-list

用一份清单跟踪本次会话的任务、依赖和阻塞。按需拆分工作或记录结果。可以独立使用，也可以显式关联外部工作项。

## 安装与命令

在仓库根目录执行 `pi install ./pi-todo-list`。已运行的 Pi 可执行 `/reload`。

- `/todo` 打开菜单，`/todo show` 查看清单，`/todo add 标题` 添加任务，`/todo done t1` 完成任务。
- `/todo archive` 和 `/todo clear` 均保留历史清单。用 `/todo history` 查看或恢复。
- 在菜单中选择「完成任务」可直接完成。选中已完成任务后，用「更新完成结果」填写或替换结果。

## 按需读取

| 调用 | 模型收到的内容 |
| --- | --- |
| `todo_read({})` | 清单版本、进度和所有任务的编号、标题、状态等摘要。有提示的任务带 `warningCount` |
| `todo_read({id:"W1"})` | 清单版本、单项摘要、交接用的 `selfRef`，以及已有的来源 `sources`、参与者和提示 |
| `todo_read({id:"W1", section:"all"})` | 一次读取本地约束、建议、验收条件、条目编号和完成结果。成功读取详情正文时提示已包含全部本地分类。兼容旧版 `detail:true` |
| `todo_read({ref:"<来源 ref>"})` | 当前活动清单关联的外部来源、全局要求和详情正文，不指定本地任务 |
| `todo_read({id:"W1", ref:"<来源 ref>", section:"constraints"})` | 校验该任务的关联后，返回来源的全局约束和该分类正文 |
| `todo_read({includeHistory:true})` | 额外返回历史清单及恢复用的 `listId` |

已知任务编号时可直接读取单项。单独传 `section:"all"` 只返回清单摘要和详情读取提示。其他分类须给出 `id` 或 `ref`。默认省略空字段、存储路径、指纹和写入示例。旧清单仍可恢复，旧报告、复核理由和补证正文可用 `section:"all"` 查看。

## 更新清单

`todo_update` 按顺序处理 `changes`，每批最多 100 项逻辑变更。任何一项校验失败，整批都不写入。清单和引用索引在同一条会话记录中提交。同一任务可连续操作。例如，已有确认结果时可在同一批次中重开、修改并再次完成任务。还需测试或确认时，先等待结果。

成功回执 `applied` 按提交顺序列出各步当时的任务编号、标题和本次指定的目标等字段。详情操作包含分类和条目编号。`add_detail`、`replace_detail` 返回规范化后的 `text`，`complete` 只回显本次写入的 `evidence`。这两种正文超过 240 个 Unicode 码点时仅预览前 240 个并标记 `truncated:true`，存储内容不受影响。若 `applied` 的 JSON 超过 12,000 字符，回执标记 `compact:true`，保留操作顺序、任务编号、标题和条目标识，省略正文、目标、父任务、前置、关联与阻塞原因。

```json
{
  "changes": [
    {"op":"add","id":"W1","title":"修复导出","goal":"保留列顺序"},
    {"op":"add","id":"W2","title":"验证表头","dependsOn":["W1"]},
    {"op":"complete","id":"W1"},
    {"op":"start","id":"W2"}
  ]
}
```

- `update`、详情编辑、`remove`、`archive`、`clear`、`restore` 和替换已有结果需要把当前清单 `version` 放在 `changes` 同级。其他任务的修改也可能使版本失效，过期后请重新读取。
- `goal` 与 `title` 同级，按任务填写。更新时省略保留原值，`goal:""` 清空，纯空白和 `null` 会被拒绝。
- `parentId` 指定父任务，`dependsOn` 列出清单内的直接前置，按首次出现顺序去重。子任务继承父任务的依赖。完成前须满足前置、解除阻塞并完成或取消子任务。
- 用 `start`、`block`、`unblock`、`pending`、`cancel`、`reopen` 改变状态。编辑已完成或已取消任务前先重开。兼容旧版 `op:"status"`。
- 可选的 `update.status` 只核对执行到这一步时的状态，可填 `pending`、`in_progress` 或 `blocked`。不符则整批拒绝。

## 详情和引用

`add.detail` 可一次提供 `constraints`（约束）、`suggestions`（建议）、`acceptance`（验收条件）三个分类的字符串数组。编辑已有条目时用 `id` 指定任务，`section` 指定当前分类，`itemId` 来自详情读取结果。

| 操作 | 其他字段 | 效果 |
| --- | --- | --- |
| `add_detail` | `text` | 追加，自动分配编号 |
| `replace_detail` | `itemId`、`text` | 保留编号并修改正文 |
| `move_detail` | `itemId`、`to` | 保留编号并移到目标分类末尾 |
| `remove_detail` | `itemId` | 删除条目 |

同一任务连续的详情操作合并为一次逻辑更新，也可并入紧邻的前一项同任务 `update`。每个任务最多 300 个条目，详情文件上限为 256 KiB。快照只供读取，已有文件丢失或损坏时拒绝编辑。

本地任务用 `id` 定位。`selfRef` 用于交接，已取消的任务须先重开。读取自身引用需同时传该任务 `id`。读取外部来源时将 `sources[].ref` 传给 `ref`，`sources[].id` 属于来源。只能访问当前分支活动清单直接或间接关联的来源。多个任务共享来源时，单传 `ref` 只返回来源信息。已归档清单的关联不会授予访问权限。

`add` 和 `update` 的 `refs` 指定完整的直接关联列表。`sources` 中标有 `indirect:true` 的条目由其他来源间接引入，保留原关联时请勿将它们写进 `refs`。更新时省略保留原关联，传 `[]` 解除关联。关联时检查引用并记录当时的内容，解除后重新关联以新内容为准。删除后重建同编号任务会生成新引用，不同分支独立创建的任务也各有引用。

## 完成和结果

- `{"op":"complete","id":"W2"}` 即可完成，按需加 `evidence` 记录本次结果。已完成任务重复提交且省略结果时保留原值。重开后旧结果标为 `previous:true`，再次完成时需携带当前版本才能替换或清除旧结果。
- 来源变更、来源不可用或参与者仍在执行时只提示。单项的 `sources[].changedSections` 标出变化分类，`summary` 表示摘要或关联变化。外部变化和迟到报告不会自动重开任务。
- 由主智能体判断是否复查或返工。新调用不再接受 `reviews` 或 `verifiedVersions`。本地任务与上级任务的详情完整性、依赖和状态检查仍生效。

## 开发与测试

使用 Node 24，在本包目录依次执行 `npm ci`、`npm run check` 和 `npm test`。
