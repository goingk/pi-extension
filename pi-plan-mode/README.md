# pi-plan-mode

Pi 的规划模式扩展，用于只读调查、草拟方案、统一审阅并启动已批准的方案。

## 用法

| 命令 | 作用 |
| --- | --- |
| `/plan <需求>`、`/plan start` | 进入只读规划，前者直接提交需求 |
| `/plan`、`/plan show` | 打开操作菜单，或查看方案与任务详情 |
| `/plan finalize`、`/plan review` | 请求定稿，或审阅并批准方案、工作项、依赖与分类详情 |
| `/plan approve` | 明确批准并保存，首次批准不会启动执行 |
| `/plan implement` | 在当前会话启动已批准方案；未连接待办插件时可在确认后直接执行 |
| `/plan fresh` | 在新会话启动已批准方案，复制所需索引和详情 |
| `/plan revise [补充需求]`、`/plan history` | 修订方案，或查看当前分支的批准版本 |
| `/plan export [路径]` | 导出含完整任务详情的 Markdown，默认写入 `PLAN.md`，拒绝覆盖 |
| `/plan settings`、`Ctrl+Shift+S` | 在问卷与自由讨论之间切换 |
| `/plan exit` | 结束当前规划并保留历史记录 |

规划模型可使用 `plan_submit` 维护草案、`plan_read` 查阅索引和任务详情。只读规划阶段仅允许内置读取、搜索工具、规划工具和已启用的问卷，Shell、项目写入、嵌套工具与委派会被拦截。

## 独立安装

clone 仓库后，在仓库根目录执行以下命令。该插件可独立安装和使用。

```sh
pi install ./pi-plan-mode
```

## 可选联动

- 安装 `pi-todo-list` 后，`/plan implement` 可将已批准方案导入待办，执行中获批的修订会同步到原清单。未安装时仍可确认直接执行，`/plan fresh` 也可独立使用。
- 安装并启用 `pi-questionnaire` 的 `ask_user_question` 工具后，规划阶段可用问卷澄清关键取舍。未启用时使用文字讨论。

## 开发

使用 Node.js 24。

```sh
npm ci
npm run check
npm test
```
