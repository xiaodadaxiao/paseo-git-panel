import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { openFileTargetSchema, surfaceThemeSchema, syntaxThemePreferenceSchema } from "./contracts";

/**
 * Git 面板外观、主题、字体与交互配置 Zod 模型
 */
export const appearanceSettingsSchema = z.object({
  /** 打开源文件时的目标查看器（默认在 Paseo 内置查看器中打开，可选本机 VS Code） */
  openFileTarget: openFileTargetSchema.default("paseo"),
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

/** 默认外观、主题、字体与交互配置值（默认跟随 Paseo 主题/字体并在 Paseo 内打开源文件） */
export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettingsValues = {
  openFileTarget: "paseo",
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
