import type { RepoSnapshot } from "../../shared/contracts";

/**
 * 发布分支目标解析结果
 */
export interface PublishTargetResolution {
  /** 是否需要先弹窗让用户选择目标远程仓库 */
  needsRemotePicker: boolean;
  /** 唯一或已绑定的目标远程仓库名（需弹窗选择时为 null） */
  remote: string | null;
  /** 目标远程分支名（异名上游保留原绑定分支名，真正无上游时等于本地分支名） */
  targetBranch: string;
  /** 本地分支与原配置上游分支是否异名（用于前端显式展示真实推送目标） */
  isRenamedUpstream: boolean;
}

/**
 * 仓库主按钮动作类型
 */
export type PrimaryRepoActionKind = "continue-rebase" | "commit" | "publish" | "sync";

/**
 * 仓库主按钮完整推导结果
 */
export interface PrimaryRepoAction {
  /** 主按钮当前动作类型 */
  kind: PrimaryRepoActionKind;
  /** 点击提交时是否自动暂存全部普通变更（仅在开启 Smart Commit 且无暂存时为 true） */
  stageAll: boolean;
  /** 点击提交时是否应先弹出 Smart Commit 确认框（关闭 Smart Commit 且仅存在未暂存更改时为 true） */
  needsSmartCommitConfirm: boolean;
  /** 同步差额徽章文案（如 "1↓ 2↑"） */
  syncCountHint: string;
  /** 发布分支目标解析（仅 kind === "publish" 时非空） */
  publishTarget: PublishTargetResolution | null;
}

/**
 * 提交快捷键与 Commit & Push 复用的提交策略结果
 */
export type CommitTriggerStrategy =
  | {
      /** Rebase 进行中：直接继续 Rebase */
      mode: "continue-rebase";
    }
  | {
      /** 关闭智能提交且暂存区为空但存在未暂存更改：弹出 Smart Commit 确认框 */
      mode: "confirm-smart-commit";
    }
  | {
      /** 直接发起提交 RPC */
      mode: "commit";
      /** 是否自动暂存全部普通变更 */
      stageAll: boolean;
    };

/**
 * 临时提交保留记录（按 repoId 记录提交当时分支，避免提交后新建分支立即被多仓筛选隐藏或折叠）
 */
export type RetainedCommitMap = Record<
  string,
  {
    /** 提交发生时的本地分支名（切分支后自动失效清理） */
    branch: string | null;
  }
>;

/**
 * 判断仓库是否具备有效且可用的上游跟踪引用（排除 upstreamGone 跟踪引用缺失态）
 */
export function hasTrackingUpstream(repo: RepoSnapshot): boolean {
  return Boolean(repo.upstream) && !repo.upstreamGone;
}

/**
 * 判断仓库是否存在未提交的工作树/暂存区变更或进行中的合并/变基操作
 */
export function hasUncommittedChanges(repo: RepoSnapshot): boolean {
  return (
    repo.conflicts.length > 0 ||
    repo.staged.length > 0 ||
    repo.changes.length > 0 ||
    repo.operation !== null
  );
}

/**
 * 判断仓库是否存在待与上游同步的提交差额（领先或落后）
 */
export function hasPendingSync(repo: RepoSnapshot): boolean {
  return (
    Boolean(repo.branch) &&
    hasTrackingUpstream(repo) &&
    (repo.ahead > 0 || repo.behind > 0)
  );
}

/**
 * 解析当前分支执行「发布分支」时的目标远端与目标远程分支（保留已配置异名上游，绝不静默改绑）
 */
export function resolvePublishTarget(repo: RepoSnapshot): PublishTargetResolution | null {
  if (!repo.branch || repo.remotes.length === 0) {
    return null;
  }

  // 上游已配置但本地跟踪引用缺失（含空远端首推、远端分支被 prune、受限 refspec、特殊引用或原 remote 已删除）：
  // 仅当原目标分支可解析为标准 refs/heads/* 且原 remote 仍存在时允许发布到原目标，绝不回退到其他远端改绑
  if (repo.upstreamGone) {
    if (!repo.upstreamTarget || !repo.remotes.includes(repo.upstreamTarget.remote)) {
      return null;
    }
    return {
      needsRemotePicker: false,
      remote: repo.upstreamTarget.remote,
      targetBranch: repo.upstreamTarget.branch,
      isRenamedUpstream: repo.upstreamTarget.branch !== repo.branch,
    };
  }

  if (repo.remotes.length === 1) {
    return {
      needsRemotePicker: false,
      remote: repo.remotes[0],
      targetBranch: repo.branch,
      isRenamedUpstream: false,
    };
  }

  return {
    needsRemotePicker: true,
    remote: null,
    targetBranch: repo.branch,
    isRenamedUpstream: false,
  };
}

/**
 * 判断当前分支是否可立即执行「发布分支」（要求非冲突/合并/变基态、已检出本地分支、已有 HEAD 提交且无有效上游跟踪）
 */
