import {
  type PluginHostProps,
  type PluginTab,
  type PluginWorkspacePanelProps,
  useRpc,
  useTabState,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type FlatList as RNFlatList, type ViewToken } from "react-native";
import { z } from "zod";
import {
  type CodePreviewParams,
  type FileReadResult,
  type OpenFileTarget,
  fileReadRpc,
  openVscodeRpc,
} from "../../shared/contracts";
import { resolveFileIcon } from "../../shared/fileIcons";
import type { SyntaxTokenSpan } from "../../shared/highlightCodec";
import { CompactIconButton, HighlightedCodeText, PillButton } from "../components/CodeText";
import { ReviewComposerBar } from "../components/ReviewComposerBar";
import { useAppearanceConfig } from "../hooks/useAppearanceConfig";
import { useProgressiveHighlight } from "../hooks/useProgressiveHighlight";
import { messages } from "../i18n";
import type { SelectedCodeLine } from "../review/promptBuilder";
import {
  DOUBLE_CLICK_THRESHOLD_MS,
  buildScopedPreviewCacheKey,
  consumePromotedState,
  getCachedFileDraft,
  openCodePreviewTabWithPreview,
  openFileInPaseo,
  setCachedFileDraft,
  stashPromotedState,
} from "../tabPreview";
import { type buildCodeTextStyle, type DiffPalette } from "../theme";
import { isShiftClickEvent, webCursor, webNoSelect, webTooltipProps } from "../web";

/** 代码预览面板持久化 Tab 状态结构 */
const previewTabStateSchema = z.object({
  /** 批注草稿文本 */
  draft: z.string().default(""),
});

/** 默认持久化状态 */
const DEFAULT_PREVIEW_TAB_STATE = { draft: "" };

/**
 * 代码预览列表单行渲染数据
 */
interface CodeFileRowItem {
  /** 1-based 行号 */
  lineNumber: number;
  /** 行原始文本 */
  text: string;
}

/**
 * 代码预览单行组件入参
 */
interface CodePreviewLineProps {
  /** 行数据 */
  item: CodeFileRowItem;
  /** 行号列宽 */
  gutterWidth: number;
  /** 是否被选中 */
  selected: boolean;
  /** 是否为跳转高亮提示行 */
  highlighted: boolean;
  /** 该行语法高亮 Token */
  tokens: readonly SyntaxTokenSpan[] | undefined;
  /** 主题调色板 */
  palette: readonly string[];
  /** 语义配色 */
  diffPalette: DiffPalette;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 标准代码样式 */
  codeStyle: ReturnType<typeof buildCodeTextStyle>;
  /** 打开源文件目标方式（paseo / vscode） */
  openFileTarget: OpenFileTarget;
  /** 点击行号选行回调 */
  onSelectLine: (lineNumber: number, shiftKey: boolean) => void;
  /** 点击行内跳 VS Code 回调 */
  onJumpVscode: (lineNumber: number) => void;
}

/**
 * 代码预览单行视图（支持点击选行、Shift 选区与单行跳转 VS Code）
 */
