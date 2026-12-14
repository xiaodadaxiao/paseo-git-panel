import { type PluginHostProps, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type DiffGroup,
  type DiscardPreviewItem,
  type FileChange,
  type OpenFileTarget,
  type RepoSnapshot,
  type SyncPhaseDetail,
  commitRpc,
  discardPreviewRpc,
  discardRpc,
  expandUntrackedRpc,
  openVscodeRpc,
  stageRpc,
  syncStartRpc,
  syncStatusRpc,
  unstageRpc,
} from "../../shared/contracts";
import { resolveFileIcon, resolveFolderIcon } from "../../shared/fileIcons";
import {
  canCommitAndPush,
  canPublishBranch,
  hasPendingSync,
  hasTrackingUpstream,
  resolveCommitTriggerStrategy,
  resolvePrimaryRepoAction,
  resolvePublishTarget,
} from "../git/actionButton";
import { getBaseName, getDirName, sortFileChangesForList } from "../git/fileTree";
import { DOUBLE_CLICK_THRESHOLD_MS } from "../tabPreview";
import type { UiTypographyConfig } from "../hooks/useAppearanceConfig";
import { messages } from "../i18n";
import { type DiffPalette, getGitStatusColor } from "../theme";
import {
  type WebTooltipColors,
  getSubmitShortcutHint,
  isSubmitShortcutEvent,
  supportsWebHover,
  webCursor,
  webHoverProps,
  webNoSelect,
  webTooltipProps,
} from "../web";
import { CompactIconButton } from "./CodeText";
import type { ConfirmDialogState } from "./ConfirmModal";
import type { RemotePickerDialogState, SmartCommitDialogState } from "./GitActionModal";

/**
 * 来自顶栏的一键展开/收起指令
 */
export interface TreeExpandCommand {
  /** 指令模式：expand=全部展开，collapse=全部收起 */
  mode: "expand" | "collapse";
  /** 递增序号（每次点击加一触发响应） */
  seq: number;
}

/**
 * 单个 Git 仓库区块组件入参
 */
export interface RepoSectionProps {
  /** Paseo 工作区 ID */
  workspaceId: string;
  /** 仓库当前状态快照 */
  repo: RepoSnapshot;
  /** 是否多仓库模式（单仓模式精简仓库外层标题栏） */
  isMultiRepo: boolean;
  /** 是否处于紧凑/触屏布局（紧凑布局下操作按钮常显，桌面宽屏下悬停显示） */
  compact: boolean;
  /** 当前仓库区块是否展开 */
  expanded: boolean;
  /** 折叠/展开仓库区块回调 */
  onToggleExpand: () => void;
  /** 顶栏一键展开/收起树节点指令（可选） */
  expandCommand?: TreeExpandCommand | null;
  /** 单仓模式下向顶栏同步当前是否存在已展开分组的回调 */
  onHasExpandedGroupChange?: (hasExpanded: boolean) => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** Diff 与状态语义配色 */
  diffPalette: DiffPalette;
  /** 面板界面排版配置（字体族与字号） */
  ui: UiTypographyConfig;
  /** 操作完成后触发状态刷新回调 */
  onMutated: () => void;
  /** 全局刷新递增号（用于触发已展开未跟踪目录的失效重载） */
  refreshEpoch: number;
  /** 打开 Diff Tab 回调（pinned=false 复用单一预览 Tab，pinned=true 锁定独立 Tab） */
  onOpenDiff: (repo: RepoSnapshot, file: FileChange, group: DiffGroup, pinned: boolean) => void;
  /** 打开代码高亮预览 Tab 回调（pinned=false 复用单一预览 Tab，pinned=true 锁定独立 Tab） */
  onOpenPreview: (repo: RepoSnapshot, file: FileChange, pinned: boolean) => void;
  /** 打开源文件目标方式（paseo=Paseo 内置文件面板，vscode=本机 VS Code） */
  openFileTarget: OpenFileTarget;
  /** 是否开启智能提交（关闭时无暂存更改优先展示发布/同步按钮，并在兜底提交时弹窗确认） */
  enableSmartCommit: boolean;
  /** 保存开启智能提交设置的回调 */
  onEnableSmartCommit: () => Promise<{ ok: boolean; error?: string }>;
  /** 在 Paseo 内置查看器打开源文件回调 */
  onOpenInPaseo: (repo: RepoSnapshot, file: FileChange) => void;
  /** 唤起二次确认弹窗回调 */
  onRequestConfirm: (dialog: ConfirmDialogState) => void;
  /** 唤起 Smart Commit 确认弹窗回调 */
  onRequestSmartCommit: (dialog: SmartCommitDialogState) => void;
  /** 唤起多远程仓库选择弹窗回调 */
  onRequestRemotePicker: (dialog: RemotePickerDialogState) => void;
  /** 仓库提交成功后在触发刷新前登记临时保留态的回调 */
  onCommitted: (repo: RepoSnapshot) => void;
  /** 远程推送/同步/发布成功后的回调（用于在新快照确认无待处理状态后清理临时保留态） */
  onRemoteSynced: (repoId: string) => void;
  /** 远程任务运行态变化回调（用于在任务执行期间保护仓库不被多仓筛选卸载而丢失轮询） */
  onSyncActiveChange: (repoId: string, active: boolean) => void;
}

/**
 * 生成 Git 变更状态字母对应的多语言悬浮提示文案
 */
function getGitStatusTitle(
  file: FileChange,
  t: ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"],
): string {
  if (file.conflict) {
    return t("repo.statusConflict", { code: file.conflict });
  }
  switch (file.status) {
    case "M":
      return t("repo.statusModified");
    case "A":
      return t("repo.statusAdded");
    case "D":
      return t("repo.statusDeleted");
    case "R":
      return file.from ? t("repo.statusRenamedFrom", { from: file.from }) : t("repo.statusRenamed");
    case "C":
      return t("repo.statusCopied");
    case "?":
      return t("repo.statusUntracked");
    default:
      return t("repo.statusUnknown", { status: file.status });
  }
}

/**
 * 变更分组标题行组件入参（对齐 VS Code：悬停显示分组快捷操作，右侧固定数量徽章）
 */
interface ChangeGroupHeaderProps {
  /** 分组展示标题 */
  title: string;
  /** 分组内文件数量 */
  count: number;
  /** 分组类型 */
  diffGroup: DiffGroup;
  /** 当前分组是否折叠 */
  isCollapsed: boolean;
  /** 是否正在执行写操作 */
  isBusy: boolean;
  /** 是否仅在桌面鼠标悬停时显示操作按钮 */
  hoverOnlyActions: boolean;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** Diff 语义配色 */
  diffPalette: DiffPalette;
  /** 面板界面排版与图标尺寸配置 */
  ui: UiTypographyConfig;
  /** 悬浮提示配色 */
  tooltipColors: WebTooltipColors;
  /** 切换折叠回调 */
  onToggle: () => void;
  /** 放弃全部未暂存更改回调 */
  onDiscardAll: () => void;
  /** 暂存全部更改回调 */
  onStageAll: () => void;
  /** 取消暂存全部更改回调 */
  onUnstageAll: () => void;
}

/**
 * VS Code 风格分组标题行（平时仅展示折叠箭头、分组名与右侧数量徽章，鼠标悬停时在数量左侧显示批量操作图标）
 */
