import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { TextStyle } from "react-native";
import type { ResolvedSyntaxTheme, SurfaceTheme, ThemeMode } from "../shared/contracts";
import { webCodeFontSmoothing } from "./web";

/**
 * 各平台等宽代码字体栈
 */
const MONO_FONT_BY_PLATFORM: Record<PluginHostProps["layout"]["platform"], string> = {
  ios: "Menlo",
  android: "monospace",
  web: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
};

/**
 * 面板与代码视图统一语义配色表（所有页面仅消费此表与 Paseo theme.colors，不在页面写死色值）
 */
export interface DiffPalette {
  /** 是否暗色主题 */
  dark: boolean;
  /** 明暗主题枚举 */
  mode: ThemeMode;
  /** 代码与 Diff 编辑器正文底色 */
  codeBg: string;
  /** 代码默认文字前景色 */
  codeFg: string;
  /** 代码行号默认前景色 */
  lineNumberColor: string;
  /** 代码行号选中/激活态前景色 */
  lineNumberActiveColor: string;
  /** 分栏分隔线与折叠条边框色 */
  gutterBorderColor: string;
  /** 未改动行折叠条背景色 */
  foldBarBg: string;
  /** 新增整行背景色 */
  addedLineBg: string;
  /** 新增词级高亮背景色 */
  addedWordBg: string;
  /** 删除整行背景色 */
  removedLineBg: string;
  /** 删除词级高亮背景色 */
  removedWordBg: string;
  /** 选中行背景色 */
  selectedLineBg: string;
  /** 鼠标悬停行背景色 */
  hoverRowBg: string;
  /** 分栏对侧空缺填充色 */
  fillerColor: string;
  /** 折叠区展开后的弱化背景色 */
  revealedLineBg: string;
  /** 新增标记文字色 */
  addedSignColor: string;
  /** 删除标记文字色 */
  removedSignColor: string;
  /** 主操作按钮（提交/同步）与计数徽标背景色 */
  primaryButtonBg: string;
  /** 主操作按钮按压态背景色 */
  primaryButtonPressedBg: string;
  /** 主操作按钮边框色 */
  primaryButtonBorder: string;
  /** 主操作按钮文字与图标前景色 */
  primaryButtonFg: string;
  /** 提交输入框聚焦边框色 */
  focusBorder: string;
  /** 仓库/顶栏分支图标前景色 */
  branchIconColor: string;
  /** 领先/落后提交与远程同步状态文案色 */
  syncBadgeColor: string;
  /** Git 状态徽章色表 */
  statusColors: {
    /** 修改 M */
    modified: string;
    /** 新增 A / 未跟踪 ? */
    added: string;
    /** 删除 D */
    deleted: string;
    /** 重命名 R / 复制 C */
    renamed: string;
    /** 冲突 U */
    conflict: string;
  };
}

/**
 * 独立底色主题预设结构（不含 dark/mode 元字段）
 */
type SurfaceThemePreset = Omit<DiffPalette, "dark" | "mode">;

/**
 * 非跟随模式下的独立底色主题预设注册表（按主题 ID + 明暗模式组织，新增主题只需扩展此表）
 */
const CUSTOM_SURFACE_PRESETS: Readonly<
  Record<Exclude<SurfaceTheme, "follow-paseo">, Readonly<Record<ThemeMode, SurfaceThemePreset>>>
