# Pi Extension

五个可以单独安装的 [Pi](https://pi.dev/) 插件。每个目录都包含完整源码、Pi 入口、依赖锁文件和测试。Pi 直接加载 TypeScript，使用插件无需安装开发依赖或构建。

| 插件 | 用途 | 入口 |
| --- | --- | --- |
| [pi-ui-zh](./pi-ui-zh/) | 翻译终端菜单和界面说明，保留原始命令和参数 | `/ui-zh` |
| [pi-plan-mode](./pi-plan-mode/) | 只读调查、审阅方案、批准和修订 | `/plan` |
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

四个工作流插件在工具定义里用英文说明用途和参数。模型看到的固定提示、结果和错误使用英文，终端菜单和工具界面使用中文。用户原文、验证证据和子智能体报告保留原语言。插件没有额外的常驻工具使用指引，规划阶段、工作交接和状态变更仍会按需发送消息。新版详情文件使用英文标题，旧版中文标题仍可读取，内容未变化时会复用原文件。

- 用 `/plan start` 进入规划。方案有标题、目标、正文且无未决问题即可送审，工作项和验收条件按需填写。用 `/plan review` 审阅，`/plan approve` 批准，`/plan implement` 在原会话实施，或 `/plan fresh` 在新会话实施。批准和启动都不会创建或改写待办。
- 在 `/plan settings` 中逐项选择规划阶段的工具和技能。例如，启用 `ask_user_question` 可使用问卷，启用 `list_agents`、`spawn_agent`、`wait_agent` 可委派调查。工具开关不限制角色，委派只读调查时应选择具备相应权限的角色。切换工具和技能可能改变模型请求前缀。
- 用 `todo_list({})` 查看当前清单，已知编号时用 `todo_get({id})` 直接读单项。用 `todo_edit` 创建和编辑任务，用 `todo_status` 更新进度和结果，各自支持原子批量提交。清单归档、清空和恢复由用户在 `/todo` 中操作。可将 `plan_read` 返回的已批准工作项的 `ref` 放入任务的 `refs`，再用 `todo_get({ref})` 读取关联来源。来源变化只提示，由主智能体决定是否复查。
- 委派使用 `spawn_agent`。可以只传 `role` 和 `task`，也可以传入工作项或待办的 `refs`。多个子智能体可关联同一项。委派默认只提供摘要、全局要求和分类索引，子智能体按权限读取所需详情。自动通知和 `wait_agent` 每份报告最多返回 4000 个字符，完整报告可用 `list_agents({id, run})` 查阅。

工作索引随会话分支保存，详情文件保存在 Pi 用户目录下的 `task-details/`。停用某个插件后，其他插件仍可读取该分支已发布且可校验的引用。迁移时请同时保留 `sessions/`、`task-details/` 和角色配置 `subagents/`。若多个插件共用 Git 来源，卸载单项时只移除该子目录的登记，删除共享源码会影响所有引用它的插件。

Plan-Mode 和 ToDo-List 将状态和变更的工作索引写入同一条会话记录。新版读取端兼容原有独立索引。升级后请同时重载参与协作的插件，旧版读取端无法识别新记录内的索引。

## 开发与验证

使用 Node.js 24。在要修改的插件目录中运行以下命令，单独复制该目录也可以开发和测试。

```sh
npm ci
npm run check
npm test
```

[integration](./integration/) 包含五个插件的 32 种加载组合和跨插件工作流测试。在该目录运行 `npm ci` 和 `npm test` 即可。集成测试在临时目录运行，使用模拟模型回复。
