import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RepoSnapshot, RepoSummary, workspaceSnapshotRpc } from "../../shared/contracts";
import type { DiscoveredRepo } from "./repos";
import { readDisplayRepoStatus, type DisplayRepoStatusBundle, type RepoStatusResult } from "./status";
import { getWorkspaceDiscovery } from "./workspace";

/**
 * 仓库展示态完整读取结果（在工作树状态外附带远程仓库与缺失跟踪引用时的原配置目标）
 */
export type DisplayRepoReadResult = DisplayRepoStatusBundle;

/**
 * 按仓库真实工作树根目录缓存的原始状态（不含工作区相关的 repoId / relativeRoot，防跨工作区串用）
 */
interface RawStatusCacheEntry {
  /** 成功时的原始 Git 状态 */
  status: RepoStatusResult | null;
  /** 仓库已配置的远程仓库名列表 */
  remotes: string[];
  /** 上游跟踪引用缺失时解析出的原目标远端与分支 */
  upstreamTarget: {
    /** 原配置远程仓库名 */
    remote: string;
    /** 原配置远程分支名 */
    branch: string;
  } | null;
  /** 读取失败时的错误信息 */
  failed: string | null;
  /** 本次读取启动时对应的仓库写版本号 */
  mutationVersion: number;
  /** 本条状态刷新完成时间戳 */
  updatedAt: number;
}

/**
 * 进行中的仓库状态读取记录（带缓存纪元与写版本号，防止写后复用到旧在途读取）
 */
interface InFlightRawRead {
  /** 启动读取时的缓存纪元 */
  epoch: number;
  /** 启动读取时的仓库写版本号 */
  startedVersion: number;
  /** 读取 Promise */
  promise: Promise<RawStatusCacheEntry>;
}

/**
 * 调度器依赖注入配置（默认使用真实 Git 状态读取，便于单测精确覆盖并发竞态）
 */
export interface RepoStatusSchedulerDeps {
  /** 读取单个仓库展示态信息 */
  readDisplayRepo?: (repo: DiscoveredRepo) => Promise<DisplayRepoReadResult>;
}

/** 高优先级脏仓/固定展开仓的刷新间隔（毫秒） */
const HOT_REPO_TTL_MS = 2_000;

/** 脏但未展开仓库或已展开干净仓的刷新间隔（毫秒） */
const DIRTY_REPO_TTL_MS = 5_000;

/** 干净仓库的低频轮转间隔（毫秒） */
const CLEAN_REPO_TTL_MS = 18_000;

/** 每次非强制轮询中最多同步刷新的低优先级干净仓库数 */
const CLEAN_ROTATION_BUDGET = 2;

/** 单轮最多按高优先级热刷新的干净展开仓上限（避免全干净 30 仓全部进入高频分支） */
const MAX_HOT_CLEAN_REPOS = 3;

/** 并发写入导致读取过期时的最大内部重读次数（达到上限后显式标记 stale=true） */
const MAX_MUTATION_RETRIES = 3;

/** 多仓聚合完成后对并发写入仓的最多补刷轮次 */
const MAX_RECONCILE_PASSES = 2;

/**
 * 默认展示态仓库读取：在单一全局并发槽内并行拉取 git status 与 git remote，并在必要时补查原上游配置
 */
