import { type PluginSurfaceProps, useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { resolveSyntaxTheme } from "../../shared/contracts";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  appearanceSettings,
  type AppearanceSettingsValues,
} from "../../shared/settings";
import { resolveFontFamilyValue } from "../hooks/useAppearanceConfig";
import { messages } from "../i18n";
import { buildCodeTextStyle, buildDiffPalette, getSyntaxPreviewColors } from "../theme";
import type { ApplyAllWorkspacesSummary, AutoLayoutPreferences } from "../workspaceAutoLayout";

/**
 * Git 面板设置页入参
 */
export interface SettingsScreenProps extends PluginSurfaceProps {
  /** 立即将当前工作区布局偏好应用到全部活跃工作区的回调 */
  onApplyLayoutNow?: (prefs: AutoLayoutPreferences) => Promise<ApplyAllWorkspacesSummary>;
}

/**
 * Git 面板插件设置页（位于 Paseo Settings -> Plugins -> Git Panel）
 */
export function SettingsScreen({ theme, layout, onApplyLayoutNow }: SettingsScreenProps) {
  const settings = useSettings(appearanceSettings);
  const toast = useToast();
  const { t } = useTranslation(messages);

  /** 打开源文件方式下拉选项 */
  const openFileTargetOptions = useMemo(
    () => [
      { label: t("settings.openTargetPaseo"), value: "paseo" as const },
      { label: t("settings.openTargetVscode"), value: "vscode" as const },
    ],
    [t],
  );

  /** 面板与代码编辑器底色主题下拉选项 */
  const surfaceThemeOptions = useMemo(
    () => [
      { label: t("settings.surfaceThemeFollow"), value: "follow-paseo" as const },
      { label: t("settings.surfaceThemeOneDark"), value: "one-dark-pro" as const },
      { label: t("settings.surfaceThemeVscode"), value: "vscode-modern" as const },
    ],
    [t],
  );

  /** 代码语法高亮主题下拉选项 */
  const syntaxThemeOptions = useMemo(
    () => [
      { label: t("settings.syntaxThemeAuto"), value: "auto" as const },
      { label: t("settings.syntaxThemeOneDark"), value: "one-dark-pro" as const },
      { label: t("settings.syntaxThemeVscode"), value: "vscode-plus" as const },
      { label: t("settings.syntaxThemeGithub"), value: "github" as const },
    ],
    [t],
  );

  /** 代码字号下拉选项 */
  const codeFontSizeOptions = useMemo(
    () => [
      { label: "11 px", value: "11" as const },
      { label: "12 px", value: "12" as const },
      { label: t("settings.sizeDefault", { size: "13" }), value: "13" as const },
      { label: "14 px", value: "14" as const },
      { label: "15 px", value: "15" as const },
      { label: "16 px", value: "16" as const },
      { label: "17 px", value: "17" as const },
      { label: "18 px", value: "18" as const },
      { label: "20 px", value: "20" as const },
    ],
    [t],
  );

  /** 代码行高倍数选项 */
  const lineHeightOptions = useMemo(
    () => [
      { label: t("settings.lineHeightCompact"), value: "1.4" as const },
      { label: t("settings.lineHeightDefault"), value: "1.5" as const },
      { label: t("settings.lineHeightRelaxed"), value: "1.6" as const },
      { label: t("settings.lineHeightLoose"), value: "1.7" as const },
    ],
    [t],
  );

  /** 面板界面字号选项 */
  const uiFontSizeOptions = useMemo(
    () => [
      { label: t("settings.sizeCompact", { size: "12" }), value: "12" as const },
      { label: t("settings.sizeDefault", { size: "13" }), value: "13" as const },
      { label: t("settings.sizeMedium", { size: "14" }), value: "14" as const },
      { label: t("settings.sizeLarge", { size: "15" }), value: "15" as const },
      { label: t("settings.sizeXL", { size: "16" }), value: "16" as const },
    ],
    [t],
  );

  const codeFontInputRef = useRef<SettingsInputHandle>(null);
  const uiFontInputRef = useRef<SettingsInputHandle>(null);

  const [codeFontDraft, setCodeFontDraft] = useState("");
  const [uiFontDraft, setUiFontDraft] = useState("");
  const [applyingLayout, setApplyingLayout] = useState(false);
  const syncedRevisionRef = useRef<string | null>(null);

  // 首次就绪或外部重载/重置配置时同步输入框文本
  useEffect(() => {
    if (settings.status !== "ready") return;
    if (syncedRevisionRef.current === settings.revision) return;
    syncedRevisionRef.current = settings.revision;
    setCodeFontDraft(settings.values.codeFontFamily);
    setUiFontDraft(settings.values.uiFontFamily);
    codeFontInputRef.current?.replaceText(settings.values.codeFontFamily);
    uiFontInputRef.current?.replaceText(settings.values.uiFontFamily);
  }, [settings]);

  const currentValues =
    settings.status === "ready" ? settings.values : DEFAULT_APPEARANCE_SETTINGS;

  // 实时计算预览效果（包含尚未点击保存的输入框草稿，所见即所得）
  const previewStyles = useMemo(() => {
    const baseCode = buildCodeTextStyle(layout.platform, layout.compact);
    const codeSize = Number(currentValues.codeFontSize) || 13;
    const ratio = Number(currentValues.codeLineHeightRatio) || 1.5;
    const codeLineHeight = Math.round(codeSize * ratio);
    const codeFamily = resolveFontFamilyValue(codeFontDraft, baseCode.fontFamily, layout.platform);

    const uiSize = Number(currentValues.uiFontSize) || 13;
    const uiTrimmed = uiFontDraft.trim();
    const uiFamily = uiTrimmed
      ? resolveFontFamilyValue(
          uiTrimmed,
          "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          layout.platform,
        )
      : undefined;

    return {
      codeText: {
        fontFamily: codeFamily,
        fontSize: codeSize,
        lineHeight: codeLineHeight,
      },
      uiText: {
        ...(uiFamily ? { fontFamily: uiFamily } : {}),
        fontSize: uiSize,
      },
    };
  }, [
    codeFontDraft,
    currentValues.codeFontSize,
    currentValues.codeLineHeightRatio,
    currentValues.uiFontSize,
    layout.compact,
    layout.platform,
    uiFontDraft,
  ]);

  const diffPalette = useMemo(
    () => buildDiffPalette(theme, currentValues.surfaceTheme),
    [theme, currentValues.surfaceTheme],
  );
  const resolvedSyntaxTheme = resolveSyntaxTheme(
    currentValues.surfaceTheme,
    currentValues.syntaxTheme,
  );
  const syntaxPreview = useMemo(
    () => getSyntaxPreviewColors(resolvedSyntaxTheme, diffPalette.mode),
    [diffPalette.mode, resolvedSyntaxTheme],
  );

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
          {t("settings.loadFailed", { error: settings.error })}
        </Text>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("settings.invalidSection")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.invalidLabel")}
            hint={settings.error}
            actionLabel={t("settings.resetToDefaultBtn")}
            disabled={settings.saving}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const savePatch = async (patch: Partial<AppearanceSettingsValues>, successTip?: string) => {
    const nextValues: AppearanceSettingsValues = {
      ...settings.values,
      ...patch,
    };
    const ok = await settings.save(nextValues, settings.revision);
    if (ok && successTip) {
      toast.show(successTip, { variant: "success" });
    } else if (!ok) {
      toast.error(settings.saveError ?? t("settings.saveFailed"));
    }
  };

  const hasFontNameDirty =
    codeFontDraft.trim() !== settings.values.codeFontFamily.trim() ||
    uiFontDraft.trim() !== settings.values.uiFontFamily.trim();
  const hasAnyLayoutSwitchOn =
    settings.values.autoOpenInExplorer || settings.values.autoCloseNativeChanges;

  const handleApplyLayoutNow = async () => {
    if (!onApplyLayoutNow || !hasAnyLayoutSwitchOn || applyingLayout) return;
    setApplyingLayout(true);
    try {
      const summary = await onApplyLayoutNow({
        autoOpenInExplorer: settings.values.autoOpenInExplorer,
        autoCloseNativeChanges: settings.values.autoCloseNativeChanges,
      });
      if (summary.cancelled) {
        return;
      }
      if (summary.skippedCount > 0) {
        if (summary.openedCount === 0 && summary.closedCount === 0) {
          toast.show(
            t("settings.applyLayoutPendingOnlyToast", {
              pending: summary.skippedCount,
              total: summary.total,
            }),
            { variant: "info" },
          );
        } else {
          toast.show(
            t("settings.applyLayoutPartialToast", {
              opened: summary.openedCount,
              closed: summary.closedCount,
              pending: summary.skippedCount,
            }),
            { variant: "warning" },
          );
        }
      } else if (summary.openedCount === 0 && summary.closedCount === 0) {
        toast.show(t("settings.applyLayoutNoopToast", { total: summary.total }), {
          variant: "info",
        });
      } else {
        toast.show(
          t("settings.applyLayoutDoneToast", {
            opened: summary.openedCount,
            closed: summary.closedCount,
          }),
          { variant: "success" },
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : t("common.unknownError");
      toast.error(t("settings.applyLayoutFailedToast", { error: message }));
    } finally {
      setApplyingLayout(false);
    }
  };

  const c = theme.colors;

  return (
    <View>
      {/* 工作区布局与默认展示设置 */}
      <SettingsSection title={t("settings.sectionWorkspaceLayout")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.autoOpenExplorerLabel")}
            hint={t("settings.autoOpenExplorerHint")}
            value={settings.values.autoOpenInExplorer}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ autoOpenInExplorer: value })}
          />
          <SettingsSwitch
            label={t("settings.autoCloseChangesLabel")}
            hint={t("settings.autoCloseChangesHint")}
            value={settings.values.autoCloseNativeChanges}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ autoCloseNativeChanges: value })}
          />
          {onApplyLayoutNow ? (
            <SettingsAction
              label={t("settings.applyLayoutNowLabel")}
              hint={
                hasAnyLayoutSwitchOn
                  ? t("settings.applyLayoutNowHint")
                  : t("settings.applyLayoutNowDisabledHint")
              }
              actionLabel={
                applyingLayout
                  ? t("settings.applyingLayoutBtn")
                  : t("settings.applyLayoutNowBtn")
              }
              disabled={settings.saving || applyingLayout || !hasAnyLayoutSwitchOn}
              onPress={() => void handleApplyLayoutNow()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* Git 提交行为设置 */}
      <SettingsSection title={t("settings.sectionGitBehavior")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.enableSmartCommitLabel")}
            hint={t("settings.enableSmartCommitHint")}
            value={settings.values.enableSmartCommit}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ enableSmartCommit: value })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 主题与配色设置 */}
      <SettingsSection title={t("settings.sectionThemeAndOpen")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.openTargetLabel")}
            hint={t("settings.openTargetHint")}
            value={settings.values.openFileTarget}
            options={openFileTargetOptions}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ openFileTarget: value })}
          />
          <SettingsSelect
            label={t("settings.surfaceThemeLabel")}
            hint={t("settings.surfaceThemeHint")}
            value={settings.values.surfaceTheme}
            options={surfaceThemeOptions}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ surfaceTheme: value })}
          />
          <SettingsSelect
            label={t("settings.syntaxThemeLabel")}
            hint={t("settings.syntaxThemeHint")}
            value={settings.values.syntaxTheme}
            options={syntaxThemeOptions}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ syntaxTheme: value })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 代码与 Diff 字体设置 */}
      <SettingsSection title={t("settings.sectionCodeFont")}>
        <SettingsCard>
          <SettingsInput
            ref={codeFontInputRef}
            label={t("settings.codeFontLabel")}
            hint={t("settings.codeFontHint")}
            placeholder={t("settings.codeFontPlaceholder")}
            initialValue={settings.values.codeFontFamily}
            disabled={settings.saving}
            onChangeText={setCodeFontDraft}
          />
          <SettingsSelect
            label={t("settings.codeFontSizeLabel")}
            hint={t("settings.codeFontSizeHint")}
            value={settings.values.codeFontSize}
            options={codeFontSizeOptions}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ codeFontSize: value })}
          />
          <SettingsSelect
            label={t("settings.lineHeightLabel")}
            hint={t("settings.lineHeightHint")}
            value={settings.values.codeLineHeightRatio}
            options={lineHeightOptions}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ codeLineHeightRatio: value })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 面板界面字体设置 */}
      <SettingsSection title={t("settings.sectionUiFont")}>
        <SettingsCard>
          <SettingsInput
            ref={uiFontInputRef}
            label={t("settings.uiFontLabel")}
            hint={t("settings.uiFontHint")}
            placeholder={t("settings.uiFontPlaceholder")}
            initialValue={settings.values.uiFontFamily}
            disabled={settings.saving}
            onChangeText={setUiFontDraft}
          />
          <SettingsSelect
            label={t("settings.uiFontSizeLabel")}
            hint={t("settings.uiFontSizeHint")}
            value={settings.values.uiFontSize}
            options={uiFontSizeOptions}
            disabled={settings.saving}
            onValueChange={(value) => void savePatch({ uiFontSize: value })}
          />
          <SettingsAction
            label={t("settings.applyFontsLabel")}
            hint={hasFontNameDirty ? t("settings.applyFontsDirtyHint") : t("settings.applyFontsCleanHint")}
            actionLabel={settings.saving ? t("settings.savingFontsBtn") : t("settings.saveFontsBtn")}
            disabled={settings.saving || !hasFontNameDirty}
            onPress={() =>
              void savePatch(
                {
                  codeFontFamily: codeFontDraft.trim(),
                  uiFontFamily: uiFontDraft.trim(),
                },
                t("settings.fontsSavedToast"),
              )
            }
          />
        </SettingsCard>
      </SettingsSection>

      {/* 实时效果预览 */}
      <SettingsSection title={t("settings.sectionPreview")}>
        <SettingsCard>
          <View style={{ padding: 12 }}>
            <Text style={[previewStyles.uiText, { color: c.foreground, fontWeight: "600", marginBottom: 4 }]}>
              {t("settings.previewTitle")}
            </Text>
            <Text
              style={[
                previewStyles.uiText,
                {
                  fontSize: Math.max(10, (previewStyles.uiText.fontSize ?? 13) - 1),
                  color: c.foregroundMuted,
                  marginBottom: 10,
                },
              ]}
            >
              {t("settings.previewSubtitle")}
            </Text>
            <View
              style={{
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: diffPalette.gutterBorderColor,
                backgroundColor: diffPalette.codeBg,
              }}
            >
              <Text style={[previewStyles.codeText, { color: diffPalette.codeFg }]}>
                <Text style={{ color: diffPalette.lineNumberColor }}>{"1  "}</Text>
                <Text style={{ color: syntaxPreview.tag }}>{"<script "}</Text>
                <Text style={{ color: syntaxPreview.attr }}>{"setup lang"}</Text>
                <Text style={{ color: syntaxPreview.operator }}>{"="}</Text>
                <Text style={{ color: syntaxPreview.string }}>{'"ts"'}</Text>
                <Text style={{ color: syntaxPreview.tag }}>{">"}</Text>
              </Text>
              <Text style={[previewStyles.codeText, { color: diffPalette.codeFg }]}>
                <Text style={{ color: diffPalette.lineNumberColor }}>{"2  "}</Text>
                <Text style={{ color: syntaxPreview.keyword }}>{"const "}</Text>
                <Text style={{ color: syntaxPreview.variable }}>{"score"}</Text>
                <Text style={{ color: syntaxPreview.operator }}>{" = "}</Text>
                <Text style={{ color: syntaxPreview.fn }}>{"ref"}</Text>
                <Text style={{ color: diffPalette.codeFg }}>{"<"}</Text>
                <Text style={{ color: syntaxPreview.type }}>{"number"}</Text>
                <Text style={{ color: diffPalette.codeFg }}>{">("}</Text>
                <Text style={{ color: syntaxPreview.number }}>{"1024"}</Text>
                <Text style={{ color: diffPalette.codeFg }}>{"); "}</Text>
                <Text style={{ color: syntaxPreview.comment, fontStyle: "italic" }}>
                  {t("settings.previewComment")}
                </Text>
              </Text>
              <Text style={[previewStyles.codeText, { color: diffPalette.codeFg }]}>
                <Text style={{ color: diffPalette.lineNumberColor }}>{"3  "}</Text>
                <Text style={{ color: syntaxPreview.tag }}>{"</script>"}</Text>
              </Text>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* 重置配置 */}
      <SettingsSection title={t("settings.sectionReset")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.resetLabel")}
            hint={t("settings.resetHint")}
            actionLabel={t("settings.resetBtn")}
            disabled={settings.saving}
            onPress={async () => {
              const ok = await settings.reset();
              if (ok) {
                toast.show(t("settings.resetSuccessToast"), { variant: "success" });
              } else {
                toast.error(settings.saveError ?? t("settings.resetFailedToast"));
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? (
        <Text style={{ color: c.statusDanger, fontSize: 12, paddingHorizontal: 12, marginTop: 8 }}>
          {t("settings.saveError", { error: settings.saveError })}
        </Text>
      ) : null}
    </View>
  );
}
