import {
  type PluginHostProps,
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
  type DiffLoadResult,
  type DiffPanelParams,
  type OpenFileTarget,
  diffLoadRpc,
  openVscodeRpc,
} from "../../shared/contracts";
import { resolveFileIcon } from "../../shared/fileIcons";
import type { SyntaxTokenSpan } from "../../shared/highlightCodec";
import { CompactIconButton, HighlightedCodeText, PillButton } from "../components/CodeText";
import { ReviewComposerBar } from "../components/ReviewComposerBar";
import {
  EMPTY_REVEAL,
  type DisplayDiffItem,
  type FoldPlaceholderRow,
  type RegionRevealState,
  type UnchangedRegion,
  applyDiffFolding,
  collectChangeAnchorIndices,
  computeUnchangedRegions,
  revealRegionAbove,
  revealRegionAll,
  revealRegionBelow,
} from "../diff/folding";
import {
  type DiffRow,
  type SplitCell,
  type SplitDiffRow,
  type UnifiedDiffRow,
  buildSplitRows,
  buildUnifiedRows,
  findNearestRightLine,
} from "../diff/rows";
import { getBaseName } from "../git/fileTree";
import { type UiTypographyConfig, useAppearanceConfig } from "../hooks/useAppearanceConfig";
import { useProgressiveHighlight } from "../hooks/useProgressiveHighlight";
import { messages } from "../i18n";
import type { SelectedCodeLine } from "../review/promptBuilder";
import {
  DOUBLE_CLICK_THRESHOLD_MS,
  buildScopedDiffCacheKey,
  consumePromotedState,
  getCachedFileDraft,
  openDiffTabWithPreview,
  openFileInPaseo,
  setCachedFileDraft,
  stashPromotedState,
} from "../tabPreview";
import { type buildCodeTextStyle, type DiffPalette } from "../theme";
import { isPageVisible, isShiftClickEvent, subscribePageVisibility, webCursor, webDiagonalStripeStyle, webNoSelect, webTooltipProps } from "../web";

/** 面板宽度达到此像素值时 Auto 模式自动切换为左右分栏 */
const AUTO_SPLIT_BREAKPOINT = 860;

/**
 * Diff Tab 持久化 UI 状态定义
 */
const diffTabStateSchema = z.object({
  /** 视图模式：auto=随宽度切换，split=左右分栏，unified=单栏 */
  viewMode: z.enum(["auto", "split", "unified"]).default("auto"),
  /** 是否折叠未改动行 */
  collapseUnchanged: z.boolean().default(true),
  /** 行内批注草稿（限制长度保护持久化体积） */
  draft: z.string().default(""),
});

/** Diff Tab 默认状态 */
const DEFAULT_DIFF_TAB_STATE: z.infer<typeof diffTabStateSchema> = {
  viewMode: "auto",
  collapseUnchanged: true,
  draft: "",
};

/**
 * 选区状态模型：
 * - Unified 模式按渲染列表下标选连续行；
 * - Split 模式严格限定在同一侧（left 或 right），防止左右混选造成行号歧义。
 */
interface DiffSelectionState {
  /** 选区所在侧（unified 模式下为 "unified"） */
  side: "left" | "right" | "unified";
  /** 锚点行标识（unified 为行 key，split 为对应侧 1-based 行号） */
  anchorId: string | number;
  /** 结束行标识 */
  endId: string | number;
}

/**
 * 折叠占位条组件入参
 */
interface FoldBarProps {
  /** 折叠占位条数据 */
  item: FoldPlaceholderRow;
  /** Diff 与编辑器语义配色 */
  diffPalette: DiffPalette;
  /** 面板界面排版与图标尺寸配置 */
  ui: UiTypographyConfig;
  /** 展开上方 20 行 */
  onRevealAbove: (regionIndex: number) => void;
  /** 展开全部 */
  onRevealAll: (regionIndex: number) => void;
  /** 展开下方 20 行 */
  onRevealBelow: (regionIndex: number) => void;
}

/**
 * 未改动行折叠条（支持向上展开 20 行、展开全部、向下展开 20 行）
 */
