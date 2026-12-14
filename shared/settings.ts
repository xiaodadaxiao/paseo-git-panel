import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { openFileTargetSchema, surfaceThemeSchema, syntaxThemePreferenceSchema } from "./contracts";

/**
 * Git 面板外观、主题、字体与交互配置 Zod 模型
 */
export const appearanceSettingsSchema = z.object({
  /** 打开源文件时的目标查看器（默认在 Paseo 内置查看器中打开，可选本机 VS Code） */
  openFileTarget: openFileTargetSchema.default("paseo"),
  /** 是否在工作区 Explorer 栏中自动默认打开 Git 面板（不展开已隐藏的侧边栏，默认关闭） */
  autoOpenInExplorer: z.boolean().default(false),
  /** 是否自动关闭工作区 Explorer 栏中 Paseo 原生的「更改」面板（默认关闭） */
  autoCloseNativeChanges: z.boolean().default(false),
  /** 是否启用智能提交（无已暂存更改时允许主按钮直接暂存全部更改并提交，默认关闭） */
  enableSmartCommit: z.boolean().default(false),
  /** 面板与代码编辑器底色主题（默认跟随当前 Paseo 主题） */
  surfaceTheme: surfaceThemeSchema.default("follow-paseo"),
  /** 代码语法高亮主题（默认按底色主题自动匹配，并随 Paseo 明暗切换） */
  syntaxTheme: syntaxThemePreferenceSchema.default("auto"),
  /** 面板界面字体族（留空则继承 Paseo 全局界面字体） */
  uiFontFamily: z.string().default(""),
  /** 面板界面基准字号（px） */
  uiFontSize: z.enum(["12", "13", "14", "15", "16"]).default("13"),
  /** 代码预览与 Diff 字体族（留空则使用系统默认等宽字体栈） */
  codeFontFamily: z.string().default(""),
  /** 代码预览与 Diff 字号（px） */
  codeFontSize: z.enum(["11", "12", "13", "14", "15", "16", "17", "18", "20"]).default("13"),
  /** 代码行高倍数 */
  codeLineHeightRatio: z.enum(["1.4", "1.5", "1.6", "1.7"]).default("1.5"),
});

/** Git 面板外观、主题、字体与交互配置值类型 */
export type AppearanceSettingsValues = z.infer<typeof appearanceSettingsSchema>;

/** 默认外观、主题、字体与交互配置值（默认跟随 Paseo 主题/字体并在 Paseo 内打开源文件，自动布局开关默认关闭） */
export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettingsValues = {
  openFileTarget: "paseo",
  autoOpenInExplorer: false,
  autoCloseNativeChanges: false,
  enableSmartCommit: false,
  surfaceTheme: "follow-paseo",
  syntaxTheme: "auto",
  uiFontFamily: "",
  uiFontSize: "13",
  codeFontFamily: "",
  codeFontSize: "13",
  codeLineHeightRatio: "1.5",
};

/**
 * 持久化插件设置契约（存储于当前 Paseo Daemon 主机，重启与多客户端保持一致）
 */
export const appearanceSettings = defineSettings({
  id: "appearance",
  scope: "host",
  version: 1,
  schema: appearanceSettingsSchema,
});

/**
 * 单个客户端桶内记录的已自动处理工作区 ID 集合模型
 */
export const autoLayoutBucketSchema = z.object({
  /** 已自动执行过“默认打开 Git 面板”的工作区 ID 列表 */
  opened: z.array(z.string()).default([]),
  /** 已自动执行过“关闭原生更改面板”的工作区 ID 列表 */
  closedChanges: z.array(z.string()).default([]),
});

/** 单个客户端桶的已处理工作区集合类型 */
export type AutoLayoutBucket = z.infer<typeof autoLayoutBucketSchema>;

/**
 * 内部自动布局已处理工作区状态持久化模型（供无 localStorage 的移动端、受限 Web 端及同宿主多安装实例隔离持久化）
 */
export const autoLayoutStateSchema = z.object({
  /** 当前插件安装实例的唯一隔离标识（同 Daemon 多 --id 安装时用于区分 Web 本地存储键） */
  installationScopeId: z.string().default(""),
  /** 按客户端平台桶隔离的已处理工作区映射（键如 "ios" / "android" / "web-restricted"） */
  buckets: z.record(z.string(), autoLayoutBucketSchema).default({}),
});

/** 内部自动布局已处理工作区状态类型 */
export type AutoLayoutStateValues = z.infer<typeof autoLayoutStateSchema>;

/**
 * 内部自动布局已处理工作区持久化文档（不注册设置页 UI，仅用于跨重启保留每工作区一次性处理状态）
 */
export const autoLayoutStateSettings = defineSettings({
  id: "auto-layout-state",
  scope: "host",
  version: 1,
  schema: autoLayoutStateSchema,
});
