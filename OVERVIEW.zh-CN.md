# Git 面板

Git 面板为 Paseo 工作区提供对齐 VS Code 的多仓库源代码管理面板、语法高亮 Diff 标签页、只读代码高亮预览、AI 行内审阅批注联动、可配置主题与字体设置以及一键精准跳转 VS Code。

## 工作原理

服务端（Daemon）负责扫描当前工作区内的单仓库与嵌套子 Git 仓库，按上限并发调度状态读取，按仓库共享目录串行执行暂存、取消暂存、放弃更改、提交与同步写操作；使用 `vscode-diff` 计算行级与词级差异，使用内联 Oniguruma WASM 引擎的 Shiki 按需对文件分词，并支持通过 `--goto` 参数唤起本机 VS Code。

客户端使用跨平台 React Native 原语渲染源代码管理侧栏（含 Material 文件图标与桌面悬停操作栏）、支持单预览标签复用与双击锁定的多标签 Diff 视图、代码高亮预览面板以及「外观与字体」设置页。底部锚定批注栏独立于虚拟列表之外，可在冻结当前文件快照的同时将结构化 Markdown 批注填入或入队发送给工作区 Agent。

## 配置与环境

- 支持的 Paseo 版本：`>=0.20.3`。
- 支持的系统：macOS、Linux 与 Windows（跳转 VS Code 会按平台自动查找本机 `code` / `code.cmd` CLI；放弃未跟踪文件在 macOS 上调用 `/usr/bin/trash`，在 Linux 上优先尝试 `gio trash` / `trash-put`，在 Windows 或无回收站环境下弹出永久删除二次确认）。
- 界面语言自动跟随 Paseo 的语言设置（内置英文与简体中文）。
- 可在 Settings -> Plugins -> Git 面板 -> 外观与字体 中按需调整工作区布局开关（默认关闭）、智能提交（Smart Commit，默认关闭）、打开源文件方式（默认 Paseo 内置查看器，可选 VS Code）、底色主题（默认跟随 Paseo）、语法高亮主题（默认自动匹配）、界面与代码字体、字号和行高。

## 能力、数据与限制

- 语法高亮内置 44 种主流编程语言（含 TypeScript、JavaScript、Vue、React、Svelte、Astro、HTML、CSS/SCSS/Less、JSON/YAML/TOML、Python、Go、Rust、Java、Kotlin、Swift、C/C++、C#、PHP、Ruby、SQL、Dart、Lua、Zig、GraphQL、Prisma、Protobuf、Dockerfile、Makefile、HCL、Shell、PowerShell、Batch 等），由 Shiki Oniguruma WASM 引擎按需懒加载，并配套 130+ 精选 Material Icon Theme 文件与目录图标。
- 持久化于 Daemon 主机的插件设置包括：工作区 Explorer 自动布局开关（`autoOpenInExplorer`、`autoCloseNativeChanges` 及按设备隔离的一次性已处理工作区记录）、智能提交开关（`enableSmartCommit`，默认关闭）、打开源文件方式（`paseo` / `vscode`）、面板与代码底色主题（`follow-paseo` / `one-dark-pro` / `vscode-modern`）、代码语法高亮主题（`auto` / `one-dark-pro` / `vscode-plus` / `github`）、界面字体与字号、代码字体与字号及行高倍数。
- 仅在工作区路径边界内读取本地目录、`.vscode/settings.json`、Git 仓库元数据与工作区文件内容；当用户主动确认打开上层父仓库（或工作区 `.vscode/settings.json` 配置 `git.openRepositoryInParentFolders: "always"`）时，读取与 Git 操作范围将扩展至该父仓库根目录内。
- 在 Daemon 主机上按用户操作执行本机 `git`、系统回收站工具（`/usr/bin/trash`、`gio` 或 `trash-put`）与 VS Code CLI（`code` / `code.cmd`）命令。
- 超过 512 KB、超过 5,000 行或单行超过 2,000 字符的文件将自动跳过语法高亮；二进制文件或超过 2 MB 的文件将跳过文本 Diff 计算。
- 点击「填入输入框」或「直接发送」批注时，会将所选文件路径、行号、代码片段与审阅意见交给当前选中的 Paseo 工作区 Agent（若该 Agent 使用远程模型，内容会随对话提示词发送至对应模型提供商）。除用户主动发送的 Agent 批注以及 Fetch、Pull、Push、Sync、发布分支（Publish Branch）访问 Git 远程仓库外，插件不会向其他外部网络服务发送仓库代码或配置数据。
