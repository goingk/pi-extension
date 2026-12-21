# pi-todo-list

Pi 的待办清单扩展，支持任务层级与依赖、分类详情、状态跟踪、版本校验和本地持久化，可独立安装使用。

## 独立安装

克隆仓库后，在仓库根目录执行：

```bash
pi install ./pi-todo-list
```

已运行的 Pi 可执行 `/reload` 重新加载。

## 用法

- `/todo` 打开交互菜单，也可使用 `/todo show`、`/todo add 标题`、`/todo done T1`、`/todo import`、`/todo history`、`/todo archive`、`/todo clear` 和 `/todo help`。
- `todo_read` 读取当前清单、进度与详情索引。传 `id` 与 `detail: true` 或 `section` 可读取任务详情正文。
- `todo_update` 批量增删任务、调整层级与依赖并更新状态。修改已有清单时传当前 `version`；完成已批准任务须提供 `evidence`，修订后复验还须传当前版本和新证据。
- `todo_delegate` 在启用可选联动 `pi-subagents` 后，将可执行任务委派给 `WorkflowExecutor` 或 `WorkflowReviewer`。

## 可选联动

- 与 `pi-plan-mode` 同用时，可通过 `/todo import` 或 `pw:todo:probe` 事件导入已批准方案；已批准方案的修订可同步到原清单。
- 与 `pi-subagents` 同用时，可将 `agents/WorkflowExecutor.md` 和 `agents/WorkflowReviewer.md` 放入 Pi 用户目录的 `agents/`（默认 `~/.pi/agent/agents/`）。

## 开发与测试

使用 Node 24。在 `pi-todo-list` 目录执行：

```bash
npm ci
npm run check
npm test
```
