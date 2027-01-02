# Pi Extension

五个可以单独安装的 [Pi](https://pi.dev/) 插件。每个目录都包含完整源码、Pi 入口、依赖锁文件和测试。Pi 直接加载 TypeScript，使用插件无需安装开发依赖或构建。

| 插件 | 用途 | 入口 |
| --- | --- | --- |
| [pi-ui-zh](./pi-ui-zh/) | 翻译终端菜单和界面说明，保留原始命令和参数 | `/ui-zh` |
| [pi-plan-mode](./pi-plan-mode/) | 只读调查、编写 Markdown 方案、审阅和启动 | `/plan` |
| [pi-questionnaire](./pi-questionnaire/) | 用单选、多选和自填问卷澄清需求 | 模型工具 `ask_user_question` |
| [pi-todo-list](./pi-todo-list/) | 跟踪任务与依赖，按需记录结果或关联已发布的工作项 | `/todo` |
| [pi-subagents](./pi-subagents/) | 按角色异步派发子任务，管理并发、通知和会话恢复 | `/agents` |

## 安装

克隆仓库，在根目录按需执行对应的安装命令。集成测试使用 Pi 1.12.0。

```sh
git clone https://github.com/goingk/pi-extension.git
cd pi-extension

pi install ./pi-ui-zh
pi install ./pi-plan-mode
pi install ./pi-questionnaire
pi install ./pi-todo-list
pi install ./pi-subagents
```

Pi 会记录本地路径，请保留所选目录。更新时在仓库中运行 `git pull --ff-only`，然后在 Pi 中执行 `/reload`。卸载单个插件可在仓库根目录运行对应命令，例如 `pi remove ./pi-plan-mode`。若已从旧仓库或本地扩展目录加载同名插件，请避免同时启用两份。

## 独立使用与协作

四个工作流插件在工具定义里用英文说明用途和参数。模型看到的固定提示、结果和错误使用英文，终端菜单和工具界面使用中文。用户原文、验证证据和子智能体报告保留原语言。插件没有额外的常驻工具使用指引，规划阶段、工作交接和状态变更仍会按需发送消息。Todo 详情文件使用英文标题，旧版中文标题仍可读取，内容未变化时会复用原文件。

- 用户用 `/plan start` 手动进入规划。模型通过 `plan_write` 写入完整 Markdown 方案或局部替换原文，`plan_read({})` 读取正文。用 `/plan edit` 手动修改。用 `/plan review` 审阅，`/plan approve` 批准并保存，`/plan implement` 在原会话实施，或 `/plan fresh` 在新会话实施。Plan 不发布工作项，也不会自动创建或改写待办。
- 在 `/plan settings` 中逐项选择规划阶段的工具和技能。例如，启用 `ask_user_question` 可使用问卷，启用 `list_agents`、`spawn_agent`、`wait_agent` 可委派调查。工具开关不限制角色，委派只读调查时应选择具备相应权限的角色。切换工具和技能可能改变模型请求前缀。
- 用 `todo_list({})` 查看清单，按编号 `todo_get({id})` 或当前任务的引用 `todo_get({ref: selfRef})` 读取单项。`todo_create({tasks})` 批量创建或追加任务，`todo_edit({version, changes})` 编辑已有任务，`todo_status` 更新进度和结果。三个写入工具分别支持原子批量提交。清单归档、清空和恢复由用户在 `/todo` 中操作。
- `spawn_agent` 的角色参数列出可用角色。委派时可把创建回执中的 `applied[].selfRef` 直接放入 `refs`。子智能体收到摘要、全局要求和分类索引，按权限读取详情。只核对记录时可设 `refsOnly: true`，下一步依赖报告时可设 `wait: true` 同步领取。默认异步派发。报告预览最多 4000 个字符，完整报告可用 `list_agents({id, run})` 查阅。

通常，空清单只展示创建和查看清单工具，无子任务时只展示派发和查询工具。对 `opencode-go/deepseek-v4.1-flash`，Plan 在批准并启动后协调 Todo 和 Subagents，提前显示已授权的待办操作和常用子任务控制，减少工具集合变化引起的缓存失效。修订或归档方案后恢复按需显示。工具权限、目标状态校验与独立安装方式不变。

工作索引随会话分支保存，详情文件保存在 Pi 用户目录下的 `task-details/`。停用某个插件后，其他插件仍可读取该分支已发布且可校验的引用。迁移时请同时保留 `sessions/`、`task-details/` 和角色配置 `subagents/`。若多个插件共用 Git 来源，卸载单项时只移除该子目录的登记，删除共享源码会影响所有引用它的插件。

**升级提示**　删除了模型工具 `plan_edit`。原 `send_message` 更名为 `followup_agent`，按名称授权的配置需要相应更新。`resume_agent` 仅用于显式恢复。`todo_edit` 改为按详情分类覆盖，原四种条目操作不再接受。Plan Mode 使用新的会话记录，不读取或迁移旧版结构化方案。如需留存，请在旧版中先导出 Markdown。`todo_edit` 不再接受 `add`，按工具名配置权限的角色如需创建任务，请单独授予 `todo_create`。

## 开发与验证

使用 Node.js 24。在要修改的插件目录中运行以下命令，单独复制该目录也可以开发和测试。

```sh
npm ci
npm run check
npm test
```

[integration](./integration/) 包含五个插件的 32 种加载组合和跨插件工作流测试。在该目录运行 `npm ci` 和 `npm test` 即可。集成测试在临时目录运行，使用模拟模型回复。
