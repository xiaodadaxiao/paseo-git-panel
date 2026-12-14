import {
  type PluginWorkspacePanelProps,
  useRpc,
  useTabState,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, Pressable, View } from "react-native";
import { z } from "zod";
import {
  type DiffGroup,
  type FileChange,
  type RepoSnapshot,
  workspaceSnapshotRpc,
} from "../../shared/contracts";
import { CompactIconButton, PillButton } from "../components/CodeText";
import { ConfirmModal, type ConfirmDialogState } from "../components/ConfirmModal";
import {
  RemotePickerModal,
  SmartCommitModal,
  type RemotePickerDialogState,
  type SmartCommitDialogState,
} from "../components/GitActionModal";
import { RepoSection, type TreeExpandCommand } from "../components/RepoSection";
import {
  computeVisibleRepos,
  isRepoActionable,
  isRepoExpandedInList,
  reconcileRetainedCommitsAfterSnapshot,
  type PendingRetainClearMap,
  type RetainedCommitMap,
} from "../git/actionButton";
import { useAppearanceConfig } from "../hooks/useAppearanceConfig";
import { messages } from "../i18n";
import { openCodePreviewTabWithPreview, openDiffTabWithPreview, openFileInPaseo } from "../tabPreview";
import { isPageVisible, subscribePageVisibility, webCursor, webNoSelect, webTooltipProps } from "../web";

/**
 * Source Control 主面板持久化状态结构
 */
const scTabStateSchema = z.object({
  /** 多仓模式下是否仅显示有变更或已手动展开的仓库 */
  onlyDirty: z.boolean().default(true),
  /** 用户手动展开查看的干净仓库 ID 列表 */
  pinnedRepoIds: z.array(z.string()).default([]),
  /** 用户手动折叠的仓库 ID 列表 */
  collapsedRepoIds: z.array(z.string()).default([]),
  /** 是否已同意加载工作区外父仓库 */
  includeParent: z.boolean().default(false),
});

/** 默认持久化状态 */
const DEFAULT_SC_STATE: z.infer<typeof scTabStateSchema> = {
  onlyDirty: true,
  pinnedRepoIds: [],
  collapsedRepoIds: [],
  includeParent: false,
};

/**
 * 计算仓库总变更数
 */
function countRepoChanges(repo: RepoSnapshot): number {
  return repo.conflicts.length + repo.staged.length + repo.changes.length;
}

/**
 * 拼接仓库内相对路径为工作区相对路径
 */
function toWorkspaceRelPath(repo: RepoSnapshot, repoRelPath: string): string {
  const cleanFile = repoRelPath.replace(/^\/+/, "");
  if (!repo.relativeRoot || repo.relativeRoot === ".") {
    return cleanFile;
  }
  return `${repo.relativeRoot.replace(/\/+$/, "")}/${cleanFile}`;
}

/**
 * VS Code 风格多仓库 Source Control 侧栏主面板（方案 A：多脏仓独立展开 + 顶部总览筛选）
 */
