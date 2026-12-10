# Git Panel（Git 面板）—— Paseo 插件

[English](./README.md) | 简体中文

一款面向 [Paseo](https://paseo.sh/)（`>= 0.20.3`）的 **VS Code 风格多仓库 Git、语法高亮 Diff 与代码预览插件**。

![Git 面板总览：左右分栏语法高亮 Diff 与多仓库源代码管理](./assets/screenshot-overview.jpg)

## 功能简介

- **VS Code 风格多仓库源代码管理**：自动识别单仓与多子 Git 仓库；平铺列表展示文件名与淡色相对目录、130+ 精选 Material 彩色文件图标、悬停显示操作按钮，完整支持暂存、取消暂存、安全放弃更改、提交/Amend 及远程同步。
- **语法高亮 Diff 与代码预览**：内置 Shiki（支持 44 种主流编程语言按需懒加载）与 `vscode-diff`，支持自动/左右分栏/单栏切换、词级差异高亮、未改动行折叠，以及 VS Code 预览标签页体验（单击复用、双击锁定）。
- **AI 行内审阅联动**：在 Diff 或代码预览中点击行号选行（`Shift+点击` 选区间），一键将批注填入或直接发送给当前工作区 Agent。
- **全平台与双语支持**：兼容 macOS、Linux 与 Windows，界面自动跟随 Paseo 语言设置切换英文与简体中文。
- **灵活打开源文件与主题定制**：默认直接通过 Paseo 内置文件查看器打开源文件（可切换为本机 VS Code），默认无感跟随 Paseo 主题与字体，并可在 **Settings → Plugins → Git 面板 → 外观与字体** 中自由切换 `One Dark Pro` / `VS Code Modern` / `GitHub` 等配色及字号。

## 安装方式

### 一句话让 AI 帮你装

直接把下面这句话发给你的 Paseo 或 AI 助手即可：

> 帮我安装这个 Paseo 插件：`https://github.com/xiaodadaxiao/paseo-git-panel`（`main` 分支），如有需要开启插件开关，并确认 `git-panel` 正常运行。

### 命令行手动安装

要求 Paseo `>= 0.20.3` 且已开启插件开关（如使用跳 VS Code 功能需已安装 `code` 命令）：

```bash
paseo plugin install git:xiaodadaxiao/paseo-git-panel --ref main
```

## 致谢与开源协议

- 精选文件与目录图标源自开源项目 [material-icon-theme](https://github.com/material-extensions/vscode-material-icon-theme)（MIT License）。
- 语法高亮基于 [Shiki](https://github.com/shikijs/shiki)（MIT License）。
- Diff 计算基于 [vscode-diff](https://github.com/vshaxe/vscode-diff)。

本项目采用 [MIT License](./LICENSE) 开源。
