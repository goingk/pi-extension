# pi-questionnaire

为 Pi 提供交互式工具 `ask_user_question`，一次向用户展示 1 至 4 道结构化问题并等待回答。适用于澄清需求、确认方案或让用户在多个选项之间做决定。

## 用法

- 每题提供 2 至 4 个选项，支持单选或多选、自定义回答、选项说明与预览、单题备注、全局备注。
- 支持多题页切换、审阅后提交或取消。未回答的题会明确标记，取消、中止或界面不可用都不算用户已回答。
- 回答使用稳定编号 `Q<toolCallId>#题号`（第一题从 `#1` 开始），可在后续任务或方案中引用。
- 支持 TUI 与 RPC 宿主界面。非交互模式下不向模型暴露该工具，直接调用会返回 `unavailable`。

示例参数：

```json
{
  "questions": [
    {
      "header": "方案",
      "question": "选择哪个方案？",
      "options": [
        { "label": "方案 A", "description": "较快" },
        { "label": "方案 B", "description": "较稳" }
      ]
    }
  ]
}
```

## 安装

本扩展可独立使用，不依赖其他插件目录。clone 仓库后，从仓库根目录执行：

```sh
pi install ./pi-questionnaire
```

已打开的 Pi 可执行 `/reload` 重新加载。

## 可选联动

与 `pi-plan-mode` 同时启用时，规划阶段可使用本问卷提问；通过 `/plan settings`（或规划中的 `Ctrl+Shift+S`）可在问卷与自由讨论之间切换。未启用本扩展时，规划使用普通文字讨论。

## 开发

使用 Node 24，在 `pi-questionnaire` 目录运行：

```sh
npm ci
npm run check
npm test
```