const ChangeGroupHeader = memo(function ChangeGroupHeader({
  title,
  count,
  diffGroup,
  isCollapsed,
  isBusy,
  hoverOnlyActions,
  theme,
  diffPalette,
  ui,
  tooltipColors,
  onToggle,
  onDiscardAll,
  onStageAll,
  onUnstageAll,
}: ChangeGroupHeaderProps) {
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const showActions = !hoverOnlyActions || hovered;

  return (
    <View
      {...webHoverProps(setHovered)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        height: Math.max(26, ui.iconMd + 12),
        paddingHorizontal: 6,
        backgroundColor: hovered ? diffPalette.hoverRowBg : "transparent",
        borderRadius: 4,
      }}
    >
      <View
        {...webTooltipProps(
          isCollapsed ? t("repo.expandGroup", { title }) : t("repo.collapseGroup", { title }),
          tooltipColors,
        )}
        style={{ flex: 1, minWidth: 0, marginRight: 6 }}
      >
        <Pressable
          onPress={onToggle}
          style={[{ flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 }, webCursor("pointer")]}
        >
          <View style={{ marginRight: 4 }}>
            <Icon
              name={isCollapsed ? "ChevronRight" : "ChevronDown"}
              size={ui.iconSm}
              color={c.foregroundMuted}
            />
          </View>
          <Text
            selectable={false}
            numberOfLines={1}
            style={[
              ui.fontStyle,
              {
                color: c.foregroundMuted,
                fontSize: ui.meta,
                fontWeight: "600",
                textTransform: "uppercase",
                flexShrink: 1,
              },
              webNoSelect(),
            ]}
          >
            {title}
          </Text>
        </Pressable>
      </View>

      {/* 右侧：悬停时出现分组快捷操作，最右侧始终固定显示数量徽章 */}
      <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
        {showActions ? (
          <View style={{ flexDirection: "row", alignItems: "center", marginRight: 4 }}>
            {diffGroup === "changes" ? (
              <>
                <CompactIconButton
                  icon="Undo2"
                  size={ui.iconMd}
                  theme={theme}
                  disabled={isBusy}
                  title={t("repo.discardAllTip")}
                  onPress={onDiscardAll}
                  style={{ marginRight: 2 }}
                />
                <CompactIconButton
                  icon="Plus"
                  size={ui.iconMd}
                  theme={theme}
                  disabled={isBusy}
                  title={t("repo.stageAllTip")}
                  onPress={onStageAll}
                />
              </>
            ) : diffGroup === "staged" ? (
              <CompactIconButton
                icon="Minus"
                size={ui.iconMd}
                theme={theme}
                disabled={isBusy}
                title={t("repo.unstageAllTip")}
                onPress={onUnstageAll}
              />
            ) : (
              <CompactIconButton
                icon="Plus"
                size={ui.iconMd}
                theme={theme}
                disabled={isBusy}
                title={t("repo.resolveAllTip")}
                onPress={onStageAll}
              />
            )}
          </View>
        ) : null}

        <View
          style={{
            minWidth: 18,
            alignItems: "center",
            paddingHorizontal: 5,
            paddingVertical: 1,
            borderRadius: 9,
            backgroundColor: c.surface2,
          }}
        >
          <Text
            selectable={false}
            style={[ui.fontStyle, { color: c.foregroundMuted, fontSize: ui.badge, fontWeight: "600" }, webNoSelect()]}
          >
            {count}
          </Text>
        </View>
      </View>
    </View>
  );
});

/**
 * 列表视图单条变更文件行组件入参（对齐 VS Code：文件名主显 + 淡色相对目录 + 悬停操作图标 + 右侧固定状态徽标）
 */
interface ChangeFileRowProps {
  /** 文件变更数据 */
  file: FileChange;
  /** 所属分组 */
  diffGroup: DiffGroup;
  /** 是否正在执行写操作 */
  isBusy: boolean;
  /** 是否仅在桌面鼠标悬停时显示操作按钮 */
  hoverOnlyActions: boolean;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** Diff 语义配色 */
  diffPalette: DiffPalette;
  /** 面板界面排版与图标尺寸配置 */
  ui: UiTypographyConfig;
  /** 悬浮提示配色 */
  tooltipColors: WebTooltipColors;
  /** 打开源文件目标方式（paseo / vscode） */
  openFileTarget: OpenFileTarget;
  /** 点击行主体（打开 Diff 或展开未跟踪目录） */
  onPressMain: (file: FileChange) => void;
  /** 点击高亮预览按钮 */
  onPressPreview: (file: FileChange) => void;
  /** 点击打开源文件按钮（按配置打开 Paseo 或 VS Code） */
  onPressOpenSource: (file: FileChange) => void;
  /** 点击暂存按钮 */
  onPressStage: (file: FileChange) => void;
  /** 点击取消暂存按钮 */
  onPressUnstage: (file: FileChange) => void;
  /** 点击放弃更改按钮 */
  onPressDiscard: (file: FileChange) => void;
}

/**
 * VS Code 风格列表文件行（主显文件名、淡色相对当前项目目录路径、平时隐藏操作图标仅悬停显示、最右侧固定 M/U 等状态）
 */
const ChangeFileRow = memo(function ChangeFileRow({
  file,
  diffGroup,
  isBusy,
  hoverOnlyActions,
  theme,
  diffPalette,
  ui,
  tooltipColors,
  openFileTarget,
  onPressMain,
  onPressPreview,
  onPressOpenSource,
  onPressStage,
  onPressUnstage,
  onPressDiscard,
}: ChangeFileRowProps) {
  const [hovered, setHovered] = useState(false);
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const showActions = !hoverOnlyActions || hovered;
  const statusColor = getGitStatusColor(file.status, diffPalette);
  const statusBadge = file.conflict ?? (file.status === "?" ? "U" : file.status);
  const isCollapsedUntrackedDir = Boolean(file.isDir);
  const fileName = getBaseName(file.path);
  const dirPath = getDirName(file.path);
  // 淡色副文案优先显示相对当前项目根目录的父目录路径；若为根目录重命名则显示原文件名
  const secondaryPath = dirPath || (file.from ? `← ${getBaseName(file.from)}` : "");
  const mainTooltip = isCollapsedUntrackedDir
    ? t("repo.expandUntrackedDirTip", { path: file.path })
    : file.from
      ? t("repo.openDiffRenamedTip", { from: file.from, path: file.path })
      : t("repo.openDiffTip", { path: file.path });

  return (
    <View
      {...webHoverProps(setHovered)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        height: Math.max(24, ui.iconSm + 12),
        paddingLeft: 14,
        paddingRight: 8,
        borderRadius: 4,
        backgroundColor: hovered ? diffPalette.hoverRowBg : "transparent",
      }}
    >
      {/* 左侧：文件图标 + 主显文件名 + 淡色相对目录路径 */}
      <View
        {...webTooltipProps(mainTooltip, tooltipColors)}
        style={{ flex: 1, minWidth: 0, marginRight: 6 }}
      >
        <Pressable
          onPress={() => onPressMain(file)}
          style={[
            { flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 },
            webCursor("pointer"),
          ]}
        >
          <View style={{ marginRight: 6, flexShrink: 0 }}>
            {file.isSubmodule ? (
              <Icon name="Package" size={ui.iconSm} color={c.foregroundMuted} />
            ) : isCollapsedUntrackedDir ? (
              <Icon icon={resolveFolderIcon(fileName, false)} size={ui.iconMd} />
            ) : (
              <Icon icon={resolveFileIcon(fileName)} size={ui.iconMd} />
            )}
          </View>
          <Text
            selectable={false}
            numberOfLines={1}
            style={[
              ui.fontStyle,
              {
                color: file.status === "D" ? c.foregroundMuted : c.foreground,
                fontSize: ui.body,
                textDecorationLine: file.status === "D" ? "line-through" : "none",
                flexShrink: 1,
                minWidth: 0,
              },
              webNoSelect(),
            ]}
          >
            {isCollapsedUntrackedDir ? `${fileName}/` : fileName}
          </Text>
          {secondaryPath ? (
            <Text
              selectable={false}
              numberOfLines={1}
              style={[
                ui.fontStyle,
                {
                  color: c.foregroundMuted,
                  opacity: 0.72,
                  fontSize: ui.meta,
                  marginLeft: 6,
                  flexShrink: 100,
                  minWidth: 0,
                },
                webNoSelect(),
              ]}
            >
              {secondaryPath}
            </Text>
          ) : null}
        </Pressable>
      </View>

      {/* 右侧：平时隐藏操作图标仅悬停时显示，最右侧固定状态徽标 */}
      <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
        {showActions ? (
          <View style={{ flexDirection: "row", alignItems: "center", marginRight: 2 }}>
            {!isCollapsedUntrackedDir && !file.isSubmodule && file.status !== "D" ? (
              <>
                <CompactIconButton
                  icon="Eye"
                  size={ui.iconSm}
                  theme={theme}
                  title={t("repo.previewFileTip")}
                  onPress={() => onPressPreview(file)}
                />
                <CompactIconButton
                  icon={openFileTarget === "paseo" ? "FileText" : "ExternalLink"}
                  size={ui.iconSm}
                  theme={theme}
                  title={openFileTarget === "paseo" ? t("repo.openInPaseoTip") : t("repo.openInVscodeTip")}
                  onPress={() => onPressOpenSource(file)}
                />
              </>
            ) : null}

            {diffGroup === "staged" ? (
              <CompactIconButton
                icon="Minus"
                size={ui.iconSm}
                theme={theme}
                disabled={isBusy}
                title={t("repo.unstageTip")}
                onPress={() => onPressUnstage(file)}
              />
            ) : (
              <>
                {diffGroup === "changes" && !file.isSubmodule ? (
                  <CompactIconButton
                    icon="Undo2"
                    size={ui.iconSm}
                    theme={theme}
                    disabled={isBusy}
                    title={t("repo.discardTip")}
                    onPress={() => onPressDiscard(file)}
                  />
                ) : null}
                <CompactIconButton
                  icon="Plus"
                  size={ui.iconSm}
                  theme={theme}
                  disabled={isBusy}
                  title={diffGroup === "conflicts" ? t("repo.resolveStageTip") : t("repo.stageTip")}
                  onPress={() => onPressStage(file)}
                />
              </>
            )}
          </View>
        ) : null}

        <View {...webTooltipProps(getGitStatusTitle(file, t), tooltipColors)}>
          <Text
            selectable={false}
            style={[
              ui.fontStyle,
              {
                width: Math.max(20, ui.body + 7),
                textAlign: "right",
                fontSize: ui.meta,
                fontWeight: "700",
                color: statusColor,
              },
              webNoSelect(),
            ]}
          >
            {statusBadge}
          </Text>
        </View>
      </View>
    </View>
  );
});

