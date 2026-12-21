# Pi Extension

四个可以单独安装的 [Pi](https://pi.dev/) 插件。每个目录都包含完整源码、Pi 入口、依赖锁文件和测试。Pi 直接加载 TypeScript，使用插件无需安装开发依赖或构建。

| 插件 | 用途 | 入口 |
| --- | --- | --- |
| [pi-ui-zh](./pi-ui-zh/) | 翻译终端菜单和界面说明，保留原始命令和参数 | `/ui-zh` |
| [pi-plan-mode](./pi-plan-mode/) | 只读调查、审阅方案、批准和修订 | `/plan` |
| [pi-questionnaire](./pi-questionnaire/) | 用单选、多选和自填问卷澄清需求 | 模型工具 `ask_user_question` |
| [pi-todo-list](./pi-todo-list/) | 跟踪任务、依赖和验收证据，可选委派 | `/todo` |

## 安装

克隆仓库，在根目录按需执行对应的安装命令。以下步骤已用 Pi 1.10.0 验证。

```sh
git clone https://github.com/goingk/pi-extension.git
cd pi-extension

pi install ./pi-ui-zh
pi install ./pi-plan-mode
pi install ./pi-questionnaire
pi install ./pi-todo-list
```

Pi 会记录本地路径，请保留所选目录。更新时在仓库中运行 `git pull --ff-only`，然后在 Pi 中执行 `/reload`。卸载单个插件可在仓库根目录运行对应命令，例如 `pi remove ./pi-plan-mode`。若已从旧仓库或本地扩展目录加载同名插件，请避免同时启用两份。

## 可选联动

规划时可以用问卷确认需求。首次执行 `/plan approve` 只保存方案，执行 `/plan implement` 后才启动实施。启用待办时，批准的工作项会导入清单。单独使用规划时可以确认后直接执行。

待办可独立管理任务。使用 `todo_delegate` 需要另装 `@tintinweb/pi-subagents` 并配置[示例角色](./pi-todo-list/agents/)。备份或迁移规划和待办时，请同时保留 Pi 用户目录下的 `sessions/` 和 `task-details/`。

## 开发与验证

使用 Node.js 24。在要修改的插件目录中运行以下命令，单独复制该目录也可以开发和测试。

```sh
npm ci
npm run check
npm test
```

[integration](./integration/) 包含四个插件的 16 种加载组合和跨插件工作流测试。在该目录运行 `npm ci` 和 `npm test` 即可。集成测试在临时目录运行，使用模拟模型回复。