export function canPublishBranch(repo: RepoSnapshot): boolean {
  return (
    repo.operation === null &&
    repo.conflicts.length === 0 &&
    Boolean(repo.branch) &&
    Boolean(repo.head) &&
    !hasTrackingUpstream(repo) &&
    resolvePublishTarget(repo) !== null
  );
}

/**
 * 判断当前仓库是否允许触发「提交并推送」（允许初始无 HEAD 提交的仓库在本次提交后直接发布分支）
 */
export function canCommitAndPush(repo: RepoSnapshot, resolvedChangesCount: number): boolean {
  if (repo.operation === "rebase" || repo.conflicts.length > 0) {
    return false;
  }
  if (!repo.branch) {
    return false;
  }
  const hasRemoteTarget = hasTrackingUpstream(repo) || resolvePublishTarget(repo) !== null;
  if (!hasRemoteTarget) {
    return false;
  }
  return repo.staged.length > 0 || resolvedChangesCount > 0 || repo.operation === "merge";
}

/**
 * 格式化同步差额提示文本（如 "1↓ 2↑"）
 */
export function formatSyncCountHint(ahead: number, behind: number): string {
  const parts: string[] = [];
  if (behind > 0) parts.push(`${behind}↓`);
  if (ahead > 0) parts.push(`${ahead}↑`);
  return parts.join(" ");
}

/**
 * 推导仓库主操作按钮行为：
 * 优先级：继续 Rebase > 可提交更改（合并/冲突/已暂存，或开启智能提交时的未暂存更改）> 发布分支 > 同步更改 > 兜底提交
 */
export function resolvePrimaryRepoAction(
  repo: RepoSnapshot,
  resolvedChangesCount: number,
  enableSmartCommit: boolean,
): PrimaryRepoAction {
  const syncCountHint = formatSyncCountHint(repo.ahead, repo.behind);

  if (repo.operation === "rebase") {
    return {
      kind: "continue-rebase",
      stageAll: false,
      needsSmartCommitConfirm: false,
      syncCountHint,
      publishTarget: null,
    };
  }

  const hasConflicts = repo.conflicts.length > 0;
  const isMergeCommit = repo.operation === "merge";
  const hasStaged = repo.staged.length > 0;
  const hasUnstaged = resolvedChangesCount > 0;

  const repositoryHasChangesToCommit =
    hasConflicts || isMergeCommit || hasStaged || (enableSmartCommit && hasUnstaged);

  if (repositoryHasChangesToCommit) {
    return {
      kind: "commit",
      stageAll: !hasConflicts && !isMergeCommit && !hasStaged && enableSmartCommit && hasUnstaged,
      needsSmartCommitConfirm: false,
      syncCountHint,
      publishTarget: null,
    };
  }

  if (canPublishBranch(repo)) {
    return {
      kind: "publish",
      stageAll: false,
      needsSmartCommitConfirm: false,
      syncCountHint,
      publishTarget: resolvePublishTarget(repo),
    };
  }

  if (hasPendingSync(repo)) {
    return {
      kind: "sync",
      stageAll: false,
      needsSmartCommitConfirm: false,
      syncCountHint,
      publishTarget: null,
    };
  }

  return {
    kind: "commit",
    stageAll: false,
    needsSmartCommitConfirm: !enableSmartCommit && !hasStaged && hasUnstaged,
    syncCountHint,
    publishTarget: null,
  };
}

/**
 * 推导输入框快捷键（Cmd/Ctrl+Enter）与 Commit & Push 共用的提交策略（绝不误触远程同步或发布）
 */
export function resolveCommitTriggerStrategy(
  repo: RepoSnapshot,
  resolvedChangesCount: number,
  enableSmartCommit: boolean,
): CommitTriggerStrategy {
  if (repo.operation === "rebase") {
    return { mode: "continue-rebase" };
  }
  if (repo.conflicts.length > 0 || repo.operation === "merge" || repo.staged.length > 0) {
    return { mode: "commit", stageAll: false };
  }
  if (resolvedChangesCount > 0) {
    if (enableSmartCommit) {
      return { mode: "commit", stageAll: true };
    }
    return { mode: "confirm-smart-commit" };
  }
  return { mode: "commit", stageAll: false };
}

/**
 * 清理已失效的临时提交保留记录（仓库被移除或已切换分支时自动移除；读取失败或过期快照不参与分支切换判定）
 */
export function pruneRetainedCommits(
  retained: RetainedCommitMap,
  repos: readonly RepoSnapshot[],
): RetainedCommitMap {
  const keys = Object.keys(retained);
  if (keys.length === 0) return retained;

  const repoById = new Map<string, RepoSnapshot>();
  for (const repo of repos) {
    repoById.set(repo.repoId, repo);
  }

  let changed = false;
  const next: RetainedCommitMap = {};
  for (const repoId of keys) {
    const repo = repoById.get(repoId);
    const entry = retained[repoId];
    if (!repo) {
      changed = true;
      continue;
    }
    // 临时失败或陈旧快照的 branch 不可信，保留等待恢复有效快照后再判定
    if (repo.failed !== null || repo.stale) {
      next[repoId] = entry;
      continue;
    }
    if (repo.branch === entry.branch) {
      next[repoId] = entry;
    } else {
      changed = true;
    }
  }
  return changed ? next : retained;
}