export function SourceControlPanel({
  theme,
  layout,
  workspaceId,
  tab,
}: PluginWorkspacePanelProps) {
  const workspaceInfo = useWorkspace(workspaceId, (ws) => ({
    name: ws.name,
    directory: ws.directory,
  }));
  const workspaceName = workspaceInfo?.name;
  const workspaceDirectory = workspaceInfo?.directory;
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const fetchSnapshot = useRpc(workspaceSnapshotRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { t } = useTranslation(messages);
  const { ui, diffPalette, openFileTarget, enableSmartCommit, saveEnableSmartCommit } = useAppearanceConfig(
    theme,
    layout.platform,
    layout.compact,
  );

  const [state, setState] = useTabState(tab, scTabStateSchema, DEFAULT_SC_STATE);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  /** Smart Commit 确认弹窗状态 */
  const [smartCommitDialog, setSmartCommitDialog] = useState<SmartCommitDialogState | null>(null);
  /** 多远程仓库选择弹窗状态 */
  const [remotePickerDialog, setRemotePickerDialog] = useState<RemotePickerDialogState | null>(null);
  /** 会话级临时提交保留态与待核验释放表（原子状态、按工作区隔离，绝不写入持久化的 pinnedRepoIds） */
  const [retentionState, setRetentionState] = useState<{
    /** 当前临时保留的已提交仓库映射 */
    retained: RetainedCommitMap;
    /** 远程同步完成后待新有效快照释放的仓库映射 */
    pendingClear: PendingRetainClearMap;
  }>(() => ({ retained: {}, pendingClear: {} }));
  const retainedCommits = retentionState.retained;
  /** 正在执行远程同步任务的仓库 ID 集合（防止筛选/折叠导致组件卸载丢失轮询） */
  const [activeSyncRepoIds, setActiveSyncRepoIds] = useState<Set<string>>(() => new Set());
  const [pageVisible, setPageVisible] = useState(() => isPageVisible());
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const [expandCommand, setExpandCommand] = useState<TreeExpandCommand | null>(null);
  const [singleRepoAllExpanded, setSingleRepoAllExpanded] = useState(true);
  const forceNextRef = useRef(false);
  /** 客户端收到的快照单调序号（避免依赖跨宿主时钟比对） */
  const snapshotSeqRef = useRef(0);

  useEffect(() => subscribePageVisibility(setPageVisible), []);

  // 切换工作区时重置会话级保留态、活跃同步标记与弹窗，避免跨工作区残留
  useEffect(() => {
    setRetentionState({ retained: {}, pendingClear: {} });
    setActiveSyncRepoIds(new Set());
    setSmartCommitDialog(null);
    setRemotePickerDialog(null);
  }, [workspaceId]);

  const queryKey = useMemo(
    () => ["git-panel", "snapshot", workspaceId, state.includeParent ? "parent" : "inside"],
    [workspaceId, state.includeParent],
  );

  // 将当前高优先级（已固定且未折叠）仓库透传给服务端统一调度器
  const expandedHintRef = useRef<string[]>([]);

  const snapshotQuery = useQuery({
    queryKey,
    queryFn: () => {
      const forceRefresh = forceNextRef.current;
      forceNextRef.current = false;
      return fetchSnapshot({
        workspaceId,
        includeParent: state.includeParent,
        expandedRepoIds: expandedHintRef.current,
        forceRefresh,
      });
    },
    refetchInterval: pageVisible ? 4_000 : false,
    staleTime: 1_500,
  });

  const snapshotData = snapshotQuery.data;
  const repos = snapshotData?.repos ?? [];
  const parentOffer = snapshotData?.parentOffer ?? null;
  const isMultiRepo = repos.length > 1;

  // 每次新快照到达时推进序号：交由纯函数原子收敛切分支/已移除/同步后有效快照释放（失败或陈旧快照持续等待不误清）
  useEffect(() => {
    if (!snapshotData) return;
    snapshotSeqRef.current += 1;
    const currentSeq = snapshotSeqRef.current;
    const latestRepos = snapshotData.repos;

    setRetentionState((prev) => {
      const reconciled = reconcileRetainedCommitsAfterSnapshot(
        prev.retained,
        prev.pendingClear,
        latestRepos,
        currentSeq,
      );
      if (reconciled.retained === prev.retained && reconciled.pendingClear === prev.pendingClear) {
        return prev;
      }
      return reconciled;
    });
  }, [snapshotData]);

  const pinnedSet = useMemo(() => new Set(state.pinnedRepoIds), [state.pinnedRepoIds]);
  const collapsedSet = useMemo(() => new Set(state.collapsedRepoIds), [state.collapsedRepoIds]);

  /** 存在未提交改动、待同步提交、刚提交临时保留或活跃远程任务的仓库集合 */
  const actionableRepos = useMemo(
    () => repos.filter((repo) => isRepoActionable(repo, retainedCommits, activeSyncRepoIds)),
    [repos, retainedCommits, activeSyncRepoIds],
  );

  // 方案 A 可见仓库策略（统一复用纯函数）：
  // - 单仓直接展示；
  // - 多仓「仅看变更」展示存在未提交改动、待同步提交、刚提交待发布或正在同步中的仓库（全仓干净时退回展示全部仓库）；
  // - 多仓「全部仓库」展示所有发现的仓库。
  const visibleRepos = useMemo(
    () => computeVisibleRepos(repos, state.onlyDirty, retainedCommits, activeSyncRepoIds),
    [repos, state.onlyDirty, retainedCommits, activeSyncRepoIds],
  );

  /** 判断指定仓库区块当前是否处于展开态 */
  const isRepoExpanded = useCallback(
    (repo: RepoSnapshot) =>
      isRepoExpandedInList(repo, isMultiRepo, collapsedSet, pinnedSet, retainedCommits, activeSyncRepoIds),
    [isMultiRepo, collapsedSet, pinnedSet, retainedCommits, activeSyncRepoIds],
  );

  // 将已展开且有待处理状态（含未提交改动与待同步提交）的仓库上报高优先级（服务端仍受干净展开仓上限保护）
  useEffect(() => {
    expandedHintRef.current = visibleRepos
      .filter((r) => isRepoActionable(r, retainedCommits, activeSyncRepoIds) && isRepoExpanded(r))
      .map((r) => r.repoId);
  }, [visibleRepos, isRepoExpanded, retainedCommits, activeSyncRepoIds]);

  /**
   * 仓库在本面板提交成功后、触发刷新前登记临时保留态，确保提交后不会瞬间隐藏或折叠
   */
  const handleRepoCommitted = useCallback(
    (repo: RepoSnapshot) => {
      setRetentionState((prev) => {
        const nextPending = { ...prev.pendingClear };
        delete nextPending[repo.repoId];
        return {
          retained: {
            ...prev.retained,
            [repo.repoId]: { branch: repo.branch },
          },
          pendingClear: nextPending,
        };
      });
      if (state.collapsedRepoIds.includes(repo.repoId)) {
        setState({
          ...state,
          collapsedRepoIds: state.collapsedRepoIds.filter((id) => id !== repo.repoId),
        });
      }
    },
    [setState, state],
  );

  /**
   * 远程推送/同步/发布完成后登记等待下一份有效快照核验再释放临时保留态
   */
  const handleRepoRemoteSynced = useCallback((repoId: string) => {
    const syncedSeq = snapshotSeqRef.current;
    setRetentionState((prev) => ({
      retained: prev.retained,
      pendingClear: {
        ...prev.pendingClear,
        [repoId]: { syncedSeq },
      },
    }));
  }, []);

  /**
   * 登记或移除正在执行远程同步任务的仓库，防止任务执行期间因筛选/折叠卸载丢失轮询与提示
   */
  const handleRepoSyncActiveChange = useCallback((repoId: string, active: boolean) => {
    setActiveSyncRepoIds((prev) => {
      const has = prev.has(repoId);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(repoId);
      else next.delete(repoId);
      return next;
    });
  }, []);

  const triggerForceRefresh = useCallback(() => {
    forceNextRef.current = true;
    setRefreshEpoch((n) => n + 1);
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  // 当前是否有任意可见仓库/分组处于展开态（用于决定单切换按钮显示「收起」还是「展开」）
  const hasAnyExpanded = useMemo(() => {
    if (!isMultiRepo) return singleRepoAllExpanded;
    return visibleRepos.some((repo) => isRepoExpanded(repo));
  }, [isMultiRepo, singleRepoAllExpanded, visibleRepos, isRepoExpanded]);

  // 单按钮切换全部展开 / 全部收起
  const handleToggleExpandAll = useCallback(() => {
    if (hasAnyExpanded) {
      setRetentionState({ retained: {}, pendingClear: {} });
      if (isMultiRepo) {
        const allIds = repos.map((r) => r.repoId);
        setState({
          ...state,
          collapsedRepoIds: allIds,
          pinnedRepoIds: [],
        });
      } else {
        setSingleRepoAllExpanded(false);
      }
      setExpandCommand((prev) => ({ mode: "collapse", seq: (prev?.seq ?? 0) + 1 }));
      return;
    }

    if (isMultiRepo) {
      const visibleIds = visibleRepos.map((r) => r.repoId);
      const nextPinned = [...new Set([...state.pinnedRepoIds, ...visibleIds])];
      setState({
        ...state,
        collapsedRepoIds: [],
        pinnedRepoIds: nextPinned,
      });
    } else {
      setSingleRepoAllExpanded(true);
    }
    setExpandCommand((prev) => ({ mode: "expand", seq: (prev?.seq ?? 0) + 1 }));
  }, [hasAnyExpanded, isMultiRepo, repos, visibleRepos, state, setState]);

  const toggleCollapseRepo = (repo: RepoSnapshot) => {
    const currentlyExpanded = isRepoExpanded(repo);
    if (currentlyExpanded) {
      setRetentionState((prev) => {
        if (!(repo.repoId in prev.retained) && !(repo.repoId in prev.pendingClear)) {
          return prev;
        }
        const nextRetained = { ...prev.retained };
        const nextPending = { ...prev.pendingClear };
        delete nextRetained[repo.repoId];
        delete nextPending[repo.repoId];
        return { retained: nextRetained, pendingClear: nextPending };
      });
      const nextCollapsed = collapsedSet.has(repo.repoId)
        ? state.collapsedRepoIds
        : [...state.collapsedRepoIds, repo.repoId];
      setState({ ...state, collapsedRepoIds: nextCollapsed });
    } else {
      const nextCollapsed = state.collapsedRepoIds.filter((id) => id !== repo.repoId);
      const nextPinned =
        isRepoActionable(repo, retainedCommits, activeSyncRepoIds) || pinnedSet.has(repo.repoId)
          ? state.pinnedRepoIds
          : [...state.pinnedRepoIds, repo.repoId];
      setState({ ...state, collapsedRepoIds: nextCollapsed, pinnedRepoIds: nextPinned });
    }
  };

  // 按 VS Code 预览标签语义打开 Diff（单击复用单一预览 Tab，双击锁定独立 Tab）
  const handleOpenDiff = useCallback(
    (repo: RepoSnapshot, file: FileChange, group: DiffGroup, pinned: boolean) => {
      openDiffTabWithPreview(
        workspaceLayout,
        workspaceId,
        {
          repoId: repo.repoId,
          path: file.path,
          from: file.from,
          group,
          status: file.status,
        },
        pinned,
      );
    },
    [workspaceId, workspaceLayout],
  );

  // 按 VS Code 预览标签语义打开代码高亮预览（单击复用单一预览 Tab，双击锁定独立 Tab）
  const handleOpenPreview = useCallback(
    (repo: RepoSnapshot, file: FileChange, pinned: boolean) => {
      openCodePreviewTabWithPreview(
        workspaceLayout,
        workspaceId,
        {
          repoId: repo.repoId,
          repoRelativePath: file.path,
          workspaceRelativePath: toWorkspaceRelPath(repo, file.path),
        },
        pinned,
      );
    },
    [workspaceId, workspaceLayout],
  );

  // 使用 Paseo 内置文件面板打开源文件（当配置「打开源文件方式」为 Paseo 时调用）
  const handleOpenInPaseo = useCallback(
    (repo: RepoSnapshot, file: FileChange) => {
      try {
        openFileInPaseo(workspaceLayout, workspaceDirectory, toWorkspaceRelPath(repo, file.path));
      } catch (err) {
        toast.error(
          t("common.openPaseoFailed", { error: err instanceof Error ? err.message : String(err) }),
        );
      }
    },
    [t, toast, workspaceDirectory, workspaceLayout],
  );

  const c = theme.colors;
  const totalChangesAll = useMemo(
    () => repos.reduce((sum, r) => sum + countRepoChanges(r), 0),
    [repos],
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      {/* 顶部标题栏 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0, marginRight: 6 }}>
          <View style={{ marginRight: 6 }}>
            <Icon name="GitBranch" size={ui.iconLg} color={diffPalette.branchIconColor} />
          </View>
          <Text
            numberOfLines={1}
            style={[ui.fontStyle, { color: c.foreground, fontSize: ui.body, fontWeight: "700", flexShrink: 1 }]}
          >
            {t("sc.title")}
          </Text>
          {totalChangesAll > 0 ? (
            <View
              style={{
                marginLeft: 6,
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: diffPalette.primaryButtonBorder,
                backgroundColor: diffPalette.primaryButtonBg,
              }}
            >
              <Text style={[ui.fontStyle, { color: diffPalette.primaryButtonFg, fontSize: ui.badge, fontWeight: "700" }]}>
                {totalChangesAll}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {/* 仅看变更 / 全部 单按钮切换 */}
          {isMultiRepo ? (
            <View
              {...webTooltipProps(
                state.onlyDirty ? t("sc.filterDirtyTip") : t("sc.filterAllTip"),
                { bg: c.surface2, border: c.border, fg: c.foreground },
              )}
              style={{ marginRight: 4 }}
            >
              <Pressable
                onPress={() => setState({ ...state, onlyDirty: !state.onlyDirty })}
                style={[
                  {
                    paddingHorizontal: 6,
                    paddingVertical: 3,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface0,
                  },
                  webCursor("pointer"),
                ]}
              >
                <Text
                  selectable={false}
                  numberOfLines={1}
                  style={[ui.fontStyle, { color: c.foreground, fontSize: ui.badge }, webNoSelect()]}
                >
                  {state.onlyDirty
                    ? t("sc.filterDirty", { count: actionableRepos.length })
                    : t("sc.filterAll", { count: repos.length })}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* 一键展开 / 收起 单按钮切换 */}
          {repos.length > 0 ? (
            <View
              {...webTooltipProps(hasAnyExpanded ? t("sc.collapseAllTip") : t("sc.expandAllTip"), {
                bg: c.surface2,
                border: c.border,
                fg: c.foreground,
              })}
              style={{ marginRight: 4 }}
            >
              <Pressable
                onPress={handleToggleExpandAll}
                style={[
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: 6,
                    paddingVertical: 3,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface0,
                  },
                  webCursor("pointer"),
                ]}
              >
                <View style={{ marginRight: 3 }}>
                  <Icon
                    name={hasAnyExpanded ? "FoldVertical" : "UnfoldVertical"}
                    size={ui.iconSm}
                    color={c.foregroundMuted}
                  />
                </View>
                <Text
                  selectable={false}
                  numberOfLines={1}
                  style={[ui.fontStyle, { color: c.foregroundMuted, fontSize: ui.badge }, webNoSelect()]}
                >
                  {hasAnyExpanded ? t("sc.collapse") : t("sc.expand")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          <CompactIconButton
            icon="RefreshCw"
            size={ui.iconMd}
            theme={theme}
            title={t("sc.refreshAllTip")}
            onPress={triggerForceRefresh}
          />
        </View>
      </View>

      {/* 主体内容 */}
      {snapshotQuery.error ? (
        <View style={{ padding: 14 }}>
          <Text style={{ color: c.statusDanger, fontSize: 12, marginBottom: 8 }}>
            {t("sc.loadFailed", {
              error: snapshotQuery.error instanceof Error ? snapshotQuery.error.message : String(snapshotQuery.error),
            })}
          </Text>
          <PillButton
            label={t("common.retry")}
            icon="RefreshCw"
            fontSize={ui.meta}
            iconSize={ui.iconSm}
            theme={theme}
            onPress={triggerForceRefresh}
          />
        </View>
      ) : !snapshotQuery.data ? (
        <Loading />
      ) : (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 8 }}>
          {/* 工作区外父仓库加载提示（遵守 VS Code prompt 策略） */}
          {parentOffer ? (
            <View
              style={{
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
                marginBottom: 10,
              }}
            >
              <Text style={{ color: c.foreground, fontSize: 12, marginBottom: 6 }}>
                {t("sc.parentOfferDesc", { name: parentOffer.name })}
              </Text>
              <PillButton
                label={t("sc.openParentRepo", { name: parentOffer.name })}
                icon="FolderGit2"
                fontSize={ui.meta}
                iconSize={ui.iconSm}
                theme={theme}
                variant="primary"
                onPress={() => setState({ ...state, includeParent: true })}
              />
            </View>
          ) : null}

          {/* 无仓库兜底提示 */}
          {repos.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 19 }}>
                {t("sc.noRepos", { name: workspaceName ?? workspaceId })}
              </Text>
            </View>
          ) : (
            visibleRepos.map((repo) => (
              <RepoSection
                key={repo.repoId}
                workspaceId={workspaceId}
                repo={repo}
                isMultiRepo={isMultiRepo}
                compact={layout.compact}
                expanded={isRepoExpanded(repo)}
                onToggleExpand={() => toggleCollapseRepo(repo)}
                expandCommand={expandCommand}
                onHasExpandedGroupChange={!isMultiRepo ? setSingleRepoAllExpanded : undefined}
                theme={theme}
                diffPalette={diffPalette}
                ui={ui}
                onMutated={triggerForceRefresh}
                refreshEpoch={refreshEpoch}
                onOpenDiff={handleOpenDiff}
                onOpenPreview={handleOpenPreview}
                openFileTarget={openFileTarget}
                enableSmartCommit={enableSmartCommit}
                onEnableSmartCommit={saveEnableSmartCommit}
                onOpenInPaseo={handleOpenInPaseo}
                onRequestConfirm={setConfirmDialog}
                onRequestSmartCommit={setSmartCommitDialog}
                onRequestRemotePicker={setRemotePickerDialog}
                onCommitted={handleRepoCommitted}
                onRemoteSynced={handleRepoRemoteSynced}
                onSyncActiveChange={handleRepoSyncActiveChange}
              />
            ))
          )}
        </ScrollView>
      )}

      {/* 全局二次确认弹窗（丢弃更改 / 永久删除） */}
      <ConfirmModal
        dialog={confirmDialog}
        onClose={() => setConfirmDialog(null)}
        theme={theme}
      />

      {/* Smart Commit 确认弹窗（无已暂存更改时提供取消 / 始终 / 暂存全部并提交） */}
      <SmartCommitModal
        dialog={smartCommitDialog}
        onClose={() => setSmartCommitDialog(null)}
        theme={theme}
      />

      {/* 多远程仓库选择弹窗（发布分支或提交并推送前选择目标 remote） */}
      <RemotePickerModal
        dialog={remotePickerDialog}
        onClose={() => setRemotePickerDialog(null)}
        theme={theme}
      />
    </View>
  );
}