const FoldBar = memo(function FoldBar({
  item,
  diffPalette,
  ui,
  onRevealAbove,
  onRevealAll,
  onRevealBelow,
}: FoldBarProps) {
  const { t } = useTranslation(messages);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        backgroundColor: diffPalette.foldBarBg,
        borderTopWidth: 1,
        borderBottomWidth: 1,
        borderColor: diffPalette.gutterBorderColor,
        paddingHorizontal: 12,
        paddingVertical: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ marginRight: 6 }}>
          <Icon name="UnfoldVertical" size={ui.iconSm} color={diffPalette.lineNumberActiveColor} />
        </View>
        <Text style={[ui.fontStyle, { color: diffPalette.lineNumberActiveColor, fontSize: ui.badge, opacity: 0.78 }]}>
          {t("diff.foldedCount", { count: item.hiddenCount })}
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          onPress={() => onRevealAbove(item.regionIndex)}
          style={[{ paddingHorizontal: 6, paddingVertical: 2, marginRight: 6 }, webCursor("pointer")]}
        >
          <Text style={[ui.fontStyle, { color: diffPalette.lineNumberActiveColor, fontSize: ui.badge, opacity: 0.78 }]}>
            {t("diff.revealAbove")}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => onRevealAll(item.regionIndex)}
          style={[{ paddingHorizontal: 6, paddingVertical: 2, marginRight: 6 }, webCursor("pointer")]}
        >
          <Text style={[ui.fontStyle, { color: diffPalette.codeFg, fontSize: ui.badge, fontWeight: "600" }]}>
            {t("diff.revealAll")}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => onRevealBelow(item.regionIndex)}
          style={[{ paddingHorizontal: 6, paddingVertical: 2 }, webCursor("pointer")]}
        >
          <Text style={[ui.fontStyle, { color: diffPalette.lineNumberActiveColor, fontSize: ui.badge, opacity: 0.78 }]}>
            {t("diff.revealBelow")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

/**
 * Unified 单栏行渲染组件入参
 */
interface UnifiedRowViewProps {
  /** 行数据 */
  row: UnifiedDiffRow & { revealed?: boolean };
  /** 行号槽单列宽度 */
  numWidth: number;
  /** 是否选中 */
  selected: boolean;
  /** 对应语法 Token */
  tokens: readonly SyntaxTokenSpan[] | undefined;
  /** 主题调色板 */
  palette: readonly string[];
  /** Diff 语义配色 */
  diffPalette: DiffPalette;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 代码样式 */
  codeStyle: ReturnType<typeof buildCodeTextStyle>;
  /** 是否允许打开源文件 */
  canJumpVscode: boolean;
  /** 打开源文件目标方式（paseo / vscode） */
  openFileTarget: OpenFileTarget;
  /** 点击选行回调 */
  onSelect: (rowKey: string, shiftKey: boolean) => void;
  /** 跳 VS Code 回调 */
  onJumpVscode: (row: UnifiedDiffRow) => void;
}

/**
 * Unified（单栏）单行代码视图
 */
const UnifiedRowView = memo(function UnifiedRowView({
  row,
  numWidth,
  selected,
  tokens,
  palette,
  diffPalette,
  theme,
  codeStyle,
  canJumpVscode,
  openFileTarget,
  onSelect,
  onJumpVscode,
}: UnifiedRowViewProps) {
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);
  const c = theme.colors;

  let lineBg = "transparent";
  if (selected) {
    lineBg = diffPalette.selectedLineBg;
  } else if (row.kind === "add") {
    lineBg = diffPalette.addedLineBg;
  } else if (row.kind === "remove") {
    lineBg = diffPalette.removedLineBg;
  } else if (row.revealed) {
    lineBg = diffPalette.revealedLineBg;
  } else if (hovered) {
    lineBg = diffPalette.hoverRowBg;
  }

  const signChar = row.kind === "add" ? "+" : row.kind === "remove" ? "-" : " ";
  const signColor =
    row.kind === "add"
      ? diffPalette.addedSignColor
      : row.kind === "remove"
        ? diffPalette.removedSignColor
        : diffPalette.lineNumberColor;
  const wordBg = row.kind === "remove" ? diffPalette.removedWordBg : diffPalette.addedWordBg;

  return (
    <View
      {...({
        onPointerEnter: () => setHovered(true),
        onPointerLeave: () => setHovered(false),
      } as object)}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        backgroundColor: lineBg,
        paddingRight: 8,
      }}
    >
      {/* 双列行号槽（旧行号 + 新行号），点击选行/批注 */}
      <Pressable
        onPress={(ev) => onSelect(row.key, isShiftClickEvent(ev))}
        style={[{ flexDirection: "row", alignItems: "center" }, webCursor("pointer")]}
      >
        <Text
          selectable={false}
          style={[
            {
              width: numWidth,
              textAlign: "right",
              paddingRight: 6,
              fontFamily: codeStyle.fontFamily,
              fontSize: codeStyle.fontSize - 1,
              lineHeight: codeStyle.lineHeight,
              color: selected ? diffPalette.lineNumberActiveColor : diffPalette.lineNumberColor,
              fontWeight: selected ? "700" : "400",
            },
            webNoSelect(),
          ]}
        >
          {row.originalLine ?? ""}
        </Text>
        <Text
          selectable={false}
          style={[
            {
              width: numWidth,
              textAlign: "right",
              paddingRight: 6,
              fontFamily: codeStyle.fontFamily,
              fontSize: codeStyle.fontSize - 1,
              lineHeight: codeStyle.lineHeight,
              color: selected ? diffPalette.lineNumberActiveColor : diffPalette.lineNumberColor,
              fontWeight: selected ? "700" : "400",
            },
            webNoSelect(),
          ]}
        >
          {row.modifiedLine ?? ""}
        </Text>
        <Text
          selectable={false}
          style={[
            {
              width: 16,
              textAlign: "center",
              fontFamily: codeStyle.fontFamily,
              fontSize: codeStyle.fontSize,
              lineHeight: codeStyle.lineHeight,
              color: signColor,
              fontWeight: "600",
            },
            webNoSelect(),
          ]}
        >
          {signChar}
        </Text>
      </Pressable>

      {/* 语法高亮 + 词级差异正文 */}
      <HighlightedCodeText
        text={row.text}
        tokens={tokens}
        palette={palette}
        marks={row.marks}
        wordHighlightBg={wordBg}
        defaultColor={diffPalette.codeFg}
        codeStyle={codeStyle}
      />

      {/* 悬停或选中时显示单行打开源文件图标 */}
      {canJumpVscode && (hovered || selected) ? (
        <View style={{ marginLeft: 4 }}>
          <CompactIconButton
            icon={openFileTarget === "paseo" ? "FileText" : "ExternalLink"}
            size={Math.max(11, Math.round(codeStyle.fontSize * 0.92))}
            theme={theme}
            title={openFileTarget === "paseo" ? t("diff.openLinePaseoTip") : t("diff.openLineVscodeTip")}
            onPress={() => onJumpVscode(row)}
          />
        </View>
      ) : (
        <View style={{ width: Math.max(11, Math.round(codeStyle.fontSize * 0.92)) + 10 }} />
      )}
    </View>
  );
});

/**
 * Split 分栏单行渲染组件入参
 */
interface SplitRowViewProps {
  /** 分栏行数据 */
  row: SplitDiffRow & { revealed?: boolean };
  /** 单侧行号槽宽度 */
  numWidth: number;
  /** 左侧是否被选中 */
  leftSelected: boolean;
  /** 右侧是否被选中 */
  rightSelected: boolean;
  /** 左侧语法 Token */
  leftTokens: readonly SyntaxTokenSpan[] | undefined;
  /** 右侧语法 Token */
  rightTokens: readonly SyntaxTokenSpan[] | undefined;
  /** 左侧调色板 */
  leftPalette: readonly string[];
  /** 右侧调色板 */
  rightPalette: readonly string[];
  /** Diff 语义配色 */
  diffPalette: DiffPalette;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 代码样式 */
  codeStyle: ReturnType<typeof buildCodeTextStyle>;
  /** 是否允许打开源文件 */
  canJumpVscode: boolean;
  /** 打开源文件目标方式（paseo / vscode） */
  openFileTarget: OpenFileTarget;
  /** 点击左侧或右侧行号回调 */
  onSelectSide: (side: "left" | "right", lineNumber: number, shiftKey: boolean) => void;
  /** 点击跳 VS Code 回调 */
  onJumpVscode: (side: "left" | "right", row: SplitDiffRow) => void;
}

/**
 * Split（左右分栏）单行视图：左侧变更前、右侧变更后，空缺侧采用斜纹填充
 */