/**
 * 远程同步完成后待新有效快照核验释放临时保留态的登记表（按 repoId 记录同步完成瞬间的快照序号）
 */
export type PendingRetainClearMap = Record<
  string,
  {
    /** 远程同步完成瞬间对应的客户端快照递增序号 */
    syncedSeq: number;
  }
>;

/**
 * 在新快照到达后统一收敛临时提交保留态与待核验释放表：
 * - 失败或陈旧快照不参与分支变化和同步完成判定，持续等待有效快照；
 * - 收到同步完成后的首个有效快照（或仓库被移除）时同步释放待核验记录与临时保留态，绝不产生永久残留。
 */
export function reconcileRetainedCommitsAfterSnapshot(
  retained: RetainedCommitMap,
  pendingClear: PendingRetainClearMap,
  repos: readonly RepoSnapshot[],
  currentSeq: number,
): {
  /** 更新后的临时提交保留表 */
  retained: RetainedCommitMap;
  /** 更新后的待核验释放表 */
  pendingClear: PendingRetainClearMap;
} {
  const pruned = pruneRetainedCommits(retained, repos);
  const pendingIds = Object.keys(pendingClear);
  if (pendingIds.length === 0) {
    return { retained: pruned, pendingClear };
  }

  const repoById = new Map<string, RepoSnapshot>();
  for (const repo of repos) {
    repoById.set(repo.repoId, repo);
  }

  let pendingChanged = false;
  let retainedChanged = pruned !== retained;
  const nextPending: PendingRetainClearMap = { ...pendingClear };
  const nextRetained: RetainedCommitMap = pruned === retained ? { ...retained } : pruned;

  for (const repoId of pendingIds) {
    const entry = pendingClear[repoId];
    if (currentSeq <= entry.syncedSeq) continue;

    const repo = repoById.get(repoId);
    if (!repo) {
      delete nextPending[repoId];
      pendingChanged = true;
      if (repoId in nextRetained) {
        delete nextRetained[repoId];
        retainedChanged = true;
      }
      continue;
    }

    // 读取失败或过期快照不参与同步完成核验，继续等待后续有效快照
    if (repo.failed !== null || repo.stale) {
      continue;
    }

    // 已收到同步后的首个有效快照：释放待核验记录与临时保留态（若仍有待同步提交将由 hasPendingSync 自然保活）
    delete nextPending[repoId];
    pendingChanged = true;
    if (repoId in nextRetained) {
      delete nextRetained[repoId];
      retainedChanged = true;
    }
  }

  return {
    retained: retainedChanged ? nextRetained : retained,
    pendingClear: pendingChanged ? nextPending : pendingClear,
  };
}

/**
 * 判断仓库是否处于「待处理」态（含未提交更改、待同步提交、刚提交临时保留或存在进行中的远程同步任务）
 */
export function isRepoActionable(
  repo: RepoSnapshot,
  retained: RetainedCommitMap,
  activeSyncRepoIds?: ReadonlySet<string>,
): boolean {
  return (
    hasUncommittedChanges(repo) ||
    hasPendingSync(repo) ||
    Boolean(retained[repo.repoId]) ||
    Boolean(activeSyncRepoIds?.has(repo.repoId))
  );
}

/**
 * 计算多仓库筛选后的可见仓库列表（全仓均无待处理项时退回展示全部仓库，方便查看与同步）
 */
export function computeVisibleRepos(
  repos: readonly RepoSnapshot[],
  onlyDirty: boolean,
  retained: RetainedCommitMap,
  activeSyncRepoIds?: ReadonlySet<string>,
): RepoSnapshot[] {
  if (repos.length <= 1 || !onlyDirty) {
    return [...repos];
  }
  const actionable = repos.filter((repo) => isRepoActionable(repo, retained, activeSyncRepoIds));
  return actionable.length > 0 ? actionable : [...repos];
}

/**
 * 计算单个仓库区块在列表中的展开状态
 */
export function isRepoExpandedInList(
  repo: RepoSnapshot,
  isMultiRepo: boolean,
  collapsedSet: ReadonlySet<string>,
  pinnedSet: ReadonlySet<string>,
  retained: RetainedCommitMap,
  activeSyncRepoIds?: ReadonlySet<string>,
): boolean {
  if (!isMultiRepo) return true;
  if (collapsedSet.has(repo.repoId)) return false;
  return isRepoActionable(repo, retained, activeSyncRepoIds) || pinnedSet.has(repo.repoId);
}
