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
import { RepoSection, type TreeExpandCommand } from "../components/RepoSection";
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
 * 判断仓库快照是否存在未提交更改
 */
function isRepoDirty(repo: RepoSnapshot): boolean {
  return (
    repo.conflicts.length > 0 ||
    repo.staged.length > 0 ||
    repo.changes.length > 0 ||
    repo.operation !== null
  );
}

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
  const { ui, diffPalette, openFileTarget } = useAppearanceConfig(theme, layout.platform, layout.compact);

  const [state, setState] = useTabState(tab, scTabStateSchema, DEFAULT_SC_STATE);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [pageVisible, setPageVisible] = useState(() => isPageVisible());
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const [expandCommand, setExpandCommand] = useState<TreeExpandCommand | null>(null);
  const [singleRepoAllExpanded, setSingleRepoAllExpanded] = useState(true);
  const forceNextRef = useRef(false);

  useEffect(() => subscribePageVisibility(setPageVisible), []);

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

  const repos = snapshotQuery.data?.repos ?? [];
  const parentOffer = snapshotQuery.data?.parentOffer ?? null;
  const isMultiRepo = repos.length > 1;

  const pinnedSet = useMemo(() => new Set(state.pinnedRepoIds), [state.pinnedRepoIds]);
  const collapsedSet = useMemo(() => new Set(state.collapsedRepoIds), [state.collapsedRepoIds]);

  const dirtyRepos = useMemo(() => repos.filter(isRepoDirty), [repos]);

  // 方案 A 可见仓库策略：
  // - 单仓直接展示；
  // - 多仓「仅看变更」只展示有变动的仓库（若全部仓都干净，自动退回展示全部仓库方便同步/查看）；
  // - 多仓「全部仓库」展示所有发现的仓库；展开状态独立控制，不污染筛选条件。
  const visibleRepos = useMemo(() => {
    if (!isMultiRepo) return repos;
    if (!state.onlyDirty) return repos;
    return dirtyRepos.length > 0 ? dirtyRepos : repos;
  }, [isMultiRepo, repos, state.onlyDirty, dirtyRepos]);

  // 仅将有变更或用户手动展开的仓库上报为高优先级（服务端已限制干净仓热刷新上限，避免轮询风暴）
  const isRepoExpanded = useCallback(
    (repo: RepoSnapshot) => {
      if (!isMultiRepo) return true;
      if (collapsedSet.has(repo.repoId)) return false;
      if (isRepoDirty(repo) || pinnedSet.has(repo.repoId)) return true;
      return false;
    },
    [isMultiRepo, collapsedSet, pinnedSet],
  );

  useEffect(() => {
    expandedHintRef.current = visibleRepos
      .filter((r) => isRepoDirty(r) && isRepoExpanded(r))
      .map((r) => r.repoId);
  }, [visibleRepos, isRepoExpanded]);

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
      const nextCollapsed = collapsedSet.has(repo.repoId)
        ? state.collapsedRepoIds
        : [...state.collapsedRepoIds, repo.repoId];
      setState({ ...state, collapsedRepoIds: nextCollapsed });
    } else {
      const nextCollapsed = state.collapsedRepoIds.filter((id) => id !== repo.repoId);
      const nextPinned =
        isRepoDirty(repo) || pinnedSet.has(repo.repoId)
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
                    ? t("sc.filterDirty", { count: dirtyRepos.length })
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
                onOpenInPaseo={handleOpenInPaseo}
                onRequestConfirm={setConfirmDialog}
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
    </View>
  );
}