const SplitRowView = memo(function SplitRowView({
  row,
  numWidth,
  leftSelected,
  rightSelected,
  leftTokens,
  rightTokens,
  leftPalette,
  rightPalette,
  diffPalette,
  theme,
  codeStyle,
  canJumpVscode,
  openFileTarget,
  onSelectSide,
  onJumpVscode,
}: SplitRowViewProps) {
  const [hoverSide, setHoverSide] = useState<"left" | "right" | null>(null);
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const stripeStyle = useMemo(() => webDiagonalStripeStyle(diffPalette.fillerColor), [diffPalette.fillerColor]);

  const renderHalf = (
    side: "left" | "right",
    cell: SplitCell | null,
    selected: boolean,
    tokens: readonly SyntaxTokenSpan[] | undefined,
    palette: readonly string[],
  ) => {
    const isHovered = hoverSide === side;
    if (!cell) {
      return (
        <View style={[{ flex: 1, minHeight: codeStyle.lineHeight }, stripeStyle]} />
      );
    }

    let bg = "transparent";
    if (selected) {
      bg = diffPalette.selectedLineBg;
    } else if (row.changed) {
      bg = side === "left" ? diffPalette.removedLineBg : diffPalette.addedLineBg;
    } else if (row.revealed) {
      bg = diffPalette.revealedLineBg;
    } else if (isHovered) {
      bg = diffPalette.hoverRowBg;
    }

    const sign = !row.changed ? " " : side === "left" ? "-" : "+";
    const signColor = !row.changed
      ? diffPalette.lineNumberColor
      : side === "left"
        ? diffPalette.removedSignColor
        : diffPalette.addedSignColor;
    const wordBg = side === "left" ? diffPalette.removedWordBg : diffPalette.addedWordBg;

    return (
      <View
        {...({
          onPointerEnter: () => setHoverSide(side),
          onPointerLeave: () => setHoverSide((prev) => (prev === side ? null : prev)),
        } as object)}
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "flex-start",
          backgroundColor: bg,
          paddingRight: 4,
        }}
      >
        <Pressable
          onPress={(ev) => onSelectSide(side, cell.lineNumber, isShiftClickEvent(ev))}
          style={[{ flexDirection: "row", alignItems: "center" }, webCursor("pointer")]}
        >
          <Text
            selectable={false}
            style={[
              {
                width: numWidth,
                textAlign: "right",
                paddingRight: 6,
                fontFamily: codeStyle.fontFamily,
                fontSize: codeStyle.fontSize - 1,
                lineHeight: codeStyle.lineHeight,
                color: selected ? diffPalette.lineNumberActiveColor : diffPalette.lineNumberColor,
                fontWeight: selected ? "700" : "400",
              },
              webNoSelect(),
            ]}
          >
            {cell.lineNumber}
          </Text>
          <Text
            selectable={false}
            style={[
              {
                width: 14,
                textAlign: "center",
                fontFamily: codeStyle.fontFamily,
                fontSize: codeStyle.fontSize,
                lineHeight: codeStyle.lineHeight,
                color: signColor,
                fontWeight: "600",
              },
              webNoSelect(),
            ]}
          >
            {sign}
          </Text>
        </Pressable>

        <HighlightedCodeText
          text={cell.text}
          tokens={tokens}
          palette={palette}
          marks={cell.marks}
          wordHighlightBg={wordBg}
          defaultColor={diffPalette.codeFg}
          codeStyle={codeStyle}
        />

        {canJumpVscode && (isHovered || selected) ? (
          <View style={{ marginLeft: 2 }}>
            <CompactIconButton
              icon={openFileTarget === "paseo" ? "FileText" : "ExternalLink"}
              size={Math.max(11, Math.round(codeStyle.fontSize * 0.92))}
              theme={theme}
              title={openFileTarget === "paseo" ? t("diff.openLinePaseoTip") : t("diff.openLineVscodeTip")}
              onPress={() => onJumpVscode(side, row)}
            />
          </View>
        ) : (
          <View style={{ width: Math.max(11, Math.round(codeStyle.fontSize * 0.92)) + 8 }} />
        )}
      </View>
    );
  };

  return (
    <View style={{ flexDirection: "row", alignItems: "stretch" }}>
      {renderHalf("left", row.left, leftSelected, leftTokens, leftPalette)}
      <View style={{ width: 1, backgroundColor: diffPalette.gutterBorderColor }} />
      {renderHalf("right", row.right, rightSelected, rightTokens, rightPalette)}
    </View>
  );
});

/**
 * 参数化多 Tab 语法高亮 Diff 审阅面板
 */
