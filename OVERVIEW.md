# Git Panel

Git Panel provides a VS Code-style multi-repository Source Control panel, syntax-highlighted Diff tabs, highlighted read-only code file previews, inline AI review annotations, configurable themes and fonts, and one-click VS Code jump for Paseo workspaces.

## How it works

The daemon side discovers single and nested Git repositories in the active workspace, schedules bounded status reads, runs Git write operations sequentially per Git common directory, computes line and word diffs with `vscode-diff`, tokenizes files on demand with Shiki (Oniguruma WASM engine) across multiple built-in themes, and launches local VS Code with `--goto`.

The client side renders cross-platform React Native views for the Source Control Explorer panel, parameterized multi-tab Diff views with VS Code preview-tab reuse, highlighted code preview panels, and an Appearance & Fonts settings screen. An anchored review composer bar outside the virtualized list inserts or queues structured Markdown annotations to workspace agents while freezing the active file snapshot.

## Setup

- Supported Paseo version: `>=0.20.3`.
- Supported OS: macOS, Linux, and Windows (VS Code jump auto-detects the local `code` / `code.cmd` CLI on each platform; discarding untracked files uses `/usr/bin/trash` on macOS and `gio trash` / `trash-put` on Linux, falling back to an explicit permanent-delete confirmation on Windows or headless hosts).
- UI language automatically follows Paseo's language setting (English and Simplified Chinese built in).
- Optional workspace layout, commit behavior, and appearance settings are available under Settings -> Plugins -> Git Panel -> Appearance & Fonts (Explorer auto-layout toggles and Smart Commit are off by default; open file target defaults to Paseo's built-in file viewer, surface theme defaults to Follow Paseo, syntax theme defaults to Auto, and UI font defaults to Paseo's host font).

## Capabilities and limits

- Syntax highlighting supports 44 mainstream languages loaded lazily on demand via Shiki's Oniguruma WASM engine (including TypeScript, JavaScript, Vue, React, Svelte, Astro, HTML, CSS/SCSS/Less, JSON/YAML/TOML, Python, Go, Rust, Java, Kotlin, Swift, C/C++, C#, PHP, Ruby, SQL, Dart, Lua, Zig, GraphQL, Prisma, Protobuf, Dockerfile, Makefile, HCL, Shell, PowerShell, and Batch), paired with 130+ curated Material Icon Theme file and folder icons.
- Settings stored on the daemon host: workspace Explorer auto-layout toggles (`autoOpenInExplorer`, `autoCloseNativeChanges`, plus per-device processed-workspace tracking for one-time layout application), Smart Commit (`enableSmartCommit`, off by default), open file target (`paseo`, `vscode`), surface theme (`follow-paseo`, `one-dark-pro`, `vscode-modern`), syntax highlight theme (`auto`, `one-dark-pro`, `vscode-plus`, `github`), UI font family and size, and code font family, size, and line height ratio.
- Reads local workspace directories, `.vscode/settings.json`, Git repository metadata, and working tree files within workspace boundaries. When the user explicitly opens an enclosing parent repository (or `.vscode/settings.json` sets `git.openRepositoryInParentFolders` to `"always"`), read and Git actions also apply within that parent repository root.
- Runs local `git`, system trash tools (`/usr/bin/trash`, `gio`, or `trash-put`), and VS Code CLI (`code` / `code.cmd`) commands on the daemon host.
- Skips syntax highlighting on files larger than 512 KB, over 5,000 lines, or with lines longer than 2,000 characters, and skips text diffing on binary files or files larger than 2 MB.
- Sending or inserting an inline review annotation hands the selected file path, line numbers, code snippet, and comment to the chosen Paseo workspace agent (which may transmit that prompt to the agent's configured remote AI provider). Aside from user-triggered agent annotations and Git remote operations (Fetch, Pull, Push, Sync, and Publish Branch), the plugin does not transmit repository contents or settings to external network services.
