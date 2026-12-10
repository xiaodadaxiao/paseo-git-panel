import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";
import {
  PARENT_REPO_ID,
  discoverWorkspaceRepos,
  type DiscoveredRepo,
  type WorkspaceRepoDiscovery,
} from "./repos";

/** 工作区目录缓存项 */
interface CachedWorkspaceDir {
  /** 规范化后的工作区绝对目录 */
  dir: string;
  /** 写入时间戳 */
  fetchedAt: number;
}

/** 工作区仓库清单缓存项 */
interface CachedDiscovery {
  /** 发现结果 */
  data: WorkspaceRepoDiscovery;
  /** 写入时间戳 */
  fetchedAt: number;
}

/** 工作区目录缓存 TTL（15 秒） */
const WORKSPACE_DIR_TTL_MS = 15_000;

/** 仓库发现缓存 TTL（10 秒） */
const DISCOVERY_TTL_MS = 10_000;

/** 工作区目录缓存表 */
const workspaceDirCache = new Map<string, CachedWorkspaceDir>();

/** 仓库发现缓存表（key = workspaceId + includeParent） */
const discoveryCache = new Map<string, CachedDiscovery>();

/**
 * 通过 Paseo 权威 SDK 获取工作区真实目录，禁止信任客户端传入的任意路径
 */
export async function resolveWorkspaceDir(
  paseo: PluginHandlerContext["paseo"],
  workspaceId: string,
  forceRefresh = false,
): Promise<string> {
  const now = Date.now();
  const cached = workspaceDirCache.get(workspaceId);
  if (!forceRefresh && cached && now - cached.fetchedAt < WORKSPACE_DIR_TTL_MS) {
    return cached.dir;
  }
  const snapshot = await paseo.workspaces.ref(workspaceId).refresh();
  const rawDir = snapshot?.workspaceDirectory;
  if (!rawDir) {
    throw new Error(`Workspace unavailable or archived: ${workspaceId}`);
  }
  const dir = await realpath(rawDir);
  workspaceDirCache.set(workspaceId, { dir, fetchedAt: now });
  return dir;
}

/**
 * 获取工作区仓库清单（支持按需强制重新扫描）
 */
export async function getWorkspaceDiscovery(
  paseo: PluginHandlerContext["paseo"],
  workspaceId: string,
  options: { includeParent?: boolean; forceRefresh?: boolean } = {},
): Promise<WorkspaceRepoDiscovery> {
  const includeParent = options.includeParent === true;
  const forceRefresh = options.forceRefresh === true;
  const cacheKey = `${workspaceId}:${includeParent ? "1" : "0"}`;
  const now = Date.now();
  const cached = discoveryCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.fetchedAt < DISCOVERY_TTL_MS) {
    return cached.data;
  }
  const workspaceDir = await resolveWorkspaceDir(paseo, workspaceId, forceRefresh);
  const data = await discoverWorkspaceRepos(workspaceDir, includeParent);
  discoveryCache.set(cacheKey, { data, fetchedAt: now });
  return data;
}

/**
 * 根据 workspaceId 与 repoId 解析受信任的 Git 仓库上下文
 * 访问父仓库时强制执行当前工作区的 git.openRepositoryInParentFolders 策略，防止绕过 never 配置。
 */
export async function resolveTrustedRepo(
  paseo: PluginHandlerContext["paseo"],
  workspaceId: string,
  repoId: string,
): Promise<{
  /** 工作区真实根目录 */
  workspaceDir: string;
  /** 目标仓库元信息 */
  repo: DiscoveredRepo;
}> {
  const isParentRequest = repoId === PARENT_REPO_ID;
  // 请求父仓库时始终重新检查当前父仓策略，避免设置改为 never 后缓存残留绕过
  let discovery = await getWorkspaceDiscovery(paseo, workspaceId, {
    includeParent: isParentRequest,
    forceRefresh: isParentRequest,
  });
  if (isParentRequest && discovery.parentPolicy === "never") {
    throw new Error("Parent repository access is disabled by git.openRepositoryInParentFolders: never.");
  }
  let repo = discovery.repos.find((item) => item.repoId === repoId);
  if (!repo && !isParentRequest) {
    // 缓存未命中时强制重扫一次（覆盖新建/重命名子仓或插件刚重载场景）
    discovery = await getWorkspaceDiscovery(paseo, workspaceId, { includeParent: false, forceRefresh: true });
    repo = discovery.repos.find((item) => item.repoId === repoId);
  }
  if (!repo) {
    throw new Error(`Repository not found in workspace: ${repoId}`);
  }
  return { workspaceDir: discovery.workspaceDir, repo };
}

/**
 * 清空工作区目录与发现缓存（插件卸载清理时调用）
 */
export function clearWorkspaceCaches(): void {
  workspaceDirCache.clear();
  discoveryCache.clear();
}