export function DiffPanel({
  host,
  theme,
  layout,
  workspaceId,
  params,
  revision,
  tab,
}: PluginWorkspacePanelProps<DiffPanelParams>) {
  const loadDiff = useRpc(diffLoadRpc);
  const openVscode = useRpc(openVscodeRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const workspaceDirectory = useWorkspace(workspaceId, (ws) => ws.directory);
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t } = useTranslation(messages);

  const [tabState, setTabState] = useTabState(tab, diffTabStateSchema, DEFAULT_DIFF_TAB_STATE);
  const [panelWidth, setPanelWidth] = useState(0);
  const [pageVisible, setPageVisible] = useState(() => isPageVisible());

  const isPreviewMode = params.mode === "preview";
  const fileKey = useMemo(
    () => buildScopedDiffCacheKey(workspaceId, params),
    [workspaceId, params.repoId, params.path, params.group],
  );
  const prevFileKeyRef = useRef(fileKey);
  const lastHeaderClickAtRef = useRef(0);

  useEffect(() => subscribePageVisibility(setPageVisible), []);

  // 刚从预览 Tab 升级为锁定 Tab 时，一次性继承之前的视图模式、折叠状态与批注草稿
  const promotedConsumedRef = useRef(false);
  useEffect(() => {
    if (isPreviewMode || promotedConsumedRef.current) return;
    promotedConsumedRef.current = true;
    const promoted = consumePromotedState(fileKey);
    if (promoted) {
      setTabState({
        viewMode: promoted.viewMode ?? tabState.viewMode,
        collapseUnchanged: promoted.collapseUnchanged ?? tabState.collapseUnchanged,
        draft: promoted.draft ?? tabState.draft,
      });
    }
  }, [fileKey, isPreviewMode, setTabState, tabState.collapseUnchanged, tabState.draft, tabState.viewMode]);

  // 动态同步 Tab 标题（预览态追加预览提示，锁定后恢复纯净文件名）
  const { setTitle } = tab;
  useEffect(() => {
    const groupLabel =
      params.group === "staged"
        ? t("diff.tabStaged")
        : params.group === "conflicts"
          ? t("diff.tabConflicts")
          : t("diff.tabWorkingTree");
    const suffix = isPreviewMode ? t("diff.tabPreviewSuffix", { group: groupLabel }) : groupLabel;
    setTitle(`${getBaseName(params.path)} (${suffix})`);
  }, [params.path, params.group, isPreviewMode, setTitle, t]);

  const { codeStyle, ui, diffPalette, syntaxTheme, openFileTarget } = useAppearanceConfig(
    theme,
    layout.platform,
    layout.compact,
  );

  const queryKey = useMemo(
    () => [
      "git-panel",
      "diff",
      workspaceId,
      params.repoId,
      params.path,
      params.from ?? "",
      params.group,
    ],
    [workspaceId, params.repoId, params.path, params.from, params.group],
  );

  const query = useQuery({
    queryKey,
    queryFn: () =>
      loadDiff({
        workspaceId,
        repoId: params.repoId,
        path: params.path,
        from: params.from,
        group: params.group,
        status: params.status,
      }),
    staleTime: 0,
    refetchInterval: pageVisible ? 3_500 : false,
  });

  // 批注期间冻结当前 Diff 快照（绑定 fileKey，预览 Tab 原地切换文件时零闪帧且不串旧快照）
  const [selection, setSelection] = useState<DiffSelectionState | null>(null);
  const [rangeSelectMode, setRangeSelectMode] = useState(false);
  const [frozenState, setFrozenState] = useState<{ key: string; data: DiffLoadResult } | null>(null);
  const [origRefreshEpoch, setOrigRefreshEpoch] = useState(0);
  const [modRefreshEpoch, setModRefreshEpoch] = useState(0);
  const hasActiveReview = selection !== null || tabState.draft.trim().length > 0;

  // 在单一预览 Tab 内原地切换不同文件时，重置旧文件的快照、选区与滚动定位，并按文件键恢复草稿缓存
  useEffect(() => {
    if (prevFileKeyRef.current === fileKey) return;
    prevFileKeyRef.current = fileKey;
    setFrozenState(null);
    setSelection(null);
    setRangeSelectMode(false);
    setRevealedMap(new Map());
    hasInitialAutoScrollRef.current = false;
    unfoldedHintKeyRef.current = null;
    scrolledHintKeyRef.current = null;
    const restoredDraft = getCachedFileDraft(fileKey);
    if (restoredDraft !== tabState.draft) {
      setTabState({ ...tabState, draft: restoredDraft });
    }
  }, [fileKey, setTabState, tabState]);

  // 将预览态升级固定为独立锁定 Tab，无缝带走当前视图设置与批注草稿
  const handlePinTab = useCallback(() => {
    if (!isPreviewMode) return;
    stashPromotedState(fileKey, {
      viewMode: tabState.viewMode,
      collapseUnchanged: tabState.collapseUnchanged,
      draft: tabState.draft,
    });
    openDiffTabWithPreview(
      workspaceLayout,
      workspaceId,
      {
        repoId: params.repoId,
        path: params.path,
        from: params.from,
        group: params.group,
        status: params.status,
        lineHint: params.lineHint,
      },
      true,
    );
  }, [
    fileKey,
    isPreviewMode,
    params.from,
    params.group,
    params.lineHint,
    params.path,
    params.repoId,
    params.status,
    tabState.collapseUnchanged,
    tabState.draft,
    tabState.viewMode,
    workspaceId,
    workspaceLayout,
  ]);

  const matchedFrozen = frozenState && frozenState.key === fileKey ? frozenState.data : null;

  useEffect(() => {
    if (!query.data) return;
    if (!matchedFrozen || !hasActiveReview) {
      setFrozenState({ key: fileKey, data: query.data });
    }
  }, [query.data, matchedFrozen, hasActiveReview, fileKey]);

  const activeData = matchedFrozen ?? query.data ?? null;
  const hasNewerSnapshot = Boolean(
    activeData && query.data && activeData.snapshotId !== query.data.snapshotId,
  );
  const hasNewerSnapshotRef = useRef(hasNewerSnapshot);
  hasNewerSnapshotRef.current = hasNewerSnapshot;

  // 仅当最新 diff.load 返回的 tokenKey 与当前展示快照该侧一致时才推进刷新代数，防止冻结旧快照时反复触发过期重试
  const activeOrigKey = activeData?.kind === "diff" ? activeData.highlightKeys.original : null;
  const activeModKey = activeData?.kind === "diff" ? activeData.highlightKeys.modified : null;
  const latestOrigKey = query.data?.kind === "diff" ? query.data.highlightKeys.original : null;
  const latestModKey = query.data?.kind === "diff" ? query.data.highlightKeys.modified : null;
  const origKeyRebuilt = Boolean(activeOrigKey && latestOrigKey === activeOrigKey);
  const modKeyRebuilt = Boolean(activeModKey && latestModKey === activeModKey);

  useEffect(() => {
    if (query.dataUpdatedAt > 0 && origKeyRebuilt) {
      setOrigRefreshEpoch((n) => n + 1);
    }
  }, [query.dataUpdatedAt, origKeyRebuilt]);

  useEffect(() => {
    if (query.dataUpdatedAt > 0 && modKeyRebuilt) {
      setModRefreshEpoch((n) => n + 1);
    }
  }, [query.dataUpdatedAt, modKeyRebuilt]);

  // 计算实际呈现模式（Auto 根据实测宽度切换，紧凑布局强制单栏）
  const isSplit = useMemo(() => {
    if (layout.compact) return false;
    if (tabState.viewMode === "split") return true;
    if (tabState.viewMode === "unified") return false;
    return panelWidth >= AUTO_SPLIT_BREAKPOINT;
  }, [layout.compact, tabState.viewMode, panelWidth]);

  // 切换视图模式时清理不兼容的选区形态
  useEffect(() => {
    setSelection((prev) => {
      if (!prev) return null;
      if (isSplit && prev.side === "unified") return null;
      if (!isSplit && prev.side !== "unified") return null;
      return prev;
    });
  }, [isSplit]);

  const diffData = activeData?.kind === "diff" ? activeData : null;

  // 构造行列表与未改动折叠区
  const rawRows = useMemo<DiffRow[]>(() => {
    if (!diffData) return [];
    const input = {
      originalLines: diffData.originalLines,
      modifiedLines: diffData.modifiedLines,
      changes: diffData.changes,
    };
    return isSplit ? buildSplitRows(input) : buildUnifiedRows(input);
  }, [diffData, isSplit]);

  const regions = useMemo<UnchangedRegion[]>(() => {
    if (!diffData) return [];
    return computeUnchangedRegions(
      diffData.changes,
      diffData.originalLines.length,
      diffData.modifiedLines.length,
    );
  }, [diffData]);

  const [revealedMap, setRevealedMap] = useState<Map<string, RegionRevealState>>(() => new Map());

  // 切换折叠开关或文件快照变化时重置局部展开状态
  useEffect(() => {
    setRevealedMap(new Map());
  }, [tabState.collapseUnchanged, diffData?.snapshotId]);

  const displayItems = useMemo<DisplayDiffItem[]>(
    () => applyDiffFolding(rawRows, regions, revealedMap, tabState.collapseUnchanged),
    [rawRows, regions, revealedMap, tabState.collapseUnchanged],
  );

  const changeAnchors = useMemo(() => collectChangeAnchorIndices(displayItems), [displayItems]);
  const [activeChangeCursor, setActiveChangeCursor] = useState(0);

  // 阶段二：左侧与右侧分别按需分块拉取 Shiki 语法高亮（冻结旧快照且已有新内容时不再无效循环刷新）
  const handleHighlightExpired = useCallback(() => {
    if (hasNewerSnapshotRef.current) return;
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const origHighlight = useProgressiveHighlight(
    diffData?.highlightKeys.original ?? null,
    diffData?.originalLines.length ?? 0,
    diffPalette.mode,
    syntaxTheme,
    handleHighlightExpired,
    origRefreshEpoch,
  );
  const modHighlight = useProgressiveHighlight(
    diffData?.highlightKeys.modified ?? null,
    diffData?.modifiedLines.length ?? 0,
    diffPalette.mode,
    syntaxTheme,
    handleHighlightExpired,
    modRefreshEpoch,
  );

  const origEnsureRef = useRef(origHighlight.ensureRange);
  const modEnsureRef = useRef(modHighlight.ensureRange);
  origEnsureRef.current = origHighlight.ensureRange;
  modEnsureRef.current = modHighlight.ensureRange;

  // 根据可视行同步预加载左右两侧对应的 Shiki 高亮分块
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 1 }).current;
  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: Array<ViewToken<DisplayDiffItem>> }) => {
      let minOrig = Number.MAX_SAFE_INTEGER;
      let maxOrig = -1;
      let minMod = Number.MAX_SAFE_INTEGER;
      let maxMod = -1;

      for (let i = 0; i < viewableItems.length; i++) {
        const item = viewableItems[i].item;
        if (!item || item.rowType === "fold") continue;
        if (item.rowType === "unified") {
          if (item.originalLine !== null) {
            minOrig = Math.min(minOrig, item.originalLine - 1);
            maxOrig = Math.max(maxOrig, item.originalLine);
          }
          if (item.modifiedLine !== null) {
            minMod = Math.min(minMod, item.modifiedLine - 1);
            maxMod = Math.max(maxMod, item.modifiedLine);
          }
        } else {
          if (item.left) {
            minOrig = Math.min(minOrig, item.left.lineNumber - 1);
            maxOrig = Math.max(maxOrig, item.left.lineNumber);
          }
          if (item.right) {
            minMod = Math.min(minMod, item.right.lineNumber - 1);
            maxMod = Math.max(maxMod, item.right.lineNumber);
          }
        }
      }

      if (minOrig <= maxOrig) {
        origEnsureRef.current(Math.max(0, minOrig - 32), maxOrig + 64);
      }
      if (minMod <= maxMod) {
        modEnsureRef.current(Math.max(0, minMod - 32), maxMod + 64);
      }
    },
  ).current;

  const listRef = useRef<RNFlatList<DisplayDiffItem>>(null);
  // 仅在 Tab 首次载入时自动滚到第一处变更，普通内容刷新不抢滚动位置
  const hasInitialAutoScrollRef = useRef(false);
  // 为 onScrollToIndexFailed 重试绑定列表版本，折叠/换快照/卸载时自动作废旧重试
  const listVersionRef = useRef(0);
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const displayItemsLenRef = useRef(displayItems.length);
  displayItemsLenRef.current = displayItems.length;

  useEffect(() => {
    listVersionRef.current += 1;
    if (scrollRetryTimerRef.current) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
  }, [displayItems]);

  useEffect(
    () => () => {
      if (scrollRetryTimerRef.current) {
        clearTimeout(scrollRetryTimerRef.current);
      }
    },
    [],
  );

  // 仅首次打开 Diff 且无 lineHint 时自动滚到第一处变更
  useEffect(() => {
    if (hasInitialAutoScrollRef.current || !diffData || displayItems.length === 0) return;
    if (params.lineHint) {
      hasInitialAutoScrollRef.current = true;
      return;
    }
    hasInitialAutoScrollRef.current = true;
    if (changeAnchors.length > 0) {
      const targetIdx = Math.max(0, changeAnchors[0] - 2);
      setActiveChangeCursor(0);
      const version = listVersionRef.current;
      const timer = setTimeout(() => {
        if (listVersionRef.current === version && targetIdx < displayItemsLenRef.current) {
          listRef.current?.scrollToIndex({ index: targetIdx, animated: false });
        }
      }, 30);
      return () => clearTimeout(timer);
    }
  }, [diffData, displayItems.length, changeAnchors, params.lineHint]);

  // 幂等处理外部传入 lineHint 跳转：阶段一仅在必要时展开对应折叠区，阶段二优先定位右侧行号并防止无限重渲染
  const unfoldedHintKeyRef = useRef<string | null>(null);
  const scrolledHintKeyRef = useRef<string | null>(null);
  const currentHintKey =
    params.lineHint && diffData ? `${revision}:${params.lineHint}:${diffData.snapshotId}` : null;

  useEffect(() => {
    if (!currentHintKey || !params.lineHint || !diffData) return;
    if (unfoldedHintKeyRef.current === currentHintKey) return;
    unfoldedHintKeyRef.current = currentHintKey;

    if (!tabState.collapseUnchanged) return;
    const hint = params.lineHint;
    const hitRegion = regions.find((r) => hint >= r.modifiedStart && hint < r.modifiedStart + r.length);
    if (!hitRegion) return;

    setRevealedMap((prev) => {
      const existing = prev.get(hitRegion.key);
      if (existing && existing.top + existing.bottom >= hitRegion.length) {
        return prev;
      }
      const next = new Map(prev);
      next.set(hitRegion.key, revealRegionAll(hitRegion));
      return next;
    });
  }, [currentHintKey, params.lineHint, diffData, regions, tabState.collapseUnchanged]);

  useEffect(() => {
    if (!currentHintKey || !params.lineHint || !diffData) return;
    if (scrolledHintKeyRef.current === currentHintKey) return;
    const hint = params.lineHint;
    // 优先精确匹配右侧（工作树/修改后）行号，未命中时再退回匹配左侧行号
    let idx = displayItems.findIndex((item) => {
      if (item.rowType === "fold") return false;
      if (item.rowType === "unified") return item.modifiedLine === hint;
      return item.right?.lineNumber === hint;
    });
    if (idx < 0) {
      idx = displayItems.findIndex((item) => {
        if (item.rowType === "fold") return false;
        if (item.rowType === "unified") return item.originalLine === hint;
        return item.left?.lineNumber === hint;
      });
    }
    if (idx < 0) return;

    scrolledHintKeyRef.current = currentHintKey;
    const version = listVersionRef.current;
    const timer = setTimeout(() => {
      if (listVersionRef.current === version && idx < displayItemsLenRef.current) {
        listRef.current?.scrollToIndex({ index: idx, viewPosition: 0.25, animated: false });
      }
    }, 30);
    return () => clearTimeout(timer);
  }, [currentHintKey, params.lineHint, diffData, displayItems]);

  // 折叠区展开回调
  const handleRevealAbove = useCallback(
    (regionIndex: number) => {
      const region = regions[regionIndex];
      if (!region) return;
      setRevealedMap((prev) => {
        const next = new Map(prev);
        next.set(region.key, revealRegionAbove(region, prev.get(region.key) ?? EMPTY_REVEAL));
        return next;
      });
    },
    [regions],
  );

  const handleRevealBelow = useCallback(
    (regionIndex: number) => {
      const region = regions[regionIndex];
      if (!region) return;
      setRevealedMap((prev) => {
        const next = new Map(prev);
        next.set(region.key, revealRegionBelow(region, prev.get(region.key) ?? EMPTY_REVEAL));
        return next;
      });
    },
    [regions],
  );

  const handleRevealAll = useCallback(
    (regionIndex: number) => {
      const region = regions[regionIndex];
      if (!region) return;
      setRevealedMap((prev) => {
        const next = new Map(prev);
        next.set(region.key, revealRegionAll(region));
        return next;
      });
    },
    [regions],
  );

  // 上一处 / 下一处变更导航
  const jumpToChange = useCallback(
    (delta: number) => {
      if (changeAnchors.length === 0) return;
      const nextCursor = (activeChangeCursor + delta + changeAnchors.length) % changeAnchors.length;
      setActiveChangeCursor(nextCursor);
      const targetIndex = Math.max(0, changeAnchors[nextCursor] - 2);
      listRef.current?.scrollToIndex({ index: targetIndex, animated: true });
    },
    [activeChangeCursor, changeAnchors],
  );

  // 选行处理：支持桌面 Shift+点击 与原生/触屏「扩展选区」模式；Split 严格限定在同一侧
  const handleSelectUnified = useCallback(
    (rowKey: string, shiftKey: boolean) => {
      const extend = shiftKey || rangeSelectMode;
      setSelection((prev) => {
        if (extend && prev && prev.side === "unified") {
          return { side: "unified", anchorId: prev.anchorId, endId: rowKey };
        }
        if (prev && prev.side === "unified" && prev.anchorId === rowKey && prev.endId === rowKey) {
          return null;
        }
        return { side: "unified", anchorId: rowKey, endId: rowKey };
      });
      if (rangeSelectMode) {
        setRangeSelectMode(false);
      }
    },
    [rangeSelectMode],
  );

  const handleSelectSplitSide = useCallback(
    (side: "left" | "right", lineNumber: number, shiftKey: boolean) => {
      const extend = shiftKey || rangeSelectMode;
      setSelection((prev) => {
        if (extend && prev && prev.side === side) {
          return { side, anchorId: prev.anchorId, endId: lineNumber };
        }
        if (prev && prev.side === side && prev.anchorId === lineNumber && prev.endId === lineNumber) {
          return null;
        }
        return { side, anchorId: lineNumber, endId: lineNumber };
      });
      if (rangeSelectMode) {
        setRangeSelectMode(false);
      }
    },
    [rangeSelectMode],
  );

  // Unified 选区基于完整 rawRows 计算，跨折叠区选中两端时完整保留中间被折叠行，杜绝发给 Agent 漏行
  const selectedUnifiedRows = useMemo<UnifiedDiffRow[]>(() => {
    if (!selection || selection.side !== "unified") return [];
    const anchorIdx = rawRows.findIndex((item) => item.key === selection.anchorId);
    const endIdx = rawRows.findIndex((item) => item.key === selection.endId);
    if (anchorIdx < 0 || endIdx < 0) return [];
    const start = Math.min(anchorIdx, endIdx);
    const end = Math.max(anchorIdx, endIdx);
    const out: UnifiedDiffRow[] = [];
    for (let i = start; i <= end; i++) {
      const row = rawRows[i];
      if (row.rowType === "unified") {
        out.push(row);
      }
    }
    return out;
  }, [rawRows, selection]);

  const selectedUnifiedKeySet = useMemo(
    () => new Set(selectedUnifiedRows.map((r) => r.key)),
    [selectedUnifiedRows],
  );

  const selectedSplitBounds = useMemo(() => {
    if (!selection || selection.side === "unified") return null;
    const a = Number(selection.anchorId);
    const b = Number(selection.endId);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return { side: selection.side, min: Math.min(a, b), max: Math.max(a, b) };
  }, [selection]);

  // 汇总选中的代码行快照（按侧携带准确的工作区相对路径与版本引用，兼容重命名场景）
  const selectedCodeLines = useMemo<SelectedCodeLine[]>(() => {
    if (!diffData || !selection) return [];
    const lines: SelectedCodeLine[] = [];

    if (selection.side === "unified") {
      for (let i = 0; i < selectedUnifiedRows.length; i++) {
        const item = selectedUnifiedRows[i];
        if (item.kind === "remove" && item.originalLine !== null) {
          lines.push({
            side: "original",
            path: diffData.leftWorkspaceRelativePath,
            versionRef: diffData.leftVersionRef,
            lineNumber: item.originalLine,
            text: item.text,
            prefix: "-",
          });
        } else if (item.modifiedLine !== null) {
          lines.push({
            side: "modified",
            path: diffData.workspaceRelativePath,
            versionRef: diffData.rightVersionRef,
            lineNumber: item.modifiedLine,
            text: item.text,
            prefix: item.kind === "add" ? "+" : " ",
          });
        }
      }
      return lines;
    }

    if (selectedSplitBounds) {
      const isLeft = selectedSplitBounds.side === "left";
      const sourceLines = isLeft ? diffData.originalLines : diffData.modifiedLines;
      const versionRef = isLeft ? diffData.leftVersionRef : diffData.rightVersionRef;
      const sidePath = isLeft ? diffData.leftWorkspaceRelativePath : diffData.workspaceRelativePath;
      const sideTag = isLeft ? "original" : "modified";
      for (let ln = selectedSplitBounds.min; ln <= selectedSplitBounds.max; ln++) {
        const text = sourceLines[ln - 1];
        if (text !== undefined) {
          lines.push({
            side: sideTag,
            path: sidePath,
            versionRef,
            lineNumber: ln,
            text,
          });
        }
      }
    }

    return lines;
  }, [diffData, selectedSplitBounds, selectedUnifiedRows, selection]);

  // 按配置打开源文件统一逻辑（Paseo 内置查看器 / VS Code，含删除行邻近映射与暂存区提示）
  const launchVscode = useCallback(
    (targetLine?: number, infoNotice?: string) => {
      if (activeData && "worktreeExists" in activeData && !activeData.worktreeExists) {
        toast.show(t("diff.missingWorktreeWarning"), { variant: "warning" });
        return;
      }
      if (openFileTarget === "paseo") {
        const wsRelPath = activeData?.workspaceRelativePath ?? params.path;
        try {
          openFileInPaseo(workspaceLayout, workspaceDirectory, wsRelPath, targetLine);
          if (infoNotice) {
            toast.show(infoNotice, { variant: "info" });
          }
        } catch (err) {
          toast.error(
            t("common.openPaseoFailed", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
        return;
      }
      void openVscode({
        workspaceId,
        repoId: params.repoId,
        repoRelativePath: params.path,
        line: targetLine,
      })
        .then((res) => {
          const warningText =
            res.warningCode === "colon_in_path" ? t("common.vscodeGotoFallbackWarning") : res.warning;
          if (warningText) {
            toast.show(warningText, { variant: "warning" });
          } else if (infoNotice) {
            toast.show(infoNotice, { variant: "info" });
          }
        })
        .catch((err) => {
          toast.error(
            t("common.openVscodeFailed", { error: err instanceof Error ? err.message : String(err) }),
          );
        });
    },
    [
      activeData,
      openFileTarget,
      openVscode,
      params.path,
      params.repoId,
      t,
      toast,
      workspaceDirectory,
      workspaceId,
      workspaceLayout,
    ],
  );

  const handleJumpFromUnifiedRow = useCallback(
    (row: UnifiedDiffRow) => {
      if (!diffData) return;
      if (row.modifiedLine !== null && diffData.isRightWorktree) {
        launchVscode(row.modifiedLine);
        return;
      }
      if (row.modifiedLine !== null && !diffData.isRightWorktree) {
        launchVscode(
          row.modifiedLine,
          t("diff.stagedLineNotice", { line: row.modifiedLine }),
        );
        return;
      }
      const rowIdx = rawRows.findIndex((r) => r.key === row.key);
      const nearest = findNearestRightLine(rawRows, rowIdx >= 0 ? rowIdx : 0);
      launchVscode(nearest, t("diff.deletedLineNotice", { line: nearest }));
    },
    [diffData, launchVscode, rawRows, t],
  );

  const handleJumpFromSplitRow = useCallback(
    (side: "left" | "right", row: SplitDiffRow) => {
      if (!diffData) return;
      if (side === "right" && row.right) {
        if (diffData.isRightWorktree) {
          launchVscode(row.right.lineNumber);
        } else {
          launchVscode(
            row.right.lineNumber,
            t("diff.stagedLineNotice", { line: row.right.lineNumber }),
          );
        }
        return;
      }
      if (row.right) {
        launchVscode(
          row.right.lineNumber,
          t("diff.mappedLineNotice", { line: row.right.lineNumber }),
        );
        return;
      }
      const rowIdx = rawRows.findIndex((r) => r.key === row.key);
      const nearest = findNearestRightLine(rawRows, rowIdx >= 0 ? rowIdx : 0);
      launchVscode(nearest, t("diff.deletedLineNotice", { line: nearest }));
    },
    [diffData, launchVscode, rawRows, t],
  );

  // 工具栏点击「打开文件 / VS Code」：按选区所属侧别统一校验能否精确映射到当前工作树，绝不盲传历史/删除行号
  const handleToolbarJumpVscode = useCallback(() => {
    if (!diffData) {
      launchVscode(params.lineHint ?? 1);
      return;
    }
    if (selection?.side === "unified" && selectedUnifiedRows.length > 0) {
      handleJumpFromUnifiedRow(selectedUnifiedRows[0]);
      return;
    }
    if (selectedSplitBounds) {
      const matchRow = rawRows.find(
        (r): r is SplitDiffRow =>
          r.rowType === "split" &&
          (selectedSplitBounds.side === "left"
            ? r.left?.lineNumber === selectedSplitBounds.min
            : r.right?.lineNumber === selectedSplitBounds.min),
      );
      if (matchRow) {
        handleJumpFromSplitRow(selectedSplitBounds.side, matchRow);
        return;
      }
    }
    if (diffData.isRightWorktree) {
      launchVscode(params.lineHint ?? 1);
    } else {
      launchVscode(undefined, t("diff.stagedFileNotice"));
    }
  }, [
    diffData,
    handleJumpFromSplitRow,
    handleJumpFromUnifiedRow,
    launchVscode,
    params.lineHint,
    rawRows,
    selectedSplitBounds,
    selectedUnifiedRows,
    selection?.side,
    t,
  ]);

  const maxLineCount = diffData
    ? Math.max(diffData.originalLines.length, diffData.modifiedLines.length, 1)
    : 1;
  const numWidth = Math.max(36, String(maxLineCount).length * (codeStyle.fontSize * 0.65) + 12);
  const canJumpVscode = Boolean(activeData && "worktreeExists" in activeData && activeData.worktreeExists);
  const c = theme.colors;

  return (
    <View
      style={{ flex: 1, backgroundColor: c.surface0 }}
      onLayout={(ev) => setPanelWidth(ev.nativeEvent.layout.width)}
    >
      {/* 顶部工具栏 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          paddingHorizontal: 12,
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        {/* 左侧文件信息（预览态双击文件名栏也可直接锁定标签） */}
        <View
          {...webTooltipProps(
            isPreviewMode
              ? t("diff.headerPreviewTip", { path: activeData?.workspaceRelativePath ?? params.path })
              : (activeData?.workspaceRelativePath ?? params.path),
            { bg: c.surface2, border: c.border, fg: c.foreground },
          )}
          style={{ flex: 1, minWidth: 160, marginRight: 8 }}
        >
          <Pressable
            onPress={() => {
              if (!isPreviewMode) return;
              const now = Date.now();
              if (now - lastHeaderClickAtRef.current <= DOUBLE_CLICK_THRESHOLD_MS) {
                lastHeaderClickAtRef.current = 0;
                handlePinTab();
              } else {
                lastHeaderClickAtRef.current = now;
              }
            }}
            style={[
              { flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 },
              webCursor(isPreviewMode ? "pointer" : "default"),
            ]}
          >
          <View style={{ marginRight: 6 }}>
            <Icon icon={resolveFileIcon(params.path)} size={ui.iconLg} />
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
            {getBaseName(params.path)}
          </Text>
          {diffData ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: c.surface2,
                marginRight: 8,
              }}
            >
              <Text
                selectable={false}
                numberOfLines={1}
                style={[ui.fontStyle, { color: c.foregroundMuted, fontSize: ui.badge }, webNoSelect()]}
              >
                {diffData.leftLabel} → {diffData.rightLabel}
              </Text>
            </View>
          ) : null}
          <Text
            selectable={false}
            numberOfLines={1}
            style={[ui.fontStyle, { color: c.foregroundMuted, fontSize: ui.meta, flexShrink: 1 }, webNoSelect()]}
          >
            {activeData?.workspaceRelativePath ?? params.path}
          </Text>
          </Pressable>
        </View>

        {/* 右侧操作按钮 */}
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {/* 预览态提供一键锁定固定为独立 Tab */}
          {isPreviewMode ? (
            <PillButton
              label={t("diff.pinTab")}
              icon="Pin"
              fontSize={ui.meta}
              iconSize={ui.iconSm}
              theme={theme}
              variant="ghost"
              title={t("diff.pinTabTip")}
              onPress={handlePinTab}
              style={{ marginRight: 6 }}
            />
          ) : null}
          {/* Auto / 分栏 / 单栏 手动切换 */}
          {!layout.compact ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: 5,
                marginRight: 6,
                overflow: "hidden",
              }}
            >
              {(["auto", "split", "unified"] as const).map((mode) => {
                const label =
                  mode === "auto"
                    ? t("diff.modeAuto")
                    : mode === "split"
                      ? t("diff.modeSplit")
                      : t("diff.modeUnified");
                const modeTitle =
                  mode === "auto"
                    ? t("diff.modeAutoTip")
                    : mode === "split"
                      ? t("diff.modeSplitTip")
                      : t("diff.modeUnifiedTip");
                const active = tabState.viewMode === mode;
                return (
                  <View
                    key={mode}
                    {...webTooltipProps(modeTitle, { bg: c.surface2, border: c.border, fg: c.foreground })}
                  >
                    <Pressable
                      onPress={() => setTabState({ ...tabState, viewMode: mode })}
                      style={[
                        {
                          paddingHorizontal: 7,
                          paddingVertical: 3,
                          backgroundColor: active ? c.surface2 : "transparent",
                        },
                        webCursor("pointer"),
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? c.foreground : c.foregroundMuted,
                          fontSize: 11,
                          fontWeight: active ? "600" : "400",
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ) : null}

          {/* 折叠未改动行开关 */}
          {diffData ? (
            <CompactIconButton
              icon={tabState.collapseUnchanged ? "FoldVertical" : "UnfoldVertical"}
              size={ui.iconMd}
              theme={theme}
              active={tabState.collapseUnchanged}
              title={tabState.collapseUnchanged ? t("diff.unfoldAllTip") : t("diff.foldAllTip")}
              onPress={() => setTabState({ ...tabState, collapseUnchanged: !tabState.collapseUnchanged })}
              style={{ marginRight: 4 }}
            />
          ) : null}

          {/* 上一处 / 下一处变更块导航 */}
          {changeAnchors.length > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", marginRight: 6 }}>
              <CompactIconButton
                icon="ChevronUp"
                size={ui.iconMd}
                theme={theme}
                title={t("diff.prevChangeTip")}
                onPress={() => jumpToChange(-1)}
              />
              <Text style={[ui.fontStyle, { color: c.foregroundMuted, fontSize: ui.meta, marginHorizontal: 3 }]}>
                {Math.min(activeChangeCursor + 1, changeAnchors.length)}/{changeAnchors.length}
              </Text>
              <CompactIconButton
                icon="ChevronDown"
                size={ui.iconMd}
                theme={theme}
                title={t("diff.nextChangeTip")}
                onPress={() => jumpToChange(1)}
              />
            </View>
          ) : null}

          {/* 手动刷新：审阅中不盲目覆盖冻结快照以免行号错位，仅拉取最新数据并触发提示条 */}
          <CompactIconButton
            icon="RefreshCw"
            size={ui.iconMd}
            theme={theme}
            title={t("diff.refreshTip")}
            onPress={() => {
              if (!hasActiveReview && query.data) {
                setFrozenState({ key: fileKey, data: query.data });
              }
              void queryClient.invalidateQueries({ queryKey });
            }}
            style={{ marginRight: 4 }}
          />

          {/* 按配置打开源文件（Paseo 内置查看器 / 本机 VS Code，通过侧别映射校验） */}
          <PillButton
            label={openFileTarget === "paseo" ? t("diff.openFileBtn") : t("diff.openVscodeBtn")}
            icon={openFileTarget === "paseo" ? "FileText" : "ExternalLink"}
            fontSize={ui.meta}
            iconSize={ui.iconSm}
            theme={theme}
            variant="default"
            title={
              !canJumpVscode
                ? t("diff.openDisabledTip")
                : openFileTarget === "paseo"
                  ? t("diff.openPaseoTip")
                  : t("diff.openVscodeTip")
            }
            disabled={!canJumpVscode}
            onPress={handleToolbarJumpVscode}
          />
        </View>
      </View>

      {/* 告警提示条（Diff 超时降级 / 写批注时检测到新快照） */}
      {diffData?.hitTimeout ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 5,
            backgroundColor: c.surface1,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          }}
        >
          <Text style={{ color: c.statusWarning, fontSize: 11 }}>
            {t("diff.timeoutBanner")}
          </Text>
        </View>
      ) : null}

      {hasNewerSnapshot && !hasActiveReview ? null : hasNewerSnapshot ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 12,
            paddingVertical: 5,
            backgroundColor: c.surface2,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          }}
        >
          <Text style={{ color: c.foreground, fontSize: 11 }}>
            {t("diff.frozenBanner")}
          </Text>
          <Pressable
            onPress={() => {
              if (query.data) {
                setFrozenState({ key: fileKey, data: query.data });
                setSelection(null);
              }
            }}
            style={[{ paddingHorizontal: 6, paddingVertical: 2 }, webCursor("pointer")]}
          >
            <Text style={{ color: c.foreground, fontSize: 11, fontWeight: "600", textDecorationLine: "underline" }}>
              {t("diff.switchLatest")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Diff 正文区 */}
      {query.error ? (
        <View style={{ padding: 16 }}>
          <Text style={{ color: c.statusDanger, fontSize: 13 }}>
            {t("diff.loadFailed", {
              error: query.error instanceof Error ? query.error.message : String(query.error),
            })}
          </Text>
        </View>
      ) : !activeData || panelWidth === 0 ? (
        <Loading />
      ) : activeData.kind === "binary" || activeData.kind === "too_large" || activeData.kind === "empty" ? (
        <View style={{ padding: 20 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>
            {(() => {
              if (activeData.kind === "binary") return t("diff.reasonBinary");
              if (activeData.kind === "too_large") {
                return t("diff.reasonTooLarge", { mb: (activeData.sizeBytes / 1024 / 1024).toFixed(2) });
              }
              if (activeData.reasonCode === "missing") return t("diff.reasonMissing");
              if (activeData.reasonCode === "identical") return t("diff.reasonIdentical");
              return activeData.reason;
            })()}
          </Text>
        </View>
      ) : activeData.kind === "submodule" ? (
        <View style={{ padding: 20 }}>
          <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600", marginBottom: 6 }}>
            {t("diff.submoduleTitle")}
          </Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 12, fontFamily: codeStyle.fontFamily }}>
            {activeData.summary}
          </Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          style={{ flex: 1, backgroundColor: diffPalette.codeBg }}
          data={displayItems}
          keyExtractor={(item) => item.key}
          initialNumToRender={60}
          maxToRenderPerBatch={40}
          windowSize={11}
          viewabilityConfig={viewabilityConfig}
          onViewableItemsChanged={onViewableItemsChanged}
          onScrollToIndexFailed={({ index, averageItemLength }) => {
            const version = listVersionRef.current;
            listRef.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
            if (scrollRetryTimerRef.current) {
              clearTimeout(scrollRetryTimerRef.current);
            }
            scrollRetryTimerRef.current = setTimeout(() => {
              scrollRetryTimerRef.current = null;
              if (listVersionRef.current === version && index >= 0 && index < displayItemsLenRef.current) {
                listRef.current?.scrollToIndex({ index, animated: false });
              }
            }, 60);
          }}
          renderItem={({ item }) => {
            if (item.rowType === "fold") {
              return (
                <FoldBar
                  item={item}
                  diffPalette={diffPalette}
                  ui={ui}
                  onRevealAbove={handleRevealAbove}
                  onRevealAll={handleRevealAll}
                  onRevealBelow={handleRevealBelow}
                />
              );
            }

            if (item.rowType === "unified") {
              const useOrig = item.kind === "remove";
              const lineIdx = useOrig ? (item.originalLine ?? 1) - 1 : (item.modifiedLine ?? 1) - 1;
              const tokens = useOrig
                ? origHighlight.tokensByLine.get(lineIdx)
                : modHighlight.tokensByLine.get(lineIdx);
              const pal = useOrig ? origHighlight.palette : modHighlight.palette;

              return (
                <UnifiedRowView
                  row={item}
                  numWidth={numWidth}
                  selected={selectedUnifiedKeySet.has(item.key)}
                  tokens={tokens}
                  palette={pal}
                  diffPalette={diffPalette}
                  theme={theme}
                  codeStyle={codeStyle}
                  canJumpVscode={canJumpVscode}
                  openFileTarget={openFileTarget}
                  onSelect={handleSelectUnified}
                  onJumpVscode={handleJumpFromUnifiedRow}
                />
              );
            }

            const leftTokens = item.left
              ? origHighlight.tokensByLine.get(item.left.lineNumber - 1)
              : undefined;
            const rightTokens = item.right
              ? modHighlight.tokensByLine.get(item.right.lineNumber - 1)
              : undefined;
            const leftSelected = Boolean(
              item.left &&
                selectedSplitBounds &&
                selectedSplitBounds.side === "left" &&
                item.left.lineNumber >= selectedSplitBounds.min &&
                item.left.lineNumber <= selectedSplitBounds.max,
            );
            const rightSelected = Boolean(
              item.right &&
                selectedSplitBounds &&
                selectedSplitBounds.side === "right" &&
                item.right.lineNumber >= selectedSplitBounds.min &&
                item.right.lineNumber <= selectedSplitBounds.max,
            );

            return (
              <SplitRowView
                row={item}
                numWidth={numWidth}
                leftSelected={leftSelected}
                rightSelected={rightSelected}
                leftTokens={leftTokens}
                rightTokens={rightTokens}
                leftPalette={origHighlight.palette}
                rightPalette={modHighlight.palette}
                diffPalette={diffPalette}
                theme={theme}
                codeStyle={codeStyle}
                canJumpVscode={canJumpVscode}
                openFileTarget={openFileTarget}
                onSelectSide={handleSelectSplitSide}
                onJumpVscode={handleJumpFromSplitRow}
              />
            );
          }}
        />
      )}

      {/* 底部锚定 AI 审阅批注栏（位于 FlatList 外部，杜绝失焦与丢草稿） */}
      {activeData ? (
        <ReviewComposerBar
          host={host}
          theme={theme}
          workspaceId={workspaceId}
          workspaceRelativePath={activeData.workspaceRelativePath}
          lang={diffData?.lang ?? "text"}
          selectedLines={selectedCodeLines}
          draft={tabState.draft}
          onDraftChange={(draft) => {
            setCachedFileDraft(fileKey, draft);
            setTabState({ ...tabState, draft });
          }}
          onClearSelection={() => {
            setSelection(null);
            setRangeSelectMode(false);
          }}
          rangeSelectMode={rangeSelectMode}
          onToggleRangeSelectMode={() => setRangeSelectMode((v) => !v)}
          hasNewerSnapshot={hasNewerSnapshot}
          onApplyLatestSnapshot={() => {
            if (query.data) {
              setFrozenState({ key: fileKey, data: query.data });
              setSelection(null);
              setRangeSelectMode(false);
            }
          }}
          ui={ui}
        />
      ) : null}
    </View>
  );
}