const CodePreviewLine = memo(function CodePreviewLine({
  item,
  gutterWidth,
  selected,
  highlighted,
  tokens,
  palette,
  diffPalette,
  theme,
  codeStyle,
  openFileTarget,
  onSelectLine,
  onJumpVscode,
}: CodePreviewLineProps) {
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);
  const bg = selected
    ? diffPalette.selectedLineBg
    : highlighted
      ? diffPalette.revealedLineBg
      : hovered
        ? diffPalette.hoverRowBg
        : "transparent";

  return (
    <View
      {...({
        onPointerEnter: () => setHovered(true),
        onPointerLeave: () => setHovered(false),
      } as object)}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        backgroundColor: bg,
        paddingRight: 8,
      }}
    >
      {/* 可点击行号槽 */}
      <Pressable
        onPress={(ev) => onSelectLine(item.lineNumber, isShiftClickEvent(ev))}
        style={[
          {
            width: gutterWidth,
            paddingRight: 8,
            paddingLeft: 6,
            alignItems: "flex-end",
            justifyContent: "center",
          },
          webCursor("pointer"),
        ]}
      >
        <Text
          selectable={false}
          style={[
            {
              fontFamily: codeStyle.fontFamily,
              fontSize: codeStyle.fontSize - 1,
              lineHeight: codeStyle.lineHeight,
              color: selected ? diffPalette.lineNumberActiveColor : diffPalette.lineNumberColor,
              fontWeight: selected ? "700" : "400",
            },
            webNoSelect(),
          ]}
        >
          {item.lineNumber}
        </Text>
      </Pressable>

      {/* 代码正文 */}
      <HighlightedCodeText
        text={item.text}
        tokens={tokens}
        palette={palette}
        marks={[]}
        wordHighlightBg={diffPalette.addedWordBg}
        defaultColor={diffPalette.codeFg}
        codeStyle={codeStyle}
      />

      {/* 悬停或选中时显示单行打开源文件按钮 */}
      {hovered || selected ? (
        <View style={{ marginLeft: 4 }}>
          <CompactIconButton
            icon={openFileTarget === "paseo" ? "FileText" : "ExternalLink"}
            size={Math.max(11, Math.round(codeStyle.fontSize * 0.92))}
            theme={theme}
            title={
              openFileTarget === "paseo"
                ? t("preview.openLinePaseoTip", { line: item.lineNumber })
                : t("preview.openLineVscodeTip", { line: item.lineNumber })
            }
            onPress={() => onJumpVscode(item.lineNumber)}
          />
        </View>
      ) : (
        <View style={{ width: Math.max(11, Math.round(codeStyle.fontSize * 0.92)) + 10 }} />
      )}
    </View>
  );
});

/**
 * 通用代码高亮预览核心组件入参（Workspace Panel 与 File Panel 共用）
 */
interface CodeViewerCoreProps {
  /** 宿主信息 */
  host: PluginHostProps["host"];
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 布局信息 */
  layout: PluginHostProps["layout"];
  /** 当前工作区 ID */
  workspaceId: string;
  /** Tab 句柄 */
  tab: PluginTab;
  /** 文件定位入参 */
  fileTarget: {
    workspaceRelativePath?: string;
    repoId?: string;
    repoRelativePath?: string;
    filePath?: string;
  };
  /** 跳转定位起始行（可选） */
  lineStart?: number;
  /** 跳转定位结束行（可选） */
  lineEnd?: number;
  /** 重定向计数（每次重新打开递增） */
  revision: number;
  /** 外部文件变更触发版本号（File Panel 监听磁盘更新时递增） */
  externalWatchTick?: number;
  /** 是否接管更新 Tab 标题 */
  updateTabTitle?: boolean;
  /** 是否处于可复用的单一预览标签模式 */
  isPreviewMode?: boolean;
  /** 点击锁定为独立固定标签回调 */
  onPinTab?: (currentDraft: string) => void;
}

/**
 * 代码高亮只读预览核心组件（支持渐进式 Shiki 高亮、行选批注发 Agent、任意行跳 VS Code）
 */
