import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RepoSnapshot, RepoSummary, workspaceSnapshotRpc } from "../../shared/contracts";
import type { DiscoveredRepo } from "./repos";
import { readRepoStatus, type RepoStatusResult } from "./status";
import { getWorkspaceDiscovery } from "./workspace";

/**
 * 按仓库真实工作树根目录缓存的原始状态（不含工作区相关的 repoId / relativeRoot，防跨工作区串用）
 */
interface RawStatusCacheEntry {
  /** 成功时的原始 Git 状态 */
  status: RepoStatusResult | null;
  /** 读取失败时的错误信息 */
  failed: string | null;
  /** 本条状态刷新完成时间戳 */
  updatedAt: number;
}

/** 高优先级脏仓/固定展开仓的刷新间隔（毫秒） */
const HOT_REPO_TTL_MS = 2_000;

/** 脏但未展开仓库的刷新间隔（毫秒） */
const DIRTY_REPO_TTL_MS = 5_000;

/** 干净仓库的低频轮转间隔（毫秒） */
const CLEAN_REPO_TTL_MS = 18_000;

/** 每次非强制轮询中最多同步刷新的低优先级干净仓库数 */
const CLEAN_ROTATION_BUDGET = 2;

/** 单轮最多按高优先级热刷新的干净展开仓上限（避免全干净 30 仓全部进入高频分支） */
const MAX_HOT_CLEAN_REPOS = 3;

/** 按仓库真实根目录缓存的原始状态表 */
const rawStatusCache = new Map<string, RawStatusCacheEntry>();

/** 按仓库真实根目录去重进行中的原始状态读取（与工作区无关） */
const inFlightRawReads = new Map<string, Promise<RawStatusCacheEntry>>();

/** 最近发生过写入操作、需要立即刷新的仓库根目录集合 */
const mutatedRoots = new Set<string>();

/**
 * 标记指定仓库刚刚发生写操作，下次快照优先强制刷新
 */
export function markRepoMutated(repoRoot: string): void {
  mutatedRoots.add(repoRoot);
}

/**
 * 判断原始缓存条目是否存在未提交改动
 */
function hasRawChanges(entry: RawStatusCacheEntry): boolean {
  const s = entry.status;
  if (!s) return false;
  return s.conflicts.length > 0 || s.staged.length > 0 || s.changes.length > 0 || s.operation !== null;
}

/**
 * 将与工作区无关的原始状态条目，结合目标工作区的仓库元信息组装为快照对象
 */
function buildRepoSnapshot(repo: DiscoveredRepo, entry: RawStatusCacheEntry, stale: boolean): RepoSnapshot {
  const s = entry.status;
  if (!s) {
    return {
      repoId: repo.repoId,
      name: repo.name,
      relativeRoot: repo.relativeRoot,
      isParent: repo.isParent,
      branch: null,
      head: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
      rebaseMessage: null,
      conflicts: [],
      staged: [],
      changes: [],
      incomplete: false,
      stale,
      failed: entry.failed ?? "Failed to read repository status",
      updatedAt: entry.updatedAt,
    };
  }
  return {
    repoId: repo.repoId,
    name: repo.name,
    relativeRoot: repo.relativeRoot,
    isParent: repo.isParent,
    branch: s.branch,
    head: s.head,
    upstream: s.upstream,
    ahead: s.ahead,
    behind: s.behind,
    operation: s.operation,
    rebaseMessage: s.rebaseMessage,
    conflicts: s.conflicts,
    staged: s.staged,
    changes: s.changes,
    incomplete: s.incomplete,
    stale,
    failed: null,
    updatedAt: entry.updatedAt,
  };
}

/**
 * 读取单个仓库原始状态并按真实工作树根目录去重（全局并发由 status.ts 内 3 槽统一约束）
 */
function fetchRawStatusDeduped(repo: DiscoveredRepo): Promise<RawStatusCacheEntry> {
  const existing = inFlightRawReads.get(repo.root);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<RawStatusCacheEntry> => {
    try {
      const status = await readRepoStatus(repo.root, repo.gitDir);
      const entry: RawStatusCacheEntry = { status, failed: null, updatedAt: Date.now() };
      rawStatusCache.set(repo.root, entry);
      mutatedRoots.delete(repo.root);
      return entry;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const entry: RawStatusCacheEntry = { status: null, failed: message, updatedAt: Date.now() };
      rawStatusCache.set(repo.root, entry);
      mutatedRoots.delete(repo.root);
      return entry;
    } finally {
      inFlightRawReads.delete(repo.root);
    }
  })();

  inFlightRawReads.set(repo.root, task);
  return task;
}