> = {
  "one-dark-pro": {
    dark: {
      codeBg: "#282c34",
      codeFg: "#abb2bf",
      lineNumberColor: "#495162",
      lineNumberActiveColor: "#abb2bf",
      gutterBorderColor: "#333842",
      foldBarBg: "#21252b",
      addedLineBg: "rgba(152, 195, 121, 0.14)",
      addedWordBg: "rgba(152, 195, 121, 0.30)",
      removedLineBg: "rgba(224, 108, 117, 0.15)",
      removedWordBg: "rgba(224, 108, 117, 0.32)",
      selectedLineBg: "rgba(103, 118, 150, 0.28)",
      hoverRowBg: "rgba(255, 255, 255, 0.045)",
      fillerColor: "rgba(171, 178, 191, 0.12)",
      revealedLineBg: "rgba(171, 178, 191, 0.07)",
      addedSignColor: "#98c379",
      removedSignColor: "#e06c75",
      primaryButtonBg: "#404754",
      primaryButtonPressedBg: "#4d5565",
      primaryButtonBorder: "transparent",
      primaryButtonFg: "#ffffff",
      focusBorder: "#5c677d",
      branchIconColor: "#7f848e",
      syncBadgeColor: "#61afef",
      statusColors: {
        modified: "#e5c07b",
        added: "#98c379",
        deleted: "#e06c75",
        renamed: "#61afef",
        conflict: "#e06c75",
      },
    },
    light: {
      codeBg: "#fafafa",
      codeFg: "#383a42",
      lineNumberColor: "#9d9d9f",
      lineNumberActiveColor: "#383a42",
      gutterBorderColor: "#e5e5e6",
      foldBarBg: "#f0f0f1",
      addedLineBg: "rgba(80, 161, 79, 0.12)",
      addedWordBg: "rgba(80, 161, 79, 0.26)",
      removedLineBg: "rgba(228, 86, 73, 0.12)",
      removedWordBg: "rgba(228, 86, 73, 0.26)",
      selectedLineBg: "rgba(160, 161, 167, 0.24)",
      hoverRowBg: "rgba(0, 0, 0, 0.04)",
      fillerColor: "rgba(56, 58, 66, 0.10)",
      revealedLineBg: "rgba(157, 157, 159, 0.12)",
      addedSignColor: "#50a14f",
      removedSignColor: "#e45649",
      primaryButtonBg: "#4b5563",
      primaryButtonPressedBg: "#374151",
      primaryButtonBorder: "transparent",
      primaryButtonFg: "#ffffff",
      focusBorder: "#6b7280",
      branchIconColor: "#696c77",
      syncBadgeColor: "#4078f2",
      statusColors: {
        modified: "#c18401",
        added: "#50a14f",
        deleted: "#e45649",
        renamed: "#4078f2",
        conflict: "#e45649",
      },
    },
  },
  "vscode-modern": {
    dark: {
      codeBg: "#1e1e1e",
      codeFg: "#cccccc",
      lineNumberColor: "#6e7681",
      lineNumberActiveColor: "#cccccc",
      gutterBorderColor: "#2b2b2b",
      foldBarBg: "#252526",
      addedLineBg: "rgba(46, 160, 67, 0.16)",
      addedWordBg: "rgba(63, 185, 80, 0.34)",
      removedLineBg: "rgba(248, 81, 73, 0.16)",
      removedWordBg: "rgba(248, 81, 73, 0.34)",
      selectedLineBg: "rgba(56, 139, 253, 0.22)",
      hoverRowBg: "rgba(255, 255, 255, 0.055)",
      fillerColor: "rgba(204, 204, 204, 0.14)",
      revealedLineBg: "rgba(116, 116, 116, 0.12)",
      addedSignColor: "#3fb950",
      removedSignColor: "#f85149",
      primaryButtonBg: "#0078d4",
      primaryButtonPressedBg: "#026ec1",
      primaryButtonBorder: "transparent",
      primaryButtonFg: "#ffffff",
      focusBorder: "#0078d4",
      branchIconColor: "#9d9d9d",
      syncBadgeColor: "#3794ff",
      statusColors: {
        modified: "#e2c08d",
        added: "#73c991",
        deleted: "#f14c4c",
        renamed: "#73c991",
        conflict: "#e4676b",
      },
    },
    light: {
      codeBg: "#ffffff",
      codeFg: "#3b3b3b",
      lineNumberColor: "#6e7681",
      lineNumberActiveColor: "#1f1f1f",
      gutterBorderColor: "#e5e5e5",
      foldBarBg: "#f3f3f3",
      addedLineBg: "rgba(46, 160, 67, 0.13)",
      addedWordBg: "rgba(46, 160, 67, 0.28)",
      removedLineBg: "rgba(248, 81, 73, 0.13)",
      removedWordBg: "rgba(248, 81, 73, 0.28)",
      selectedLineBg: "rgba(9, 105, 218, 0.14)",
      hoverRowBg: "rgba(0, 0, 0, 0.045)",
      fillerColor: "rgba(34, 34, 34, 0.10)",
      revealedLineBg: "rgba(184, 184, 184, 0.14)",
      addedSignColor: "#1a7f37",
      removedSignColor: "#cf222e",
      primaryButtonBg: "#005fb8",
      primaryButtonPressedBg: "#0258a8",
      primaryButtonBorder: "transparent",
      primaryButtonFg: "#ffffff",
      focusBorder: "#005fb8",
      branchIconColor: "#616161",
      syncBadgeColor: "#005fb8",
      statusColors: {
        modified: "#895503",
        added: "#1a7f37",
        deleted: "#cf222e",
        renamed: "#0969da",
        conflict: "#cf222e",
      },
    },
  },
};