/**
 * 单个 Git 仓库操作与变更文件列表面板（对齐 VS Code Source Control 列表视图体验）
 */
export function RepoSection({
  workspaceId,
  repo,
  isMultiRepo,
  compact,
  expanded,
  onToggleExpand,
  expandCommand = null,
  onHasExpandedGroupChange,
  theme,
  diffPalette,
  ui,
  onMutated,
  refreshEpoch,
  onOpenDiff,
  onOpenPreview,
  openFileTarget,
  enableSmartCommit,
  onEnableSmartCommit,
  onOpenInPaseo,
  onRequestConfirm,
  onRequestSmartCommit,
  onRequestRemotePicker,
  onCommitted,
  onRemoteSynced,
  onSyncActiveChange,
}: RepoSectionProps) {
  const stage = useRpc(stageRpc);
  const unstage = useRpc(unstageRpc);
  const discardPreview = useRpc(discardPreviewRpc);
  const discard = useRpc(discardRpc);
  const commit = useRpc(commitRpc);
  const syncStart = useRpc(syncStartRpc);
  const syncStatus = useRpc(syncStatusRpc);
  const expandUntracked = useRpc(expandUntrackedRpc);
  const openVscode = useRpc(openVscodeRpc);
  const toast = useToast();
  const { t } = useTranslation(messages);
  // 保持最新翻译函数引用，确保异步同步轮询结束时也能使用当前切换后的界面语言
  const tRef = useRef(t);
  tRef.current = t;
  const submitShortcut = useMemo(() => getSubmitShortcutHint(), []);

  const [commitMessage, setCommitMessage] = useState("");
  const [commitFocused, setCommitFocused] = useState(false);
  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const [repoHeaderHovered, setRepoHeaderHovered] = useState(false);
  const [inputContentHeight, setInputContentHeight] = useState(30);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<{
    action: "fetch" | "pull" | "push" | "sync" | "publish";
    detail: SyncPhaseDetail | null;
    fallbackText: string | null;
    starting?: boolean;
  } | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  // 按未跟踪目录路径缓存按需展开后的文件列表
  const [expandedUntrackedMap, setExpandedUntrackedMap] = useState<
    Record<string, { files: FileChange[]; truncated: boolean }>
  >({});
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  // 记录最近一次点击的文件键与时间戳，用于识别双击锁定标签页（对齐 VS Code 预览标签语义）
  const lastFileClickRef = useRef<{ key: string; at: number } | null>(null);

  const handlePressWithDoubleClick = (clickKey: string, action: (pinned: boolean) => void) => {
    const now = Date.now();
    const prev = lastFileClickRef.current;
    if (prev && prev.key === clickKey && now - prev.at <= DOUBLE_CLICK_THRESHOLD_MS) {
      lastFileClickRef.current = null;
      action(true);
      return;
    }
    lastFileClickRef.current = { key: clickKey, at: now };
    action(false);
  };

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      onSyncActiveChange(repo.repoId, false);
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
      }
    };
  }, [onSyncActiveChange, repo.repoId]);

  // Rebase 态预填提交信息
  useEffect(() => {
    if (repo.operation === "rebase" && repo.rebaseMessage && !commitMessage) {
      setCommitMessage(repo.rebaseMessage);
    }
  }, [repo.operation, repo.rebaseMessage, commitMessage]);

  // 响应顶栏「全部展开 / 全部收起」指令（多仓收起时外层仓库已折叠，保留内部分组展开态以免单独打开仓库时分组仍是收起状态）
  const lastExpandSeqRef = useRef(0);
  useEffect(() => {
    if (!expandCommand || expandCommand.seq === lastExpandSeqRef.current) return;
    lastExpandSeqRef.current = expandCommand.seq;
    if (expandCommand.mode === "expand") {
      setCollapsedGroups(new Set());
      return;
    }
    if (!isMultiRepo) {
      setCollapsedGroups(new Set(["conflicts", "staged", "changes"]));
    }
  }, [expandCommand, isMultiRepo]);

  // 每次将仓库从收起态展开时，默认自动展开「合并冲突 / 已暂存更改 / 更改」分组
  const prevExpandedRef = useRef(expanded);
  useEffect(() => {
    if (expanded && !prevExpandedRef.current) {
      setCollapsedGroups(new Set());
    }
    prevExpandedRef.current = expanded;
  }, [expanded]);

  // 当仓库刷新时间戳或手动刷新信号变化时，自动重新同步已展开的未跟踪目录内容，避免持续显示旧清单
  const expandedDirKeysRef = useRef<string[]>([]);
  expandedDirKeysRef.current = Object.keys(expandedUntrackedMap);
  const prevRefreshRef = useRef(`${repo.updatedAt}:${refreshEpoch}`);

  useEffect(() => {
    const token = `${repo.updatedAt}:${refreshEpoch}`;
    if (token === prevRefreshRef.current) return;
    prevRefreshRef.current = token;

    const openDirs = expandedDirKeysRef.current;
    if (openDirs.length === 0) return;
    const activeUntrackedDirSet = new Set(
      repo.changes.filter((item) => item.isDir).map((item) => item.path),
    );
    let cancelled = false;
    void Promise.all(
      openDirs.map(async (dirPath) => {
        if (!activeUntrackedDirSet.has(dirPath)) {
          return { dirPath, res: null };
        }
        try {
          const res = await expandUntracked({ workspaceId, repoId: repo.repoId, dirPath });
          return { dirPath, res };
        } catch {
          return { dirPath, res: null };
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setExpandedUntrackedMap((prev) => {
        const next: Record<string, { files: FileChange[]; truncated: boolean }> = {};
        for (const { dirPath, res } of entries) {
          if (res && prev[dirPath]) {
            next[dirPath] = res;
          }
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [repo.updatedAt, repo.changes, repo.repoId, refreshEpoch, expandUntracked, workspaceId]);

  // 合并已按需展开的未跟踪目录文件到 Changes 列表中，同时收集仍展开的目录清单供用户重新扫描/收起
  const expandedUntrackedDirs = useMemo(
    () => repo.changes.filter((item) => item.isDir && Boolean(expandedUntrackedMap[item.path])).map((item) => item.path),
    [repo.changes, expandedUntrackedMap],
  );

  const resolvedChanges = useMemo<FileChange[]>(() => {
    const out: FileChange[] = [];
    for (let i = 0; i < repo.changes.length; i++) {
      const item = repo.changes[i];
      if (item.isDir && expandedUntrackedMap[item.path]) {
        out.push(...expandedUntrackedMap[item.path].files);
      } else {
        out.push(item);
      }
    }
    return out;
  }, [repo.changes, expandedUntrackedMap]);

  const totalDirtyCount = repo.conflicts.length + repo.staged.length + resolvedChanges.length;

  // 单仓模式下根据实际非空分组的折叠状态同步顶栏「展开 / 收起」按钮文案
  useEffect(() => {
    if (isMultiRepo || !onHasExpandedGroupChange) return;
    const activeGroups: string[] = [];
    if (repo.conflicts.length > 0) activeGroups.push("conflicts");
    if (repo.staged.length > 0) activeGroups.push("staged");
    if (resolvedChanges.length > 0) activeGroups.push("changes");
    if (activeGroups.length === 0) return;
    const anyExpanded = activeGroups.some((g) => !collapsedGroups.has(g));
    onHasExpandedGroupChange(anyExpanded);
  }, [
    collapsedGroups,
    isMultiRepo,
    onHasExpandedGroupChange,
    repo.conflicts.length,
    repo.staged.length,
    resolvedChanges.length,
  ]);

  const toggleGroup = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  // 按需展开未跟踪目录
  const handleExpandUntrackedDir = async (dirPath: string) => {
    setBusyAction(`expand:${dirPath}`);
    try {
      const res = await expandUntracked({ workspaceId, repoId: repo.repoId, dirPath });
      setExpandedUntrackedMap((prev) => ({
        ...prev,
        [dirPath]: res,
      }));
      if (res.truncated) {
        toast.show(t("repo.untrackedTruncated", { dir: dirPath, count: res.files.length }), {
          variant: "warning",
        });
      }
    } catch (err) {
      toast.error(t("repo.expandDirFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  // 暂存指定文件或安全暂存全部普通变更
  const handleStage = async (files: FileChange[], all = false) => {
    setBusyAction("stage");
    try {
      await stage({ workspaceId, repoId: repo.repoId, files, all });
      onMutated();
    } catch (err) {
      toast.error(t("repo.stageFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  // 取消暂存
  const handleUnstage = async (files: FileChange[]) => {
    setBusyAction("unstage");
    try {
      await unstage({ workspaceId, repoId: repo.repoId, files });
      onMutated();
    } catch (err) {
      toast.error(t("repo.unstageFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  // 丢弃更改（带确认前实时签名捕获与废纸篓失败后的永久删除确认）
  const executeDiscard = async (items: DiscardPreviewItem[], mode: "trash" | "permanent") => {
    setBusyAction("discard");
    try {
      const res = await discard({ workspaceId, repoId: repo.repoId, items, mode });
      onMutated();
      if (res.skipped.length > 0) {
        toast.show(t("repo.discardSkipped", { count: res.skipped.length }), {
          variant: "warning",
        });
      }
      if (res.trashFailed && mode === "trash") {
        // 优先仅针对服务端报告仍留在磁盘的未跟踪文件发起永久删除确认，避免把已成功移入回收站的文件重复计入
        const failedSet = res.trashFailedPaths ? new Set(res.trashFailedPaths) : null;
        const untrackedOnly = items.filter((f) => {
          if (f.status !== "?" || res.skipped.includes(f.path)) return false;
          return failedSet ? failedSet.has(f.path) : true;
        });
        if (untrackedOnly.length > 0) {
          onRequestConfirm({
            title: t("repo.trashFailedTitle"),
            message: t("repo.trashFailedMessage", { count: untrackedOnly.length }),
            confirmLabel: t("repo.permanentDelete"),
            danger: true,
            onConfirm: () => void executeDiscard(untrackedOnly, "permanent"),
          });
        }
      }
    } catch (err) {
      toast.error(t("repo.discardFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  const confirmDiscard = async (files: FileChange[], titleLabel: string) => {
    setBusyAction("discard-preview");
    try {
      const preview = await discardPreview({ workspaceId, repoId: repo.repoId, files });
      if (preview.items.length === 0) {
        toast.show(t("repo.discardNothing"), { variant: "info" });
        return;
      }
      const untrackedCount = preview.items.filter((f) => f.status === "?").length;
      const trackedCount = preview.items.length - untrackedCount;
      const descParts: string[] = [];
      if (trackedCount > 0) {
        descParts.push(t("repo.discardTrackedPart", { count: trackedCount }));
      }
      if (untrackedCount > 0) {
        descParts.push(t("repo.discardUntrackedPart", { count: untrackedCount }));
      }
      if (preview.skipped.length > 0) {
        descParts.push(t("repo.discardSkippedPart", { count: preview.skipped.length }));
      }
      if (preview.truncated) {
        descParts.push(t("repo.discardTruncatedPart"));
      }
      onRequestConfirm({
        title: t("repo.discardConfirmTitle", { label: titleLabel }),
        message: descParts.join(t("repo.discardJoiner")) + t("repo.discardPeriod"),
        confirmLabel: t("repo.discardConfirmBtn"),
        danger: true,
        onConfirm: () => void executeDiscard(preview.items, "trash"),
      });
    } catch (err) {
      toast.error(t("repo.discardPreviewFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyAction(null);
    }
  };

  /**
   * 提交成功后紧接着执行的推送或发布计划（在提交前解析完毕，避免依赖提交前旧快照闭包）
   */
  type PostCommitPushPlan =
    | {
        /** 已有有效上游，直接 push */
        action: "push";
        /** 期望分支名 */
        expectedBranch?: string;
      }
    | {
        /** 无上游或上游引用缺失，执行 publish（push -u） */
        action: "publish";
        /** 目标远程仓库名 */
        remote?: string;
        /** 期望分支名 */
        expectedBranch?: string;
        /** 目标远程分支名 */
        targetBranch?: string;
      };

  /**
   * 提交变更（支持普通提交、Amend、Commit All、Commit & Push 与继续 Rebase；校验分支与暂存态一致防弹窗期间并发变动）
   */
  const handleCommit = async (options: {
    /** 是否自动暂存全部普通变更 */
    stageAll: boolean;
    /** 仅在暂存区为空时才执行自动暂存（用于 Smart Commit 路径，防止确认期间并发手动暂存导致误暂存） */
    stageAllIfEmptyOnly?: boolean;
    /** 是否修补上一次提交 */
    amend?: boolean;
    /** 期望提交的本地分支（默认取当前快照分支，弹窗期间被切分支时中止提交并保留消息） */
    expectedBranch?: string | null;
    /** 提交成功后紧接着执行的推送/发布计划 */
    pushPlan?: PostCommitPushPlan;
  }) => {
    setCommitMenuOpen(false);
    setBusyAction("commit");
    try {
      const res = await commit({
        workspaceId,
        repoId: repo.repoId,
        message: commitMessage,
        amend: options.amend === true,
        stageAll: options.stageAll,
        ...(options.stageAllIfEmptyOnly ? { stageAllIfEmptyOnly: true } : {}),
        expectedBranch: options.expectedBranch !== undefined ? options.expectedBranch : repo.branch,
      });
      if (res.ok) {
        setCommitMessage("");
        setInputContentHeight(30);
        toast.show(
          repo.operation === "rebase"
            ? t("repo.rebaseContinued")
            : options.amend
              ? t("repo.commitAmended")
              : t("repo.commitSuccess"),
          { variant: "success" },
        );
        // 在触发列表刷新前登记临时保留态，防止多仓模式下新建分支或清空改动后仓库瞬间被隐藏/折叠
        onCommitted(repo);
        onMutated();
        if (options.pushPlan) {
          void handleSyncAction(options.pushPlan.action, {
            remote: options.pushPlan.action === "publish" ? options.pushPlan.remote : undefined,
            expectedBranch: options.pushPlan.expectedBranch,
            targetBranch: options.pushPlan.action === "publish" ? options.pushPlan.targetBranch : undefined,
          });
        }
      } else {
        let localizedErr = res.error;
        let shouldRefresh = res.stagedApplied;
        if (res.errorCode === "conflicts") {
          localizedErr = t("repo.commitErrConflicts", { count: res.errorCount ?? 1 });
        } else if (res.errorCode === "no_commits_amend") {
          localizedErr = t("repo.commitErrNoCommitsAmend");
        } else if (res.errorCode === "empty_message") {
          localizedErr = t("repo.commitErrEmptyMessage");
        } else if (res.errorCode === "no_staged") {
          localizedErr = t("repo.commitErrNoStaged");
        } else if (res.errorCode === "missing_identity") {
          localizedErr = t("repo.commitErrMissingIdentity");
        } else if (res.errorCode === "branch_changed") {
          localizedErr = t("repo.commitErrBranchChanged");
          shouldRefresh = true;
        } else if (res.errorCode === "staged_changed") {
          localizedErr = t("repo.commitErrStagedChanged");
          shouldRefresh = true;
        }
        if (shouldRefresh) {
          onMutated();
        }
        if (res.stagedApplied) {
          toast.error(t("repo.commitStagedThenFailed", { error: localizedErr ?? t("common.unknownError") }));
        } else {
          toast.error(localizedErr ?? t("repo.commitFailed"));
        }
      }
    } catch (err) {
      toast.error(t("repo.commitException", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      // 若已启动提交后推送，handleSyncAction 已同步写入 syncState，释放 busyAction 时 isBusy 仍持续为 true
      setBusyAction(null);
    }
  };

  // 将服务端结构化同步状态按当前界面语言实时渲染（同步期间切换语言也能立即生效）
  const syncPhaseText = useMemo(() => {
    if (!syncState) return null;
    if (syncState.starting) {
      return t("repo.syncStarting", { action: syncState.action });
    }
    const detail = syncState.detail;
    if (detail) {
      const remote = detail.remote ?? "";
      const branch = detail.branch ?? "";
      switch (detail.code) {
        case "queued":
          return t("repo.syncPhaseQueued");
        case "fetching":
          return t("repo.syncPhaseFetching");
        case "pulling":
          return t("repo.syncPhasePulling", { remote, branch });
        case "pushing":
          return t("repo.syncPhasePushing", { remote, branch });
        case "publishing":
          return t("repo.syncPhasePublishing", { remote, branch });
        case "sync_pulling":
          return t("repo.syncPhaseSyncPulling", { remote, branch });
        case "sync_pushing":
          return t("repo.syncPhaseSyncPushing", { count: detail.count ?? 0, remote, branch });
        case "completed":
          return t("repo.syncPhaseCompleted");
        case "failed":
          return t("repo.syncPhaseFailed");
        case "resolve_failed":
          return t("repo.syncPhaseResolveFailed");
      }
    }
    return syncState.fallbackText ?? t("repo.syncRunning", { action: syncState.action });
  }, [syncState, t]);

  /**
   * 发起异步远程同步（Fetch / Pull / Push / Sync / Publish）并轮询任务结果，期间向面板层登记活跃态防筛选卸载
   */
  const handleSyncAction = async (
    action: "fetch" | "pull" | "push" | "sync" | "publish",
    extra: {
      /** 发布分支时指定的目标远程仓库名 */
      remote?: string;
      /** 期望操作的本地分支名 */
      expectedBranch?: string;
      /** 期望推送的目标远程分支名 */
      targetBranch?: string;
    } = {},
  ) => {
    const requestId = `${repo.repoId}:${action}:${extra.remote ?? ""}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    onSyncActiveChange(repo.repoId, true);
    setSyncState({ action, detail: null, fallbackText: null, starting: true });
    const shouldNotifyRemoteSynced = action === "push" || action === "sync" || action === "publish";
    try {
      const started = await syncStart({
        workspaceId,
        repoId: repo.repoId,
        action,
        ...(extra.remote ? { remote: extra.remote } : {}),
        ...(extra.expectedBranch ? { expectedBranch: extra.expectedBranch } : {}),
        ...(extra.targetBranch ? { targetBranch: extra.targetBranch } : {}),
        requestId,
      });
      if (started.status === "failed") {
        onSyncActiveChange(repo.repoId, false);
        setSyncState(null);
        toast.error(started.error ?? tRef.current("repo.syncActionFailed", { action }));
        return;
      }
      if (started.status === "succeeded") {
        onSyncActiveChange(repo.repoId, false);
        setSyncState(null);
        toast.show(tRef.current("repo.syncDone", { repo: repo.name, action }), { variant: "success" });
        if (shouldNotifyRemoteSynced) {
          onRemoteSynced(repo.repoId);
        }
        onMutated();
        return;
      }

      setSyncState({ action, detail: started.phaseDetail ?? null, fallbackText: started.phase });
      /**
       * 轮询服务端远程同步任务进度直至终态
       */
      const pollJob = async (jobId: string) => {
        if (unmountedRef.current) return;
        try {
          const st = await syncStatus({ jobId });
          if (unmountedRef.current) return;
          if (st.status === "queued" || st.status === "running") {
            setSyncState({ action, detail: st.phaseDetail ?? null, fallbackText: st.phase });
            syncTimerRef.current = setTimeout(() => void pollJob(jobId), 800);
          } else if (st.status === "succeeded") {
            onSyncActiveChange(repo.repoId, false);
            setSyncState(null);
            toast.show(tRef.current("repo.syncDone", { repo: repo.name, action }), { variant: "success" });
            if (shouldNotifyRemoteSynced) {
              onRemoteSynced(repo.repoId);
            }
            onMutated();
          } else {
            onSyncActiveChange(repo.repoId, false);
            setSyncState(null);
            toast.error(
              tRef.current("repo.syncFailed", {
                repo: repo.name,
                action,
                error: st.error ?? tRef.current("common.unknownError"),
              }),
            );
            onMutated();
          }
        } catch (pollErr) {
          if (unmountedRef.current) return;
          onSyncActiveChange(repo.repoId, false);
          setSyncState(null);
          toast.error(
            tRef.current("repo.syncPollFailed", {
              error: pollErr instanceof Error ? pollErr.message : String(pollErr),
            }),
          );
        }
      };

      syncTimerRef.current = setTimeout(() => void pollJob(started.jobId), 600);
    } catch (err) {
      onSyncActiveChange(repo.repoId, false);
      setSyncState(null);
      toast.error(
        tRef.current("repo.syncStartFailed", {
          action,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  // 按配置打开源文件（Paseo 内置文件面板 或 本机 VS Code）
  const handleOpenSourceFile = (file: FileChange) => {
    if (file.status === "D") {
      toast.show(t("repo.deletedFileWarning"), { variant: "warning" });
      return;
    }
    if (openFileTarget === "paseo") {
      onOpenInPaseo(repo, file);
      return;
    }
    void openVscode({
      workspaceId,
      repoId: repo.repoId,
      repoRelativePath: file.path,
    })
      .then((res) => {
        const warningText =
          res.warningCode === "colon_in_path" ? t("common.vscodeGotoFallbackWarning") : res.warning;
        if (warningText) toast.show(warningText, { variant: "warning" });
      })
      .catch((err) => {
        toast.error(
          t("common.openVscodeFailed", { error: err instanceof Error ? err.message : String(err) }),
        );
      });
  };

  const c = theme.colors;
  const tooltipColors = useMemo<WebTooltipColors>(
    () => ({ bg: c.surface2, border: c.border, fg: c.foreground }),
    [c.border, c.foreground, c.surface2],
  );
  // 桌面非紧凑模式下对齐 VS Code：操作按钮仅在悬停时显示；移动端/触屏保持常显
  const hoverOnlyActions = supportsWebHover(compact);
  const showRepoActions = !hoverOnlyActions || repoHeaderHovered;
  const branchDisplay = repo.branch ?? (repo.head ? repo.head.slice(0, 7) : t("repo.noCommits"));
  const isBusy = busyAction !== null || syncState !== null;
  /** 是否存在有效上游跟踪分支 */
  const trackingUpstream = hasTrackingUpstream(repo);
  /** 当前分支是否可立即发布 */
  const publishable = canPublishBranch(repo);
  /** 当前分支是否存在待同步提交差额 */
  const pendingSync = hasPendingSync(repo);
  /** 解析后的发布分支目标 */
  const publishTarget = useMemo(() => resolvePublishTarget(repo), [repo]);
  /** 推导后的主按钮动作状态 */
  const primaryAction = useMemo(
    () => resolvePrimaryRepoAction(repo, resolvedChanges.length, enableSmartCommit),
    [enableSmartCommit, repo, resolvedChanges.length],
  );
  /** 「提交并推送」菜单项是否可用 */
  const commitAndPushEnabled = canCommitAndPush(repo, resolvedChanges.length);
  /** 当前仓库是否至少配置了一个远程仓库 */
  const hasAnyRemote = repo.remotes.length > 0;

  /** 主按钮图标名称 */
  let primaryButtonIcon = "Check";
  if (primaryAction.kind === "continue-rebase") {
    primaryButtonIcon = "Play";
  } else if (primaryAction.kind === "publish") {
    primaryButtonIcon = "CloudUpload";
  } else if (primaryAction.kind === "sync") {
    primaryButtonIcon = "RefreshCw";
  }

  /** 主按钮展示文案 */
  let primaryButtonLabel = t("repo.commit");
  if (primaryAction.kind === "continue-rebase") {
    primaryButtonLabel = t("repo.continueRebase");
  } else if (primaryAction.kind === "publish") {
    if (primaryAction.publishTarget?.isRenamedUpstream && primaryAction.publishTarget.remote) {
      primaryButtonLabel = t("repo.publishBranchTo", {
        target: `${primaryAction.publishTarget.remote}/${primaryAction.publishTarget.targetBranch}`,
      });
    } else {
      primaryButtonLabel = t("repo.publishBranch");
    }
  } else if (primaryAction.kind === "sync") {
    primaryButtonLabel = primaryAction.syncCountHint
      ? t("repo.syncChangesWithHint", { hint: primaryAction.syncCountHint })
      : t("repo.syncChanges");
  }

  /** 发布分支悬浮提示文案 */
  const publishTooltip =
    publishTarget?.remote && repo.branch
      ? t("repo.publishBranchToTip", {
          branch: repo.branch,
          target: `${publishTarget.remote}/${publishTarget.targetBranch}`,
        })
      : t("repo.publishBranchChooseTip", { branch: repo.branch ?? "" });

  /** 仓库头部 Pull 按钮悬浮提示 */
  let pullButtonTitle = t("repo.noUpstreamPullTip");
  if (trackingUpstream) {
    pullButtonTitle = t("repo.pullTip");
  } else if (repo.upstreamGone) {
    pullButtonTitle = t("repo.upstreamGonePullTip");
  }

  /** 仓库头部 Push/发布按钮悬浮提示 */
  let pushButtonTitle = t("repo.noRemoteTip");
  if (trackingUpstream) {
    pushButtonTitle = t("repo.pushTip");
  } else if (publishable) {
    pushButtonTitle = publishTooltip;
  } else if (hasAnyRemote) {
    pushButtonTitle = t("repo.noUpstreamPushTip");
  }

  /** 仓库头部 Sync 按钮悬浮提示 */
  let syncButtonTitle = t("repo.noUpstreamSyncTip");
  if (trackingUpstream) {
    syncButtonTitle = t("repo.syncTip");
  } else if (repo.upstreamGone) {
    syncButtonTitle = t("repo.upstreamGoneSyncTip");
  }

  /** 主按钮悬浮提示文案 */
  let primaryButtonTitle: string;
  if (primaryAction.kind === "continue-rebase") {
    primaryButtonTitle = t("repo.continueRebaseTip");
  } else if (primaryAction.kind === "publish") {
    primaryButtonTitle = publishTooltip;
  } else if (primaryAction.kind === "sync") {
    primaryButtonTitle = t("repo.syncTip");
  } else if (primaryAction.stageAll) {
    primaryButtonTitle = submitShortcut
      ? t("repo.stageAllAndCommitTip", { shortcut: submitShortcut })
      : t("repo.stageAllAndCommitTipPlain");
  } else {
    primaryButtonTitle = submitShortcut
      ? t("repo.commitStagedTip", { shortcut: submitShortcut })
      : t("repo.commitStagedTipPlain");
  }

  /**
   * 触发 Smart Commit 确认框（关闭智能提交且仅存在未暂存更改时，先校验非空提交信息，确认后按原分支与空暂存区核验提交）
   */
  const openSmartCommitFlow = (pushPlan?: PostCommitPushPlan, expectedBranch: string | null = repo.branch) => {
    if (!commitMessage.trim()) {
      setBusyAction(null);
      toast.error(t("repo.commitErrEmptyMessage"));
      return;
    }
    setBusyAction("confirm-smart-commit");
    onRequestSmartCommit({
      repoName: repo.name,
      pushAfter: Boolean(pushPlan),
      onCancel: () => setBusyAction(null),
      onCommitOnce: () => {
        void handleCommit({
          stageAll: true,
          stageAllIfEmptyOnly: true,
          expectedBranch,
          pushPlan,
        });
      },
      onAlwaysCommit: () => {
        void (async () => {
          const saved = await onEnableSmartCommit();
          if (saved.ok) {
            toast.show(t("repo.smartCommitEnabledToast"), { variant: "success" });
          } else {
            toast.show(
              t("repo.smartCommitSaveFailedToast", {
                error: saved.error ?? t("common.unknownError"),
              }),
              { variant: "warning" },
            );
          }
          await handleCommit({
            stageAll: true,
            stageAllIfEmptyOnly: true,
            expectedBranch,
            pushPlan,
          });
        })();
      },
    });
  };

  /**
   * 触发发布分支流程（单 remote 或已绑定上游引用缺失直接推，多 remote 弹窗选择后推送）
   */
  const triggerPublishAction = () => {
    if (isBusy || !publishable || !publishTarget || !repo.branch) return;
    setCommitMenuOpen(false);
    /** 弹窗打开瞬间锁定的本地分支名（供服务端写锁内二次核验防切分支误推） */
    const snapshotBranch = repo.branch;
    if (publishTarget.needsRemotePicker) {
      setBusyAction("pick-remote");
      onRequestRemotePicker({
        repoName: repo.name,
        branch: snapshotBranch,
        remotes: repo.remotes,
        forCommitAndPush: false,
        onCancel: () => setBusyAction(null),
        onSelect: (selectedRemote) => {
          void handleSyncAction("publish", {
            remote: selectedRemote,
            expectedBranch: snapshotBranch,
            targetBranch: publishTarget.targetBranch,
          });
          setBusyAction(null);
        },
      });
      return;
    }
    void handleSyncAction("publish", {
      remote: publishTarget.remote ?? undefined,
      expectedBranch: snapshotBranch,
      targetBranch: publishTarget.targetBranch,
    });
  };

  /**
   * 输入框快捷键（Cmd/Ctrl+Enter）固定走提交流程，绝不误触发远程同步或发布分支
   */
  const triggerCommitShortcut = () => {
    if (isBusy) return;
    setCommitMenuOpen(false);
    /** 当前仓库快照下推导出的快捷提交策略 */
    const strategy = resolveCommitTriggerStrategy(repo, resolvedChanges.length, enableSmartCommit);
    if (strategy.mode === "continue-rebase") {
      void handleCommit({ stageAll: false, expectedBranch: repo.branch });
      return;
    }
    if (strategy.mode === "confirm-smart-commit") {
      openSmartCommitFlow(undefined, repo.branch);
      return;
    }
    void handleCommit({
      stageAll: strategy.stageAll,
      stageAllIfEmptyOnly: strategy.stageAll,
      expectedBranch: repo.branch,
    });
  };

  /**
   * 触发「提交并推送」（支持尚无 HEAD 的初始提交；多 remote 在提交前先选定远端并锁定分支核验，取消即不提交）
   */
  const triggerCommitAndPush = () => {
    if (isBusy || !commitAndPushEnabled || !repo.branch) return;
    setCommitMenuOpen(false);
    if (repo.conflicts.length > 0) {
      toast.error(t("repo.commitErrConflicts", { count: repo.conflicts.length }));
      return;
    }
    if (!commitMessage.trim()) {
      toast.error(t("repo.commitErrEmptyMessage"));
      return;
    }

    /** 操作发起瞬间锁定的本地分支名（提交与推送双阶段写锁内核验） */
    const snapshotBranch = repo.branch;
    /** 按确定好的远程推送计划执行提交或弹出 Smart Commit 确认框 */
    const runWithPlan = (pushPlan: PostCommitPushPlan) => {
      /** 依据当前暂存态与智能提交开关推导出的提交策略 */
      const strategy = resolveCommitTriggerStrategy(repo, resolvedChanges.length, enableSmartCommit);
      if (strategy.mode === "confirm-smart-commit") {
        openSmartCommitFlow(pushPlan, snapshotBranch);
        return;
      }
      if (strategy.mode === "commit") {
        void handleCommit({
          stageAll: strategy.stageAll,
          stageAllIfEmptyOnly: strategy.stageAll,
          expectedBranch: snapshotBranch,
          pushPlan,
        });
      }
    };

    if (trackingUpstream) {
      runWithPlan({ action: "push", expectedBranch: snapshotBranch });
      return;
    }

    const target = resolvePublishTarget(repo);
    if (!target) return;

    if (target.needsRemotePicker) {
      setBusyAction("pick-remote");
      onRequestRemotePicker({
        repoName: repo.name,
        branch: snapshotBranch,
        remotes: repo.remotes,
        forCommitAndPush: true,
        onCancel: () => setBusyAction(null),
        onSelect: (selectedRemote) => {
          runWithPlan({
            action: "publish",
            remote: selectedRemote,
            expectedBranch: snapshotBranch,
            targetBranch: target.targetBranch,
          });
        },
      });
      return;
    }

    runWithPlan({
      action: "publish",
      remote: target.remote ?? undefined,
      expectedBranch: snapshotBranch,
      targetBranch: target.targetBranch,
    });
  };

  /**
   * 主操作按钮点击处理（严格执行推导出的主按钮动作）
   */
  const triggerPrimaryAction = () => {
    if (isBusy) return;
    setCommitMenuOpen(false);
    if (primaryAction.kind === "continue-rebase") {
      void handleCommit({ stageAll: false, expectedBranch: repo.branch });
      return;
    }
    if (primaryAction.kind === "publish") {
      triggerPublishAction();
      return;
    }
    if (primaryAction.kind === "sync") {
      void handleSyncAction("sync", { expectedBranch: repo.branch ?? undefined });
      return;
    }
    if (primaryAction.needsSmartCommitConfirm) {
      openSmartCommitFlow(undefined, repo.branch);
      return;
    }
    void handleCommit({
      stageAll: primaryAction.stageAll,
      stageAllIfEmptyOnly: primaryAction.stageAll,
      expectedBranch: repo.branch,
    });
  };

  // 计算自适应单行起跳的输入框高度（空文本时严格保持 30px 单行高度，多行时自动伸展至最高 116px）
  const lineCount = Math.max(1, commitMessage.split("\n").length);
  const computedInputHeight = Math.min(
    116,
    Math.max(30, Math.max(inputContentHeight, lineCount * (ui.body + 6) + 10)),
  );

  // 渲染单个分组（Merge Changes / Staged Changes / Changes）的 VS Code 平铺列表
  const renderChangeGroup = (
    groupKey: string,
    title: string,
    files: FileChange[],
    diffGroup: DiffGroup,
  ) => {
    if (files.length === 0) return null;
    const isCollapsed = collapsedGroups.has(groupKey);
    const sortedFiles = isCollapsed ? [] : sortFileChangesForList(files);

    return (
      <View style={{ marginBottom: 4 }}>
        <ChangeGroupHeader
          title={title}
          count={files.length}
          diffGroup={diffGroup}
          isCollapsed={isCollapsed}
          isBusy={isBusy}
          hoverOnlyActions={hoverOnlyActions}
          theme={theme}
          diffPalette={diffPalette}
          ui={ui}
          tooltipColors={tooltipColors}
          onToggle={() => toggleGroup(groupKey)}
          onDiscardAll={() =>
            void confirmDiscard(
              files,
              t("repo.discardAllLabel", { repo: repo.name, count: files.length }),
            )
          }
          onStageAll={() => void (diffGroup === "changes" ? handleStage([], true) : handleStage(files))}
          onUnstageAll={() => void handleUnstage(files)}
        />

        {!isCollapsed
          ? sortedFiles.map((file) => (
              <ChangeFileRow
                key={`${repo.repoId}:${groupKey}:${file.path}:${file.status}`}
                file={file}
                diffGroup={diffGroup}
                isBusy={isBusy}
                hoverOnlyActions={hoverOnlyActions}
                theme={theme}
                diffPalette={diffPalette}
                ui={ui}
                tooltipColors={tooltipColors}
                openFileTarget={openFileTarget}
                onPressMain={(target) => {
                  if (target.isDir) {
                    void handleExpandUntrackedDir(target.path);
                    return;
                  }
                  handlePressWithDoubleClick(`diff:${diffGroup}:${target.path}`, (pinned) => {
                    onOpenDiff(repo, target, diffGroup, pinned);
                  });
                }}
                onPressPreview={(target) => {
                  handlePressWithDoubleClick(`preview:${target.path}`, (pinned) => {
                    onOpenPreview(repo, target, pinned);
                  });
                }}
                onPressOpenSource={handleOpenSourceFile}
                onPressStage={(target) => void handleStage([target])}
                onPressUnstage={(target) => void handleUnstage([target])}
                onPressDiscard={(target) => void confirmDiscard([target], target.path)}
              />
            ))
          : null}
      </View>
    );
  };

  return (
    <View
      style={{
        borderBottomWidth: isMultiRepo ? 1 : 0,
        borderBottomColor: c.border,
        paddingBottom: isMultiRepo ? 10 : 4,
        marginBottom: isMultiRepo ? 8 : 0,
      }}
    >
      {/* 仓库头（分支、同步计数、悬停显示 Fetch/Pull/Push/Sync、右侧固定变更数） */}
      <View
        {...webHoverProps(setRepoHeaderHovered)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          height: Math.max(30, ui.iconMd + 14),
          paddingHorizontal: 8,
          backgroundColor: repoHeaderHovered
            ? diffPalette.hoverRowBg
            : isMultiRepo
              ? c.surface1
              : "transparent",
          borderRadius: 6,
          marginBottom: expanded ? 8 : 0,
        }}
      >
        {/* 左侧：折叠切换与同步/发布徽章拆为同级点击区，避免点击同步徽章误折叠仓库 */}
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", marginRight: 6 }}>
          <View
            {...webTooltipProps(
              isMultiRepo
                ? expanded
                  ? t("repo.collapseRepoTip")
                  : t("repo.expandRepoTip")
                : `${repo.name} (${branchDisplay})`,
              tooltipColors,
            )}
            style={{ flexShrink: 1, minWidth: 0 }}
          >
            <Pressable
              onPress={isMultiRepo ? onToggleExpand : undefined}
              style={[
                { flexDirection: "row", alignItems: "center", minWidth: 0 },
                webCursor(isMultiRepo ? "pointer" : "default"),
              ]}
            >
              {isMultiRepo ? (
                <View style={{ marginRight: 4, flexShrink: 0 }}>
                  <Icon
                    name={expanded ? "ChevronDown" : "ChevronRight"}
                    size={ui.iconMd}
                    color={c.foregroundMuted}
                  />
                </View>
              ) : null}
              <View style={{ marginRight: 5, flexShrink: 0 }}>
                <Icon name="GitBranch" size={ui.iconMd} color={diffPalette.branchIconColor} />
              </View>
              <Text
                selectable={false}
                numberOfLines={1}
                style={[
                  ui.fontStyle,
                  { color: c.foreground, fontSize: ui.body, fontWeight: "700", marginRight: 6, flexShrink: 1, minWidth: 0 },
                  webNoSelect(),
                ]}
              >
                {repo.name}
              </Text>
              <Text
                selectable={false}
                numberOfLines={1}
                style={[
                  ui.fontStyle,
                  { color: c.foregroundMuted, fontSize: ui.meta, flexShrink: 100, minWidth: 0 },
                  webNoSelect(),
                ]}
              >
                {branchDisplay}
              </Text>
            </Pressable>
          </View>

          {pendingSync ? (
            <View {...webTooltipProps(t("repo.syncTip"), tooltipColors)} style={{ marginLeft: 6, flexShrink: 0 }}>
              <Pressable
                disabled={isBusy}
                onPress={() => void handleSyncAction("sync", { expectedBranch: repo.branch ?? undefined })}
                style={({ pressed }) => [
                  {
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 4,
                    backgroundColor: pressed ? c.surface2 : "transparent",
                    opacity: isBusy ? 0.45 : 1,
                  },
                  webCursor(isBusy ? "default" : "pointer"),
                ]}
              >
                <Text
                  selectable={false}
                  style={[
                    ui.fontStyle,
                    { color: diffPalette.syncBadgeColor, fontSize: ui.badge, fontWeight: "600" },
                    webNoSelect(),
                  ]}
                >
                  {repo.ahead > 0 ? `↑${repo.ahead}` : ""}
                  {repo.behind > 0 ? `↓${repo.behind}` : ""}
                </Text>
              </Pressable>
            </View>
          ) : publishable ? (
            <View {...webTooltipProps(publishTooltip, tooltipColors)} style={{ marginLeft: 4, flexShrink: 0 }}>
              <Pressable
                disabled={isBusy}
                onPress={triggerPublishAction}
                style={({ pressed }) => [
                  {
                    paddingHorizontal: 4,
                    paddingVertical: 2,
                    borderRadius: 4,
                    backgroundColor: pressed ? c.surface2 : "transparent",
                    opacity: isBusy ? 0.45 : 1,
                  },
                  webCursor(isBusy ? "default" : "pointer"),
                ]}
              >
                <Icon name="CloudUpload" size={ui.iconSm} color={diffPalette.syncBadgeColor} />
              </Pressable>
            </View>
          ) : null}
        </View>

        {/* 右侧：悬停时显示远程同步按钮组，最右侧固定展示仓库变更总数 */}
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
          {showRepoActions ? (
            <View style={{ flexDirection: "row", alignItems: "center", marginRight: totalDirtyCount > 0 ? 4 : 0 }}>
              <CompactIconButton
                icon="Download"
                size={ui.iconMd}
                theme={theme}
                disabled={isBusy || !hasAnyRemote}
                title={hasAnyRemote ? t("repo.fetchTip") : t("repo.noRemoteTip")}
                onPress={() => void handleSyncAction("fetch")}
              />
              <CompactIconButton
                icon="ArrowDown"
                size={ui.iconMd}
                theme={theme}
                disabled={isBusy || !trackingUpstream}
                title={pullButtonTitle}
                onPress={() => void handleSyncAction("pull", { expectedBranch: repo.branch ?? undefined })}
              />
              <CompactIconButton
                icon={publishable ? "CloudUpload" : "ArrowUp"}
                size={ui.iconMd}
                theme={theme}
                disabled={isBusy || (!trackingUpstream && !publishable)}
                title={pushButtonTitle}
                onPress={() => {
                  if (trackingUpstream) {
                    void handleSyncAction("push", { expectedBranch: repo.branch ?? undefined });
                  } else if (publishable) {
                    triggerPublishAction();
                  }
                }}
              />
              <CompactIconButton
                icon="RefreshCw"
                size={ui.iconMd}
                theme={theme}
                disabled={isBusy || !trackingUpstream}
                title={syncButtonTitle}
                onPress={() => void handleSyncAction("sync", { expectedBranch: repo.branch ?? undefined })}
              />
            </View>
          ) : null}
          {totalDirtyCount > 0 ? (
            <View
              style={{
                minWidth: 18,
                alignItems: "center",
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 9,
                backgroundColor: c.surface2,
              }}
            >
              <Text
                selectable={false}
                style={[ui.fontStyle, { color: c.foreground, fontSize: ui.badge, fontWeight: "600" }, webNoSelect()]}
              >
                {totalDirtyCount}
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      {/* 远程同步进度条 */}
      {syncPhaseText ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 4,
            marginBottom: 6,
            borderRadius: 4,
            backgroundColor: c.surface2,
          }}
        >
          <Text style={[ui.fontStyle, { color: diffPalette.syncBadgeColor, fontSize: ui.badge }]}>
            {syncPhaseText}
          </Text>
        </View>
      ) : null}

      {expanded ? (
        <View style={{ paddingHorizontal: isMultiRepo ? 4 : 0 }}>
          {/* 异常与截断提示 */}
          {repo.failed ? (
            <Text style={{ color: c.statusDanger, fontSize: 12, paddingHorizontal: 6, marginBottom: 6 }}>
              {t("repo.loadRepoFailed", { error: repo.failed })}
            </Text>
          ) : null}

          {repo.incomplete ? (
            <Text style={{ color: c.statusWarning, fontSize: 11, paddingHorizontal: 6, marginBottom: 6 }}>
              {t("repo.incompleteWarning")}
            </Text>
          ) : null}

          {repo.operation ? (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 4,
                backgroundColor: c.surface2,
                marginBottom: 6,
              }}
            >
              <Text style={{ color: c.statusWarning, fontSize: 11, fontWeight: "600" }}>
                {t("repo.operationInProgress", {
                  operation: repo.operation === "rebase" ? "Rebase" : "Merge",
                })}
              </Text>
            </View>
          ) : null}

          {/* VS Code 风格提交区：自适应单行起跳输入框 + 100% 宽度分体提交主按钮（含右侧下拉菜单） */}
          <View style={{ paddingHorizontal: 4, marginBottom: 10 }}>
            <TextInput
              value={commitMessage}
              onChangeText={setCommitMessage}
              onFocus={() => setCommitFocused(true)}
              onBlur={() => setCommitFocused(false)}
              onContentSizeChange={(ev) => {
                const h = ev.nativeEvent.contentSize?.height;
                if (typeof h === "number" && Number.isFinite(h)) {
                  setInputContentHeight(h);
                }
              }}
              onKeyPress={(ev) => {
                if (isSubmitShortcutEvent(ev)) {
                  triggerCommitShortcut();
                }
              }}
              multiline
              placeholder={
                repo.operation === "rebase"
                  ? t("repo.rebasePlaceholder")
                  : submitShortcut
                    ? t("repo.commitPlaceholder", { shortcut: submitShortcut, branch: branchDisplay })
                    : t("repo.commitPlaceholderPlain", { branch: branchDisplay })
              }
              placeholderTextColor={c.foregroundMuted}
              style={[
                ui.fontStyle,
                {
                  height: computedInputHeight,
                  borderWidth: 1,
                  borderColor: commitFocused ? diffPalette.focusBorder : c.border,
                  borderRadius: 4,
                  backgroundColor: c.surface0,
                  color: c.foreground,
                  fontSize: ui.body,
                  lineHeight: ui.body + 6,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  textAlignVertical: "top",
                  marginBottom: 6,
                },
              ]}
            />

            {/* 100% 宽度 VS Code 分体主按钮：[ 主操作 | ▾ ] */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "stretch",
                height: Math.max(28, ui.body * 2 + 2),
                borderRadius: 4,
                borderWidth: 1,
                borderColor: diffPalette.primaryButtonBorder,
                overflow: "hidden",
                backgroundColor: diffPalette.primaryButtonBg,
                opacity: isBusy ? 0.55 : 1,
              }}
            >
              <View
                {...webTooltipProps(primaryButtonTitle, tooltipColors)}
                style={{ flex: 1, flexDirection: "row", alignItems: "stretch" }}
              >
                <Pressable
                  disabled={isBusy}
                  onPress={triggerPrimaryAction}
                  style={({ pressed }) => [
                    {
                      flex: 1,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      paddingHorizontal: 10,
                      backgroundColor: pressed ? diffPalette.primaryButtonPressedBg : "transparent",
                    },
                    webCursor(isBusy ? "default" : "pointer"),
                  ]}
                >
                  <View style={{ marginRight: 6 }}>
                    <Icon name={primaryButtonIcon} size={ui.iconMd} color={diffPalette.primaryButtonFg} />
                  </View>
                  <Text
                    selectable={false}
                    numberOfLines={1}
                    style={[
                      ui.fontStyle,
                      { color: diffPalette.primaryButtonFg, fontSize: ui.body, fontWeight: "600" },
                      webNoSelect(),
                    ]}
                  >
                    {primaryButtonLabel}
                  </Text>
                </Pressable>
              </View>

              {repo.operation !== "rebase" ? (
                <>
                  <View
                    style={{
                      width: 1,
                      marginVertical: 4,
                      backgroundColor: diffPalette.primaryButtonFg,
                      opacity: 0.28,
                    }}
                  />
                  <View
                    {...webTooltipProps(t("repo.moreCommitActionsTip"), tooltipColors)}
                    style={{ width: 28, alignItems: "stretch", justifyContent: "center" }}
                  >
                    <Pressable
                      disabled={isBusy}
                      onPress={() => setCommitMenuOpen((v) => !v)}
                      style={({ pressed }) => [
                        {
                          flex: 1,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: pressed ? diffPalette.primaryButtonPressedBg : "transparent",
                        },
                        webCursor(isBusy ? "default" : "pointer"),
                      ]}
                    >
                      <Icon
                        name={commitMenuOpen ? "ChevronUp" : "ChevronDown"}
                        size={ui.iconMd}
                        color={diffPalette.primaryButtonFg}
                      />
                    </Pressable>
                  </View>
                </>
              ) : null}
            </View>

            {/* 分体按钮下拉操作菜单（提交 / 全部暂存并提交 / 提交并推送 / Amend） */}
            {commitMenuOpen && repo.operation !== "rebase" ? (
              <View
                style={{
                  marginTop: 4,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface1,
                  paddingVertical: 4,
                }}
              >
                {[
                  {
                    key: "staged",
                    label: t("repo.menuCommitStaged"),
                    disabled: isBusy || (repo.staged.length === 0 && repo.operation !== "merge"),
                    onPress: () => void handleCommit({ stageAll: false }),
                  },
                  {
                    key: "all",
                    label: t("repo.menuCommitAll"),
                    disabled:
                      isBusy ||
                      repo.operation === "merge" ||
                      repo.conflicts.length > 0 ||
                      (repo.staged.length === 0 && resolvedChanges.length === 0),
                    onPress: () => void handleCommit({ stageAll: true }),
                  },
                  {
                    key: "push",
                    label: t("repo.menuCommitPush"),
                    disabled: isBusy || !commitAndPushEnabled,
                    onPress: () => triggerCommitAndPush(),
                  },
                  {
                    key: "amend",
                    label: t("repo.menuCommitAmend"),
                    disabled: isBusy || !repo.head,
                    onPress: () => void handleCommit({ stageAll: false, amend: true }),
                  },
                ].map((actionItem) => (
                  <Pressable
                    key={actionItem.key}
                    disabled={actionItem.disabled}
                    onPress={actionItem.onPress}
                    style={({ pressed }) => [
                      {
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        backgroundColor: pressed ? c.surface2 : "transparent",
                        opacity: actionItem.disabled ? 0.42 : 1,
                      },
                      webCursor(actionItem.disabled ? "default" : "pointer"),
                    ]}
                  >
                    <Text
                      selectable={false}
                      style={[ui.fontStyle, { color: c.foreground, fontSize: ui.meta }, webNoSelect()]}
                    >
                      {actionItem.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>

          {/* 已展开的未跟踪目录独立重扫/收起入口，避免目录文件变动后无入口重新加载 */}
          {expandedUntrackedDirs.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", paddingHorizontal: 6, marginBottom: 6 }}>
              {expandedUntrackedDirs.map((dirPath) => (
                <View
                  key={dirPath}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface1,
                    marginRight: 6,
                    marginBottom: 4,
                  }}
                >
                  <Text style={{ color: c.foregroundMuted, fontSize: 10, marginRight: 4 }}>
                    {t("repo.expandedDirChip", { dir: dirPath })}
                  </Text>
                  <CompactIconButton
                    icon="RefreshCw"
                    size={ui.iconXs}
                    theme={theme}
                    disabled={isBusy}
                    title={t("repo.rescanDirTip", { dir: dirPath })}
                    onPress={() => void handleExpandUntrackedDir(dirPath)}
                  />
                  <CompactIconButton
                    icon="X"
                    size={ui.iconXs}
                    theme={theme}
                    title={t("repo.collapseDirTip", { dir: dirPath })}
                    onPress={() =>
                      setExpandedUntrackedMap((prev) => {
                        const next = { ...prev };
                        delete next[dirPath];
                        return next;
                      })
                    }
                  />
                </View>
              ))}
            </View>
          ) : null}

          {/* 三分组变更文件树 */}
          {renderChangeGroup("conflicts", t("repo.groupConflicts"), repo.conflicts, "conflicts")}
          {renderChangeGroup("staged", t("repo.groupStaged"), repo.staged, "staged")}
          {renderChangeGroup("changes", t("repo.groupChanges"), resolvedChanges, "changes")}

          {totalDirtyCount === 0 && !repo.failed ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 12, paddingHorizontal: 8, paddingVertical: 6 }}>
              {t("repo.cleanTree")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
