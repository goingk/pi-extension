# Pi UI 中文

把 Pi 的终端控制菜单和界面说明翻译成简体中文，同时保留命令名、参数、值、模型名、Tool 和 Skill 标识。

> 默认显示原文。执行 `/ui-zh` 打开控制面板，或执行 `/ui-zh toggle` 直接切换中文显示。

## 预览

斜杠菜单只翻译右侧说明，命令 Key 保持原文：

![斜杠菜单中文说明](assets/slash-menu.png)

设置列表翻译标签和下方说明，右侧值保持原文：

![Subagents 设置中文界面](assets/agents-settings.png)

## 功能

- 覆盖 Pi 原生菜单和已安装扩展提供的标准菜单，包括多层子菜单。
- 已为 Subagents、Plan Mode、Ask User Question 和 Smart Compact 添加专用适配。
- 中文开关切换使用本地缓存，不触发模型请求。
- 可从 Pi 已配置的聊天模型中选择翻译模型。
- 翻译请求与主会话隔离，只发送翻译指令和菜单显示字段。
- 模型返回内容经过条目、格式和占位符校验后才写入缓存。
- 按 Pi 版本、扩展版本、字段和原文摘要匹配缓存。扩展升级只让其自身菜单回到原文，Pi 升级后重新匹配宿主版本。
- 自绘菜单无法识别时显示原文，并在 `/ui-zh` 中提示需要适配。

## 安装

需要 Pi 1.7.0 或兼容版本。

```powershell
pi install git:github.com/goingk/pi-ui-zh
```

安装后执行 `/reload`，或者重启 Pi。

更新和卸载：

```powershell
pi update git:github.com/goingk/pi-ui-zh
pi remove git:github.com/goingk/pi-ui-zh
```

## 使用

打开控制面板：

```text
/ui-zh
```

直接切换：

```text
/ui-zh toggle
```

在控制面板中选择 **翻译模型**，然后选择 **更新译文**。译文会分批生成并立即原子保存。刷新过程中可按 `Esc` 取消，已经完成的批次会保留。

## 翻译范围

- 斜杠命令右侧的说明。
- `SelectList` 和 `SettingsList` 中的标签、描述及界面提示。
- 已知插件自绘菜单的标题、操作和快捷键提示。
- 问卷内容、会话标题、计划正文及其他动态数据按原文显示。
- 数字、布尔值、路径、模型名、命令、快捷键和专用名词保持原样。

## 缓存

译文保存在 `~/.pi/agent/ui-zh/`。同一 Pi 和扩展版本重启后会直接复用缓存。版本变化时，受影响的菜单恢复原文，其他菜单继续命中已有译文。

启动、切换和重启不会自动请求翻译。只有主动选择 **更新译文** 才会生成缺失条目。

## 测试

测试需要本机安装 Pi 1.7.0，并使用其虚拟模块运行真实列表组件。

```powershell
node --test tests/menu.test.mjs
```

## 许可证

[MIT](LICENSE)