/**
 * 设置页代码块实时预览使用的语法 Token 配色结构
 */
export interface SyntaxPreviewColors {
  /** HTML/Vue 标签名 */
  tag: string;
  /** 标签属性名 */
  attr: string;
  /** 运算符 */
  operator: string;
  /** 字符串字面量 */
  string: string;
  /** 关键字 */
  keyword: string;
  /** 变量名 */
  variable: string;
  /** 函数名 */
  fn: string;
  /** 类型标识 */
  type: string;
  /** 数字字面量 */
  number: string;
  /** 注释 */
  comment: string;
}

/**
 * 各语法主题在设置页预览块的代表配色映射表（集中管理，页面不写死任何色值）
 */
const SYNTAX_PREVIEW_TABLE: Readonly<
  Record<ResolvedSyntaxTheme, Readonly<Record<ThemeMode, SyntaxPreviewColors>>>
> = {
  "one-dark-pro": {
    dark: {
      tag: "#e06c75",
      attr: "#d19a66",
      operator: "#56b6c2",
      string: "#98c379",
      keyword: "#c678dd",
      variable: "#e5c07b",
      fn: "#61afef",
      type: "#e5c07b",
      number: "#d19a66",
      comment: "#7f848e",
    },
    light: {
      tag: "#e45649",
      attr: "#986801",
      operator: "#0184bc",
      string: "#50a14f",
      keyword: "#a626a4",
      variable: "#c18401",
      fn: "#4078f2",
      type: "#c18401",
      number: "#986801",
      comment: "#a0a1a7",
    },
  },
  "vscode-plus": {
    dark: {
      tag: "#569cd6",
      attr: "#9cdcfe",
      operator: "#d4d4d4",
      string: "#ce9178",
      keyword: "#569cd6",
      variable: "#4fc1ff",
      fn: "#dcdcaa",
      type: "#4ec9b0",
      number: "#b5cea8",
      comment: "#6a9955",
    },
    light: {
      tag: "#800000",
      attr: "#e50000",
      operator: "#000000",
      string: "#a31515",
      keyword: "#0000ff",
      variable: "#0070c1",
      fn: "#795e26",
      type: "#267f99",
      number: "#098658",
      comment: "#008000",
    },
  },
  github: {
    dark: {
      tag: "#7ee787",
      attr: "#79c0ff",
      operator: "#ff7b72",
      string: "#a5d6ff",
      keyword: "#ff7b72",
      variable: "#79c0ff",
      fn: "#d2a8ff",
      type: "#ffa657",
      number: "#79c0ff",
      comment: "#8b949e",
    },
    light: {
      tag: "#116329",
      attr: "#0550ae",
      operator: "#cf222e",
      string: "#0a3069",
      keyword: "#cf222e",
      variable: "#0550ae",
      fn: "#8250df",
      type: "#953800",
      number: "#0550ae",
      comment: "#6e7781",
    },
  },
};

/**
 * 读取指定语法主题在对应明暗模式下的设置页预览配色
 */
