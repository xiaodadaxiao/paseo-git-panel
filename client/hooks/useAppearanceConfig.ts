import { type PluginHostProps, useSettings } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useRef } from "react";
import type { TextStyle } from "react-native";
import { type OpenFileTarget, type ResolvedSyntaxTheme, resolveSyntaxTheme } from "../../shared/contracts";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  appearanceSettings,
  type AppearanceSettingsValues,
} from "../../shared/settings";
import { type DiffPalette, buildCodeTextStyle, buildDiffPalette } from "../theme";

/**
 * 解析后的面板界面字体与字号配置
 */
export interface UiTypographyConfig {
  /** 可选覆盖的界面字体样式（未配置时为空对象，保持继承 Paseo 全局界面字体） */
  fontStyle: TextStyle;
  /** 标题字号 */
  title: number;
  /** 正文/文件名/按钮字号 */
  body: number;
  /** 辅助信息/路径/副标题字号 */
  meta: number;
  /** 徽章/小标签字号 */
  badge: number;
  /** 面板大号图标尺寸（顶栏标题图标） */
  iconLg: number;
  /** 面板中号图标尺寸（仓库头、分组操作、提交按钮图标） */
  iconMd: number;
  /** 面板小号图标尺寸（文件行加号/撤回/预览/跳 VS Code/箭头图标） */
  iconSm: number;
  /** 面板极小图标尺寸（迷你标签关闭/刷新图标） */
  iconXs: number;
}

/**
 * 解析后的插件外观与字体配置集合
 */
export interface ResolvedAppearanceConfig {
  /** 原始设置值 */
  values: AppearanceSettingsValues;
  /** 代码与 Diff 文本标准等宽样式 */
  codeStyle: TextStyle & { fontFamily: string; fontSize: number; lineHeight: number };
  /** 面板界面排版配置 */
  ui: UiTypographyConfig;
  /** 根据当前宿主主题与底色配置解析出的语义色板 */
  diffPalette: DiffPalette;
  /** 解析后的 Shiki 代码语法高亮主题标识 */
  syntaxTheme: ResolvedSyntaxTheme;
  /** 打开源文件目标方式（paseo / vscode） */
  openFileTarget: OpenFileTarget;
  /** 是否启用智能提交（无已暂存更改时主按钮允许直接暂存全部并提交） */
  enableSmartCommit: boolean;
  /** 将智能提交设置持久化保存为开启（基于最新 revision 增量保存，避免覆盖其他设置） */
  saveEnableSmartCommit: () => Promise<{
    /** 保存是否成功 */
    ok: boolean;
    /** 失败时的错误信息 */
    error?: string;
  }>;
}

/**
 * 规范化用户输入的自定义字体名，在桌面/Web 端自动拼接兜底字体栈
 */
export function resolveFontFamilyValue(
  customInput: string,
  fallbackStack: string,
  platform: PluginHostProps["layout"]["platform"],
): string {
  const trimmed = customInput.trim();
  if (!trimmed) {
    return fallbackStack;
  }
  // 原生端 react-native 仅支持单个字体族名称
  if (platform !== "web") {
    return trimmed.split(",")[0]?.trim().replace(/^["']|["']$/g, "") || fallbackStack;
  }
  // 若用户输入了单个含空格的字体名且未带引号或逗号，自动加引号确保 CSS font-family 有效
  const formatted =
    !trimmed.includes(",") && !trimmed.includes("'") && !trimmed.includes('"') && /\s/.test(trimmed)
      ? `'${trimmed}'`
      : trimmed;
  return `${formatted}, ${fallbackStack}`;
}

/**
 * 读取插件外观与字体设置，统一计算当前宿主主题与平台下的色板、语法主题、代码样式与界面字号配置
 */
export function useAppearanceConfig(
  theme: PluginHostProps["theme"],
  platform: PluginHostProps["layout"]["platform"],
  compact: boolean,
): ResolvedAppearanceConfig {
  const settings = useSettings(appearanceSettings);
  /** 始终指向最新设置对象，确保弹窗回调内按最新 revision 保存而不覆盖其他配置 */
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const values = settings.status === "ready" ? settings.values : DEFAULT_APPEARANCE_SETTINGS;

  /**
   * 增量持久化开启智能提交（基于最新 revision 提交，避免并发修改时覆盖无关字段）
   */
  const saveEnableSmartCommit = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const current = settingsRef.current;
    if (current.status !== "ready") {
      return { ok: false, error: "Settings not ready" };
    }
    if (current.values.enableSmartCommit) {
      return { ok: true };
    }
    const ok = await current.save(
      {
        ...current.values,
        enableSmartCommit: true,
      },
      current.revision,
    );
    return {
      ok,
      error: ok ? undefined : (settingsRef.current.saveError ?? undefined),
    };
  }, []);

  return useMemo(() => {
    const baseCode = buildCodeTextStyle(platform, compact);
    const parsedCodeSize = Number(values.codeFontSize) || baseCode.fontSize;
    const codeSize = compact ? Math.max(11, parsedCodeSize - 1) : parsedCodeSize;
    const ratio = Number(values.codeLineHeightRatio) || 1.5;
    const codeLineHeight = Math.round(codeSize * ratio);
    const codeFontFamily = resolveFontFamilyValue(values.codeFontFamily, baseCode.fontFamily, platform);

    const baseUiSize = Number(values.uiFontSize) || 13;
    const uiTrimmed = values.uiFontFamily.trim();
    const uiFontStyle: TextStyle = uiTrimmed
      ? {
          fontFamily: resolveFontFamilyValue(
            uiTrimmed,
            "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
            platform,
          ),
        }
      : {};

    const diffPalette = buildDiffPalette(theme, values.surfaceTheme);
    const syntaxTheme = resolveSyntaxTheme(values.surfaceTheme, values.syntaxTheme);

    return {
      values,
      codeStyle: {
        ...baseCode,
        fontFamily: codeFontFamily,
        fontSize: codeSize,
        lineHeight: codeLineHeight,
      },
      ui: {
        fontStyle: uiFontStyle,
        title: baseUiSize + 1,
        body: baseUiSize,
        meta: Math.max(10, baseUiSize - 1),
        badge: Math.max(10, baseUiSize - 2),
        iconLg: baseUiSize + 2,
        iconMd: baseUiSize + 1,
        iconSm: baseUiSize,
        iconXs: Math.max(10, baseUiSize - 2),
      },
      diffPalette,
      syntaxTheme,
      openFileTarget: values.openFileTarget,
      enableSmartCommit: values.enableSmartCommit,
      saveEnableSmartCommit,
    };
  }, [
    compact,
    platform,
    saveEnableSmartCommit,
    theme,
    values.codeFontFamily,
    values.codeFontSize,
    values.codeLineHeightRatio,
    values.enableSmartCommit,
    values.openFileTarget,
    values.surfaceTheme,
    values.syntaxTheme,
    values.uiFontFamily,
    values.uiFontSize,
  ]);
}