function readDisplayRepoDefault(repo: DiscoveredRepo): Promise<DisplayRepoReadResult> {
  return readDisplayRepoStatus(repo.root, repo.gitDir);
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
      upstreamGone: false,
      upstreamTarget: null,
      remotes: [],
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
    upstreamGone: s.upstreamGone,
    upstreamTarget: entry.upstreamTarget,
    remotes: entry.remotes,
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
 * 创建多仓库状态调度器实例（通过单调写版本号与缓存纪元保证写后强一致，杜绝旧读取覆写新状态）
 */
export function createRepoStatusScheduler(deps: RepoStatusSchedulerDeps = {}) {
  const readDisplayRepo = deps.readDisplayRepo ?? readDisplayRepoDefault;

  /** 全局缓存纪元（清理缓存时递增，防止在途旧读取回填已清空缓存） */
  let cacheEpoch = 0;

  /** 按仓库真实根目录记录的单调写版本号 */
  const mutationVersionByRoot = new Map<string, number>();

  /** 按仓库真实根目录缓存的原始状态表 */
  const rawStatusCache = new Map<string, RawStatusCacheEntry>();

  /** 按仓库真实根目录去重进行中的原始状态读取（与工作区无关） */
  const inFlightRawReads = new Map<string, InFlightRawRead>();

  /**
   * 获取指定仓库当前写版本号
   */
  const getMutationVersion = (repoRoot: string): number => mutationVersionByRoot.get(repoRoot) ?? 0;

  /**
   * 标记指定仓库刚刚发生写操作：递增版本号并立即失效旧缓存与在途读取登记
   */
  const markRepoMutated = (repoRoot: string): void => {
    mutationVersionByRoot.set(repoRoot, getMutationVersion(repoRoot) + 1);
    rawStatusCache.delete(repoRoot);
    inFlightRawReads.delete(repoRoot);
  };

  /**
   * 读取单个仓库原始状态并按真实工作树根目录与版本号去重（写操作期间失效的旧读取绝不回填缓存）
   */
  const fetchRawStatusDeduped = (repo: DiscoveredRepo, retryDepth = 0): Promise<RawStatusCacheEntry> => {
    const epoch = cacheEpoch;
    const startedVersion = getMutationVersion(repo.root);
    const existing = inFlightRawReads.get(repo.root);
    if (existing && existing.epoch === epoch && existing.startedVersion === startedVersion) {
      return existing.promise;
    }

    let record!: InFlightRawRead;

    const task = (async (): Promise<RawStatusCacheEntry> => {
      let entry: RawStatusCacheEntry;
      try {
        const display = await Promise.resolve().then(() => readDisplayRepo(repo));
        entry = {
          status: display.status,
          remotes: display.remotes,
          upstreamTarget: display.upstreamTarget,
          failed: null,
          mutationVersion: startedVersion,
          updatedAt: Date.now(),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        entry = {
          status: null,
          remotes: [],
          upstreamTarget: null,
          failed: message,
          mutationVersion: startedVersion,
          updatedAt: Date.now(),
        };
      } finally {
        if (inFlightRawReads.get(repo.root) === record) {
          inFlightRawReads.delete(repo.root);
        }
      }

      // 若读取期间未清理缓存且未发生新写入，安全写入缓存并返回
      const currentVersion = getMutationVersion(repo.root);
      if (epoch === cacheEpoch && currentVersion === startedVersion) {
        rawStatusCache.set(repo.root, entry);
        return entry;
      }

      // 若读取期间发生了写操作：绝不回填旧结果；优先复用更新版本缓存或在上限内重试以返回最新态
      if (epoch === cacheEpoch && retryDepth < MAX_MUTATION_RETRIES) {
        const latestCached = rawStatusCache.get(repo.root);
        if (latestCached && latestCached.mutationVersion >= currentVersion) {
          return latestCached;
        }
        return fetchRawStatusDeduped(repo, retryDepth + 1);
      }

      return entry;
    })();

    record = {
      epoch,
      startedVersion,
      promise: task,
    };
    inFlightRawReads.set(repo.root, record);
    return task;
  };

  /**
   * 生成父仓库提示摘要
   */
  const buildParentOffer = (parentRepo: DiscoveredRepo): RepoSummary => {
    const cached = rawStatusCache.get(parentRepo.root);
    return {
      repoId: parentRepo.repoId,
      name: parentRepo.name,
      relativeRoot: parentRepo.relativeRoot,
      branch: cached?.status?.branch ?? null,
    };
  };

  /**
   * 处理 git.workspace-snapshot RPC：统一调度多仓库状态刷新（跨工作区去重且不串用 repoId）
   */
  const handleWorkspaceSnapshot = async (
    input: RpcInput<typeof workspaceSnapshotRpc>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof workspaceSnapshotRpc>> => {
    const { workspaceId, includeParent = false, expandedRepoIds = [], forceRefresh = false } = input;
    const discovery = await getWorkspaceDiscovery(context.paseo, workspaceId, {
      includeParent,
      forceRefresh,
    });

    const expandedSet = new Set(expandedRepoIds);
    const now = Date.now();
    const refreshList: DiscoveredRepo[] = [];
    const mutatedSet = new Set<string>();
    /** 记录本轮每个仓库选用的原始状态条目与初始 stale 标记，便于聚合结束前做写版本一致性复核 */
    const resolvedEntries = new Map<string, { entry: RawStatusCacheEntry; stale: boolean }>();
    const cleanCandidates: Array<{ repo: DiscoveredRepo; age: number }> = [];
    let hotCleanUsed = 0;

    for (const repo of discovery.repos) {
      const cached = rawStatusCache.get(repo.root);
      const currentVersion = getMutationVersion(repo.root);
      const isMutated = !cached || cached.mutationVersion < currentVersion;
      const isExpanded = expandedSet.has(repo.repoId);

      // 首次读取、手动强制刷新或写版本号领先于缓存时直接进入本轮刷新
      if (!cached || forceRefresh || isMutated) {
        if (isMutated) mutatedSet.add(repo.root);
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

      // 干净仓库（含已展开的待同步仓）仅对少量主动展开仓给中等刷新，超过上限走低频轮转
      if (!dirty && isExpanded && hotCleanUsed < MAX_HOT_CLEAN_REPOS && age >= DIRTY_REPO_TTL_MS) {
        hotCleanUsed += 1;
        refreshList.push(repo);
        continue;
      }
      if (!dirty && age >= CLEAN_REPO_TTL_MS) {
        cleanCandidates.push({ repo, age });
        continue;
      }

      resolvedEntries.set(repo.root, { entry: cached, stale: false });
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
          resolvedEntries.set(repo.root, { entry: cached, stale: true });
        } else {
          refreshList.push(repo);
        }
      }
    }

    // 高优先级仓排前执行（全局最多 3 个并发 git status）
    refreshList.sort((a, b) => {
      const aHot = (mutatedSet.has(a.root) ? 2 : 0) + (expandedSet.has(a.repoId) ? 1 : 0);
      const bHot = (mutatedSet.has(b.root) ? 2 : 0) + (expandedSet.has(b.repoId) ? 1 : 0);
      return bHot - aHot;
    });

    const fetchedEntries = await Promise.all(refreshList.map((repo) => fetchRawStatusDeduped(repo)));
    for (let i = 0; i < refreshList.length; i++) {
      const repo = refreshList[i];
      resolvedEntries.set(repo.root, { entry: fetchedEntries[i], stale: false });
    }

    // 聚合完成后核对各仓写版本：若聚合等待其他仓库期间有仓库发生写入，仅对变化仓补拉最新状态
    for (let pass = 0; pass < MAX_RECONCILE_PASSES; pass++) {
      const outdatedRepos = discovery.repos.filter((repo) => {
        const resolved = resolvedEntries.get(repo.root);
        return !resolved || resolved.entry.mutationVersion < getMutationVersion(repo.root);
      });
      if (outdatedRepos.length === 0) break;
      const refreshed = await Promise.all(outdatedRepos.map((repo) => fetchRawStatusDeduped(repo)));
      for (let i = 0; i < outdatedRepos.length; i++) {
        resolvedEntries.set(outdatedRepos[i].root, { entry: refreshed[i], stale: false });
      }
    }

    // 若达到重试上限后仍有仓版本落后于最新写入，显式标记 stale=true，绝不伪装为最新快照
    const orderedSnapshots = discovery.repos.map((repo) => {
      const resolved = resolvedEntries.get(repo.root)!;
      const isOutdated = resolved.entry.mutationVersion < getMutationVersion(repo.root);
      return buildRepoSnapshot(repo, resolved.entry, resolved.stale || isOutdated);
    });
    const parentOffer = discovery.parentOffer ? buildParentOffer(discovery.parentOffer) : null;

    return {
      workspaceDir: discovery.workspaceDir,
      repos: orderedSnapshots,
      parentOffer,
      scannedAt: Date.now(),
    };
  };

  /**
   * 清理状态调度器内部缓存并推进缓存纪元（防止在途旧读取回填已清理缓存）
   */
  const clearSchedulerCaches = (): void => {
    cacheEpoch += 1;
    rawStatusCache.clear();
    inFlightRawReads.clear();
    mutationVersionByRoot.clear();
  };

  return {
    markRepoMutated,
    handleWorkspaceSnapshot,
    clearSchedulerCaches,
  };
}

/** 全局默认多仓库状态调度器实例 */
const defaultScheduler = createRepoStatusScheduler();

/**
 * 标记指定仓库刚刚发生写操作，下次快照优先强制刷新并失效旧在途读取
 */
export const markRepoMutated = defaultScheduler.markRepoMutated;

/**
 * 处理 git.workspace-snapshot RPC：统一调度多仓库状态刷新
 */
export const handleWorkspaceSnapshot = defaultScheduler.handleWorkspaceSnapshot;

/**
 * 清理状态调度器内部缓存（插件停止时调用）
 */
export const clearSchedulerCaches = defaultScheduler.clearSchedulerCaches;