export function getSyntaxPreviewColors(
  syntaxTheme: ResolvedSyntaxTheme,
  mode: ThemeMode,
): SyntaxPreviewColors {
  return SYNTAX_PREVIEW_TABLE[syntaxTheme][mode];
}

/**
 * 根据十六进制颜色亮度判断是否为暗色主题（Paseo theme 不暴露 mode 字段）
 */
export function isDarkHexColor(hexColor: string): boolean {
  const match = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(hexColor.trim());
  if (!match) return true;
  const raw = match[1];
  const full = raw.length === 3 ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2] : raw;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance < 0.5;
}

/**
 * 根据 Paseo 宿主主题与插件底色配置构建统一语义配色表
 * - follow-paseo（默认）：所有底色、行号、分隔线、折叠条与主按钮均直接取自 Paseo theme.colors，实现无感融合；
 * - 独立主题（如 one-dark-pro / vscode-modern）：从集中预设表读取对应明暗色板。
 */
export function buildDiffPalette(
  theme: PluginHostProps["theme"],
  surfaceTheme: SurfaceTheme = "follow-paseo",
): DiffPalette {
  const c = theme.colors;
  const dark = isDarkHexColor(c.surface0);
  const mode: ThemeMode = dark ? "dark" : "light";

  if (surfaceTheme !== "follow-paseo") {
    return {
      dark,
      mode,
      ...CUSTOM_SURFACE_PRESETS[surfaceTheme][mode],
    };
  }

  // follow-paseo：容器与按钮完全跟随 Paseo 宿主主题色，仅 Diff 增删与 Git 状态保留清晰语义色
  const semanticBase = CUSTOM_SURFACE_PRESETS["one-dark-pro"][mode];
  return {
    dark,
    mode,
    codeBg: c.surface0,
    codeFg: c.foreground,
    lineNumberColor: c.foregroundMuted,
    lineNumberActiveColor: c.foreground,
    gutterBorderColor: c.border,
    foldBarBg: c.surface1,
    addedLineBg: semanticBase.addedLineBg,
    addedWordBg: semanticBase.addedWordBg,
    removedLineBg: semanticBase.removedLineBg,
    removedWordBg: semanticBase.removedWordBg,
    selectedLineBg: semanticBase.selectedLineBg,
    hoverRowBg: semanticBase.hoverRowBg,
    fillerColor: semanticBase.fillerColor,
    revealedLineBg: semanticBase.revealedLineBg,
    addedSignColor: semanticBase.addedSignColor,
    removedSignColor: semanticBase.removedSignColor,
    primaryButtonBg: c.surface2,
    primaryButtonPressedBg: c.surface1,
    primaryButtonBorder: c.border,
    primaryButtonFg: c.foreground,
    focusBorder: c.foregroundMuted,
    branchIconColor: c.foregroundMuted,
    syncBadgeColor: c.foregroundMuted,
    statusColors: semanticBase.statusColors,
  };
}

/**
 * 获取代码展示区的标准等宽文本样式
 */
export function buildCodeTextStyle(
  platform: PluginHostProps["layout"]["platform"],
  compact: boolean,
): TextStyle & { fontFamily: string; fontSize: number; lineHeight: number } {
  const fontSize = compact ? 12 : 13;
  const lineHeight = compact ? 19 : 21;
  return {
    fontFamily: MONO_FONT_BY_PLATFORM[platform],
    fontSize,
    lineHeight,
    ...webCodeFontSmoothing(),
  };
}

/**
 * 根据 Git 单字母状态码返回对应的语义高亮颜色
 */
export function getGitStatusColor(status: string, palette: DiffPalette): string {
  switch (status) {
    case "M":
    case "T":
      return palette.statusColors.modified;
    case "A":
    case "?":
      return palette.statusColors.added;
    case "D":
      return palette.statusColors.deleted;
    case "R":
    case "C":
      return palette.statusColors.renamed;
    case "U":
      return palette.statusColors.conflict;
    default:
      return palette.statusColors.modified;
  }
}