/**
 * 生成父仓库提示摘要
 */
function buildParentOffer(parentRepo: DiscoveredRepo): RepoSummary {
  const cached = rawStatusCache.get(parentRepo.root);
  return {
    repoId: parentRepo.repoId,
    name: parentRepo.name,
    relativeRoot: parentRepo.relativeRoot,
    branch: cached?.status?.branch ?? null,
  };
}

/**
 * 处理 git.workspace-snapshot RPC：统一调度多仓库状态刷新（跨工作区去重且不串用 repoId）
 */
export async function handleWorkspaceSnapshot(
  input: RpcInput<typeof workspaceSnapshotRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof workspaceSnapshotRpc>> {
  const { workspaceId, includeParent = false, expandedRepoIds = [], forceRefresh = false } = input;
  const discovery = await getWorkspaceDiscovery(context.paseo, workspaceId, {
    includeParent,
    forceRefresh,
  });

  const expandedSet = new Set(expandedRepoIds);
  const now = Date.now();
  const refreshList: DiscoveredRepo[] = [];
  const results = new Map<string, RepoSnapshot>();
  const cleanCandidates: Array<{ repo: DiscoveredRepo; age: number }> = [];
  let hotCleanUsed = 0;

  for (const repo of discovery.repos) {
    const cached = rawStatusCache.get(repo.root);
    const isMutated = mutatedRoots.has(repo.root);
    const isExpanded = expandedSet.has(repo.repoId);

    // 首次读取、手动强制刷新或刚执行写操作的仓库直接进入本轮刷新
    if (!cached || forceRefresh || isMutated) {
      refreshList.push(repo);
      continue;
    }

    const age = now - cached.updatedAt;
    const dirty = hasRawChanges(cached);

    // 脏仓优先高/中频刷新
    if (dirty && isExpanded && age >= HOT_REPO_TTL_MS) {
      refreshList.push(repo);
      continue;
    }
    if (dirty && age >= DIRTY_REPO_TTL_MS) {
      refreshList.push(repo);
      continue;
    }

    // 干净仓库仅对少量主动展开仓给中等刷新，超过上限的干净仓一律走低频轮转
    if (!dirty && isExpanded && hotCleanUsed < MAX_HOT_CLEAN_REPOS && age >= DIRTY_REPO_TTL_MS) {
      hotCleanUsed += 1;
      refreshList.push(repo);
      continue;
    }
    if (!dirty && age >= CLEAN_REPO_TTL_MS) {
      cleanCandidates.push({ repo, age });
      continue;
    }

    results.set(repo.root, buildRepoSnapshot(repo, cached, false));
  }

  // 对过期的干净仓库按最久未刷新排序，仅在本轮同步刷新限定配额
  cleanCandidates.sort((a, b) => b.age - a.age);
  for (let i = 0; i < cleanCandidates.length; i++) {
    const { repo } = cleanCandidates[i];
    if (i < CLEAN_ROTATION_BUDGET) {
      refreshList.push(repo);
    } else {
      const cached = rawStatusCache.get(repo.root);
      if (cached) {
        results.set(repo.root, buildRepoSnapshot(repo, cached, true));
      } else {
        refreshList.push(repo);
      }
    }
  }

  // 高优先级仓排前执行（全局最多 3 个并发 git status）
  refreshList.sort((a, b) => {
    const aHot = (mutatedRoots.has(a.root) ? 2 : 0) + (expandedSet.has(a.repoId) ? 1 : 0);
    const bHot = (mutatedRoots.has(b.root) ? 2 : 0) + (expandedSet.has(b.repoId) ? 1 : 0);
    return bHot - aHot;
  });

  const fetchedEntries = await Promise.all(refreshList.map((repo) => fetchRawStatusDeduped(repo)));
  for (let i = 0; i < refreshList.length; i++) {
    const repo = refreshList[i];
    results.set(repo.root, buildRepoSnapshot(repo, fetchedEntries[i], false));
  }

  const orderedSnapshots = discovery.repos.map((repo) => results.get(repo.root)!);
  const parentOffer = discovery.parentOffer ? buildParentOffer(discovery.parentOffer) : null;

  return {
    workspaceDir: discovery.workspaceDir,
    repos: orderedSnapshots,
    parentOffer,
    scannedAt: Date.now(),
  };
}

/**
 * 清理状态调度器内部缓存（插件停止时调用）
 */
export function clearSchedulerCaches(): void {
  rawStatusCache.clear();
  inFlightRawReads.clear();
  mutatedRoots.clear();
}