export function CodeViewerCore({
  host,
  theme,
  layout,
  workspaceId,
  tab,
  fileTarget,
  lineStart,
  lineEnd,
  revision,
  externalWatchTick = 0,
  updateTabTitle = true,
  isPreviewMode = false,
  onPinTab,
}: CodeViewerCoreProps) {
  const readFileRpc = useRpc(fileReadRpc);
  const openVscode = useRpc(openVscodeRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const workspaceDirectory = useWorkspace(workspaceId, (ws) => ws.directory);
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t } = useTranslation(messages);

  const [tabState, setTabState] = useTabState(tab, previewTabStateSchema, DEFAULT_PREVIEW_TAB_STATE);
  const { codeStyle, ui, diffPalette, syntaxTheme, openFileTarget } = useAppearanceConfig(
    theme,
    layout.platform,
    layout.compact,
  );

  const queryKey = useMemo(
    () => [
      "git-panel",
      "file-read",
      workspaceId,
      fileTarget.repoId ?? "",
      fileTarget.repoRelativePath ?? "",
      fileTarget.workspaceRelativePath ?? "",
      fileTarget.filePath ?? "",
    ],
    [
      workspaceId,
      fileTarget.repoId,
      fileTarget.repoRelativePath,
      fileTarget.workspaceRelativePath,
      fileTarget.filePath,
    ],
  );

  const query = useQuery({
    queryKey,
    queryFn: () =>
      readFileRpc({
        workspaceId,
        repoId: fileTarget.repoId,
        repoRelativePath: fileTarget.repoRelativePath,
        workspaceRelativePath: fileTarget.workspaceRelativePath,
        filePath: fileTarget.filePath,
      }),
    staleTime: 2_000,
  });

  // File Panel 监听到磁盘改动时自动重新拉取
  useEffect(() => {
    if (externalWatchTick > 0) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [externalWatchTick, queryClient, queryKey]);

  // 选行状态与快照冻结（绑定 targetIdentityKey，预览 Tab 切换文件时零闪帧且不串旧快照）
  const [selectionRange, setSelectionRange] = useState<{ anchor: number; end: number } | null>(null);
  const [rangeSelectMode, setRangeSelectMode] = useState(false);
  const [frozenState, setFrozenState] = useState<{ key: string; data: FileReadResult } | null>(null);
  const [highlightRefreshEpoch, setHighlightRefreshEpoch] = useState(0);
  const hasActiveReview = selectionRange !== null || tabState.draft.trim().length > 0;

  const targetIdentityKey = buildScopedPreviewCacheKey(
    workspaceId,
    fileTarget.workspaceRelativePath ?? fileTarget.filePath ?? fileTarget.repoRelativePath ?? "",
  );
  const prevTargetKeyRef = useRef(targetIdentityKey);
  const promotedConsumedRef = useRef(false);
  const lastHeaderClickAtRef = useRef(0);

  // 从预览 Tab 升级为锁定 Tab 时一次性继承批注草稿
  useEffect(() => {
    if (isPreviewMode || promotedConsumedRef.current) return;
    promotedConsumedRef.current = true;
    const promoted = consumePromotedState(targetIdentityKey);
    if (promoted?.draft !== undefined) {
      setTabState({ draft: promoted.draft });
    }
  }, [isPreviewMode, setTabState, targetIdentityKey]);

  // 单一预览 Tab 原地切换文件时清理旧文件快照与选区，并恢复该文件缓存草稿
  useEffect(() => {
    if (prevTargetKeyRef.current === targetIdentityKey) return;
    prevTargetKeyRef.current = targetIdentityKey;
    setFrozenState(null);
    setSelectionRange(null);
    setRangeSelectMode(false);
    const restoredDraft = getCachedFileDraft(targetIdentityKey);
    if (restoredDraft !== tabState.draft) {
      setTabState({ draft: restoredDraft });
    }
  }, [setTabState, tabState.draft, targetIdentityKey]);

  const matchedFrozen = frozenState && frozenState.key === targetIdentityKey ? frozenState.data : null;

  useEffect(() => {
    if (!query.data) return;
    if (!matchedFrozen || !hasActiveReview) {
      setFrozenState({ key: targetIdentityKey, data: query.data });
    }
  }, [query.data, matchedFrozen, hasActiveReview, targetIdentityKey]);

  const activeData = matchedFrozen ?? query.data ?? null;
  const hasNewerSnapshot = Boolean(
    activeData && query.data && activeData.snapshotId !== query.data.snapshotId,
  );
  const hasNewerSnapshotRef = useRef(hasNewerSnapshot);
  hasNewerSnapshotRef.current = hasNewerSnapshot;

  // 仅当最新 file.read 返回的 tokenKey 与当前展示快照一致时才推进刷新代数，防止冻结旧快照时反复触发过期重试
  const activeTokenKey = activeData?.kind === "text" ? activeData.tokenKey : null;
  const latestTokenKey = query.data?.kind === "text" ? query.data.tokenKey : null;
  const tokenKeyRebuilt = Boolean(activeTokenKey && latestTokenKey === activeTokenKey);

  useEffect(() => {
    if (query.dataUpdatedAt > 0 && tokenKeyRebuilt) {
      setHighlightRefreshEpoch((n) => n + 1);
    }
  }, [query.dataUpdatedAt, tokenKeyRebuilt]);

  const { setTitle } = tab;
  useEffect(() => {
    if (!updateTabTitle) return;
    if (activeData?.fileName) {
      setTitle(
        isPreviewMode ? t("preview.tabPreviewTitle", { name: activeData.fileName }) : activeData.fileName,
      );
    }
  }, [activeData?.fileName, isPreviewMode, setTitle, t, updateTabTitle]);

  const handleHighlightExpired = useCallback(() => {
    if (hasNewerSnapshotRef.current) return;
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const lines = activeData?.kind === "text" ? activeData.lines : [];
  const tokenKey = activeData?.kind === "text" ? activeData.tokenKey : null;
  const { palette, tokensByLine, ensureRange } = useProgressiveHighlight(
    tokenKey,
    lines.length,
    diffPalette.mode,
    syntaxTheme,
    handleHighlightExpired,
    highlightRefreshEpoch,
  );

  const rows = useMemo<CodeFileRowItem[]>(
    () => lines.map((text, idx) => ({ lineNumber: idx + 1, text })),
    [lines],
  );

  const listRef = useRef<RNFlatList<CodeFileRowItem>>(null);
  const listVersionRef = useRef(0);
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowsLenRef = useRef(rows.length);
  rowsLenRef.current = rows.length;

  useEffect(() => {
    listVersionRef.current += 1;
    if (scrollRetryTimerRef.current) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
  }, [rows]);

  useEffect(
    () => () => {
      if (scrollRetryTimerRef.current) {
        clearTimeout(scrollRetryTimerRef.current);
      }
    },
    [],
  );

  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 1 }).current;
  // 保持回调引用最新而不破坏 FlatList 要求稳定 onViewableItemsChanged 引用的规则
  const ensureRangeRef = useRef(ensureRange);
  ensureRangeRef.current = ensureRange;
  const stableViewableHandler = useRef(
    ({ viewableItems }: { viewableItems: Array<ViewToken<CodeFileRowItem>> }) => {
      if (viewableItems.length === 0) return;
      let minIdx = Number.MAX_SAFE_INTEGER;
      let maxIdx = 0;
      for (let i = 0; i < viewableItems.length; i++) {
        const idx = viewableItems[i].index;
        if (typeof idx === "number") {
          if (idx < minIdx) minIdx = idx;
          if (idx > maxIdx) maxIdx = idx;
        }
      }
      if (minIdx <= maxIdx) {
        ensureRangeRef.current(Math.max(0, minIdx - 32), maxIdx + 64);
      }
    },
  ).current;

  // 处理带行号打开时的自动滚动与高亮预加载（仅随目标文件/行号/revision 触发一次，切换语法主题不重置当前滚动位置）
  const lastScrolledTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (!lineStart || rows.length === 0) return;
    const scrollTargetKey = `${targetIdentityKey}:${lineStart}:${revision ?? ""}`;
    if (lastScrolledTargetRef.current === scrollTargetKey) return;
    lastScrolledTargetRef.current = scrollTargetKey;

    const clampedIndex = Math.max(0, Math.min(lineStart - 1, rows.length - 1));
    ensureRangeRef.current(Math.max(0, clampedIndex - 32), clampedIndex + 96);
    const version = listVersionRef.current;
    const timer = setTimeout(() => {
      if (listVersionRef.current === version && clampedIndex < rowsLenRef.current) {
        listRef.current?.scrollToIndex({
          index: clampedIndex,
          viewPosition: 0.25,
          animated: false,
        });
      }
    }, 30);
    return () => clearTimeout(timer);
  }, [lineStart, revision, rows.length, targetIdentityKey]);

  const handleSelectLine = useCallback(
    (lineNumber: number, shiftKey: boolean) => {
      const extend = shiftKey || rangeSelectMode;
      setSelectionRange((prev) => {
        if (extend && prev) {
          return { anchor: prev.anchor, end: lineNumber };
        }
        if (prev && prev.anchor === lineNumber && prev.end === lineNumber) {
          return null;
        }
        return { anchor: lineNumber, end: lineNumber };
      });
      if (rangeSelectMode) {
        setRangeSelectMode(false);
      }
    },
    [rangeSelectMode],
  );

  const handleJumpVscode = useCallback(
    (line?: number) => {
      if (openFileTarget === "paseo") {
        const targetPath =
          activeData?.workspaceRelativePath ??
          fileTarget.workspaceRelativePath ??
          fileTarget.filePath ??
          "";
        try {
          openFileInPaseo(workspaceLayout, workspaceDirectory, targetPath, line);
        } catch (err) {
          toast.error(
            t("common.openPaseoFailed", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
        return;
      }
      void openVscode({
        workspaceId,
        repoId: fileTarget.repoId,
        repoRelativePath: fileTarget.repoRelativePath,
        workspaceRelativePath: activeData?.workspaceRelativePath ?? fileTarget.workspaceRelativePath,
        filePath: fileTarget.filePath,
        line,
      })
        .then((res) => {
          const warningText =
            res.warningCode === "colon_in_path" ? t("common.vscodeGotoFallbackWarning") : res.warning;
          if (warningText) {
            toast.show(warningText, { variant: "warning" });
          }
        })
        .catch((err) => {
          toast.error(
            t("common.openVscodeFailed", { error: err instanceof Error ? err.message : String(err) }),
          );
        });
    },
    [
      activeData?.workspaceRelativePath,
      fileTarget.filePath,
      fileTarget.repoId,
      fileTarget.repoRelativePath,
      fileTarget.workspaceRelativePath,
      openFileTarget,
      openVscode,
      t,
      toast,
      workspaceDirectory,
      workspaceId,
      workspaceLayout,
    ],
  );

  const selectedBounds = useMemo(() => {
    if (!selectionRange) return null;
    return {
      min: Math.min(selectionRange.anchor, selectionRange.end),
      max: Math.max(selectionRange.anchor, selectionRange.end),
    };
  }, [selectionRange]);

  const selectedLines = useMemo<SelectedCodeLine[]>(() => {
    if (!selectedBounds || activeData?.kind !== "text") return [];
    const snapVersion = `working-tree@${activeData.snapshotId.slice(0, 8)}`;
    const list: SelectedCodeLine[] = [];
    for (let ln = selectedBounds.min; ln <= selectedBounds.max; ln++) {
      const text = activeData.lines[ln - 1];
      if (text !== undefined) {
        list.push({
          side: "file",
          path: activeData.workspaceRelativePath,
          versionRef: snapVersion,
          lineNumber: ln,
          text,
        });
      }
    }
    return list;
  }, [activeData, selectedBounds]);

  const gutterWidth = Math.max(42, String(Math.max(1, rows.length)).length * (codeStyle.fontSize * 0.65) + 18);
  const c = theme.colors;

  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      {/* 顶部工具栏 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <View
          {...webTooltipProps(
            isPreviewMode && onPinTab
              ? t("diff.headerPreviewTip", { path: activeData?.workspaceRelativePath ?? "" })
              : activeData?.workspaceRelativePath,
            { bg: c.surface2, border: c.border, fg: c.foreground },
          )}
          style={{ flex: 1, minWidth: 0, marginRight: 8 }}
        >
          <Pressable
            onPress={() => {
              if (!isPreviewMode || !onPinTab) return;
              const now = Date.now();
              if (now - lastHeaderClickAtRef.current <= DOUBLE_CLICK_THRESHOLD_MS) {
                lastHeaderClickAtRef.current = 0;
                onPinTab(tabState.draft);
              } else {
                lastHeaderClickAtRef.current = now;
              }
            }}
            style={[
              { flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 },
              webCursor(isPreviewMode && onPinTab ? "pointer" : "default"),
            ]}
          >
          <View style={{ marginRight: 6 }}>
            <Icon
              icon={resolveFileIcon(
                activeData?.fileName ?? fileTarget.workspaceRelativePath ?? fileTarget.filePath ?? "",
              )}
              size={ui.iconLg}
            />
          </View>
          <Text
            selectable={false}
            numberOfLines={1}
            style={[
              ui.fontStyle,
              {
                color: c.foreground,
                fontSize: ui.body,
                fontWeight: "600",
                fontStyle: isPreviewMode ? "italic" : "normal",
                marginRight: 8,
              },
              webNoSelect(),
            ]}
          >
            {activeData?.fileName ?? t("common.loading")}
          </Text>
          {activeData?.workspaceRelativePath ? (
            <Text
              selectable={false}
              numberOfLines={1}
              style={[ui.fontStyle, { color: c.foregroundMuted, fontSize: ui.meta, flexShrink: 1 }, webNoSelect()]}
            >
              {activeData.workspaceRelativePath}
            </Text>
          ) : null}
          {activeData?.lang && activeData.lang !== "text" ? (
            <View
              style={{
                marginLeft: 8,
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: c.surface2,
              }}
            >
              <Text style={{ color: c.foregroundMuted, fontSize: 10 }}>{activeData.lang}</Text>
            </View>
          ) : null}
          </Pressable>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {isPreviewMode && onPinTab ? (
            <PillButton
              label={t("diff.pinTab")}
              icon="Pin"
              fontSize={ui.meta}
              iconSize={ui.iconSm}
              theme={theme}
              variant="ghost"
              title={t("diff.pinTabTip")}
              onPress={() => onPinTab(tabState.draft)}
              style={{ marginRight: 6 }}
            />
          ) : null}
          <CompactIconButton
            icon="RefreshCw"
            size={ui.iconMd}
            theme={theme}
            title={t("preview.reloadTip")}
            onPress={() => {
              if (!hasActiveReview && query.data) {
                setFrozenState({ key: targetIdentityKey, data: query.data });
              }
              void queryClient.invalidateQueries({ queryKey });
            }}
            style={{ marginRight: 4 }}
          />
          <PillButton
            label={openFileTarget === "paseo" ? t("diff.openFileBtn") : t("diff.openVscodeBtn")}
            icon={openFileTarget === "paseo" ? "FileText" : "ExternalLink"}
            fontSize={ui.meta}
            iconSize={ui.iconSm}
            theme={theme}
            variant="default"
            title={
              openFileTarget === "paseo" ? t("diff.openPaseoTip") : t("diff.openVscodeTip")
            }
            disabled={activeData?.kind === "missing"}
            onPress={() => handleJumpVscode(selectedBounds?.min ?? lineStart ?? 1)}
          />
        </View>
      </View>

      {/* 内容区 */}
      {query.error ? (
        <View style={{ padding: 16 }}>
          <Text style={{ color: c.statusDanger, fontSize: 13 }}>
            {t("preview.readFailed", {
              error: query.error instanceof Error ? query.error.message : String(query.error),
            })}
          </Text>
        </View>
      ) : !activeData ? (
        <Loading />
      ) : activeData.kind !== "text" ? (
        <View style={{ padding: 20 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>
            {(() => {
              if (activeData.kind === "binary") return t("preview.reasonBinary");
              if (activeData.kind === "too_large") {
                return t("preview.reasonTooLarge", { mb: (activeData.sizeBytes / 1024 / 1024).toFixed(2) });
              }
              if (activeData.reasonCode === "missing") return t("preview.reasonMissing");
              if (activeData.reasonCode === "dangling") return t("preview.reasonDangling");
              if (activeData.reasonCode === "not_file") return t("preview.reasonNotFile");
              return activeData.reason ?? t("preview.unavailable");
            })()}
          </Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          style={{ flex: 1, backgroundColor: diffPalette.codeBg }}
          data={rows}
          keyExtractor={(item) => String(item.lineNumber)}
          initialNumToRender={60}
          maxToRenderPerBatch={40}
          windowSize={11}
          viewabilityConfig={viewabilityConfig}
          onViewableItemsChanged={stableViewableHandler}
          onScrollToIndexFailed={({ index, averageItemLength }) => {
            const version = listVersionRef.current;
            listRef.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
            if (scrollRetryTimerRef.current) {
              clearTimeout(scrollRetryTimerRef.current);
            }
            scrollRetryTimerRef.current = setTimeout(() => {
              scrollRetryTimerRef.current = null;
              if (listVersionRef.current === version && index >= 0 && index < rowsLenRef.current) {
                listRef.current?.scrollToIndex({ index, viewPosition: 0.25, animated: false });
              }
            }, 60);
          }}
          renderItem={({ item }) => {
            const isSelected = Boolean(
              selectedBounds && item.lineNumber >= selectedBounds.min && item.lineNumber <= selectedBounds.max,
            );
            const isHintLine = Boolean(
              lineStart &&
                item.lineNumber >= lineStart &&
                item.lineNumber <= (lineEnd ?? lineStart),
            );
            return (
              <CodePreviewLine
                item={item}
                gutterWidth={gutterWidth}
                selected={isSelected}
                highlighted={isHintLine}
                tokens={tokensByLine.get(item.lineNumber - 1)}
                palette={palette}
                diffPalette={diffPalette}
                theme={theme}
                codeStyle={codeStyle}
                openFileTarget={openFileTarget}
                onSelectLine={handleSelectLine}
                onJumpVscode={handleJumpVscode}
              />
            );
          }}
        />
      )}

      {/* 底部锚定 AI 批注栏（位于 FlatList 外部，杜绝失焦） */}
      {activeData ? (
        <ReviewComposerBar
          host={host}
          theme={theme}
          workspaceId={workspaceId}
          workspaceRelativePath={activeData.workspaceRelativePath}
          lang={activeData.lang}
          selectedLines={selectedLines}
          draft={tabState.draft}
          onDraftChange={(draft) => {
            setCachedFileDraft(targetIdentityKey, draft);
            setTabState({ draft });
          }}
          onClearSelection={() => {
            setSelectionRange(null);
            setRangeSelectMode(false);
          }}
          rangeSelectMode={rangeSelectMode}
          onToggleRangeSelectMode={() => setRangeSelectMode((v) => !v)}
          hasNewerSnapshot={hasNewerSnapshot}
          onApplyLatestSnapshot={() => {
            if (query.data) {
              setFrozenState({ key: targetIdentityKey, data: query.data });
              setSelectionRange(null);
              setRangeSelectMode(false);
            }
          }}
          ui={ui}
        />
      ) : null}
    </View>
  );
}

/**
 * 插件自有代码高亮预览 Workspace Panel（支持带行号参数打开，避免 Paseo 切回内置纯文本面板）
 */
export function CodePreviewPanel({
  host,
  theme,
  layout,
  workspaceId,
  params,
  revision,
  tab,
}: PluginWorkspacePanelProps<CodePreviewParams>) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const isPreviewMode = params.mode === "preview";

  const handlePinTab = useCallback(
    (currentDraft: string) => {
      if (!isPreviewMode) return;
      const key = buildScopedPreviewCacheKey(workspaceId, params.workspaceRelativePath);
      stashPromotedState(key, { draft: currentDraft });
      openCodePreviewTabWithPreview(
        workspaceLayout,
        workspaceId,
        {
          repoId: params.repoId,
          repoRelativePath: params.repoRelativePath,
          workspaceRelativePath: params.workspaceRelativePath,
          lineStart: params.lineStart,
          lineEnd: params.lineEnd,
        },
        true,
      );
    },
    [
      isPreviewMode,
      params.lineEnd,
      params.lineStart,
      params.repoId,
      params.repoRelativePath,
      params.workspaceRelativePath,
      workspaceId,
      workspaceLayout,
    ],
  );

  return (
    <CodeViewerCore
      host={host}
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      tab={tab}
      fileTarget={{
        repoId: params.repoId,
        repoRelativePath: params.repoRelativePath,
        workspaceRelativePath: params.workspaceRelativePath,
      }}
      lineStart={params.lineStart}
      lineEnd={params.lineEnd}
      revision={revision}
      updateTabTitle
      isPreviewMode={isPreviewMode}
      onPinTab={handlePinTab}
    />
  );
}
