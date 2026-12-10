# Git Panel for Paseo

English | [简体中文](./README.zh-CN.md)

A VS Code-style **multi-repository Git, syntax-highlighted Diff, and code viewer plugin** for [Paseo](https://paseo.sh/) (`>= 0.20.3`).

![Git Panel overview with split syntax-highlighted diff and multi-repository Source Control](./assets/screenshot-overview.jpg)

## Features

- **VS Code-Style Multi-Repo Source Control**: Auto-detects single and nested Git repositories, displays a clean flat file list with muted relative paths, 130+ curated Material Icon Theme icons, hover-to-reveal actions, and full Git operations (stage, unstage, discard, commit, amend, fetch/pull/push/sync).
- **Syntax-Highlighted Diff & Code Preview**: Powered by Shiki (`Oniguruma`, 44 mainstream languages loaded lazily on demand) and `vscode-diff` with Auto/Split/Unified views, word-level diff highlights, unchanged-line folding, and VS Code preview-tab semantics (single-click reuse, double-click to pin).
- **Inline AI Review Linkage**: Select single lines or ranges in Diff/Preview and insert or queue structured Markdown annotations directly to workspace agents.
- **Cross-Platform & Bilingual**: Works on macOS, Linux, and Windows, with English and Simplified Chinese UI automatically following Paseo's language setting.
- **Flexible Source File Opening & Themes**: Opens files in Paseo's built-in file viewer by default (or VS Code via `code --goto`) and follows your Paseo theme & fonts out of the box, with presets (`One Dark Pro`, `VS Code Modern`, `GitHub`) under **Settings → Plugins → Git Panel → Appearance & Fonts**.

## Installation

### Let AI Install It

Send this prompt directly to your Paseo / coding agent:

> Install the Paseo plugin from `https://github.com/xiaodadaxiao/paseo-git-panel` (`main` branch), enable plugins if needed, and verify `git-panel` is running.

### Install via CLI

Requires Paseo `>= 0.20.3` with plugins enabled (`code` CLI is optional, only needed for VS Code jump):

```bash
paseo plugin install git:xiaodadaxiao/paseo-git-panel --ref main
```

## Credits & License

- File and folder icons are curated from [material-icon-theme](https://github.com/material-extensions/vscode-material-icon-theme) (MIT License).
- Syntax highlighting powered by [Shiki](https://github.com/shikijs/shiki) (MIT License).
- Diff engine powered by [vscode-diff](https://github.com/vshaxe/vscode-diff).

Licensed under the [MIT License](./LICENSE).
