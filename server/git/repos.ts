import { existsSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import stripJsonComments from "strip-json-comments";
import { z } from "zod";
import { chunkPaths, runGit } from "./exec";

/**
 * 判断 relative() 计算结果是否代表向上逃逸或跨盘符绝对路径（避免误伤名为 "..foo" 的合法子条目）
 */
function isEscapedRelative(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

/**
 * 判断 candidatePath 是否等于 parentDir 或位于其内部（兼容盘符根目录如 D:\、POSIX 根目录 / 与 UNC 路径）
 */
export function isSameOrChildPath(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel === "" || !isEscapedRelative(rel);
}

/**
 * 判断 candidatePath 是否严格位于 parentDir 内部（排除自身相等）
 */
export function isStrictlyInsidePath(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel !== "" && !isEscapedRelative(rel);
}

/**
 * 已发现并验证的 Git 仓库元信息
 */
export interface DiscoveredRepo {
  /** 稳定仓库标识（重载插件后仍可解析） */
  repoId: string;
  /** 仓库展示名称 */
  name: string;
  /** 仓库工作树真实根目录（realpath） */
  root: string;
  /** 仓库独立 .git 目录（worktree 下指向 .git/worktrees/<name>） */
  gitDir: string;
  /** 仓库公共 Git 目录（linked worktree 共享，用于串行写锁） */
  commonDir: string;
  /** 相对于工作区根目录的 POSIX 路径（根仓为 ""，父仓为 ".."） */
  relativeRoot: string;
  /** 是否为位于工作区之上的真实祖先父仓库 */
  isParent: boolean;
  /** 该仓库内部未登记为子模块的独立嵌套子仓前缀（禁止被父仓批量或单条误加为 160000 gitlink） */
  unregisteredNestedRepoPrefixes: string[];
  /** 该仓库内已登记的 Git 子模块路径集合（允许单条暂存与子模块 Diff） */
  registeredSubmodulePrefixes: string[];
}

/**
 * 工作区多仓库发现结果
 */
export interface WorkspaceRepoDiscovery {
  /** 规范化后的工作区绝对目录（realpath） */
  workspaceDir: string;
  /** 已纳入当前工作区的仓库列表 */
  repos: DiscoveredRepo[];
  /** 位于工作区之上且配置为 prompt 的待确认父仓库 */
  parentOffer: DiscoveredRepo | null;
  /** 当前工作区 .vscode/settings.json 的父仓库策略 */
  parentPolicy: "always" | "never" | "prompt";
}

/** 默认忽略扫描的子目录名 */
const DEFAULT_IGNORED_FOLDERS = ["node_modules", "dist", "build", ".next", ".nuxt", ".turbo", ".cache"];

/** 父仓保留标识 */
export const PARENT_REPO_ID = "__parent__";

/**
 * 兼容 .vscode/settings.json 的 Git 仓库扫描配置校验模型
 */
const vscodeGitSettingsSchema = z.object({
  /** 自动发现开关或策略 */
  "git.autoRepositoryDetection": z.union([z.boolean(), z.enum(["subFolders", "openEditors"])]).default(true),
  /** 子目录扫描深度（默认 2，兼容父目录多子仓场景；-1 表示不限） */
  "git.repositoryScanMaxDepth": z.number().int().default(2),
  /** 扫描时跳过的目录名 */
  "git.repositoryScanIgnoredFolders": z.array(z.string()).default(DEFAULT_IGNORED_FOLDERS),
  /** 显式附加扫描的仓库路径 */
  "git.scanRepositories": z.array(z.string()).default([]),
  /** 显式忽略的仓库路径 */
  "git.ignoredRepositories": z.array(z.string()).default([]),
  /** 是否打开位于工作区上层的父仓库 */
  "git.openRepositoryInParentFolders": z.enum(["always", "never", "prompt"]).default("prompt"),
});

/**
 * 将本地系统路径转换为统一 POSIX 斜杠格式
 */
export function toPosixPath(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/**
 * 读取工作区的 .vscode/settings.json（不存在或解析失败时优雅回退默认配置）
 */
async function readVscodeGitSettings(workspaceDir: string) {
  const settingsFile = join(workspaceDir, ".vscode", "settings.json");
  if (!existsSync(settingsFile)) {
    return vscodeGitSettingsSchema.parse({});
  }
  try {
    const raw = await readFile(settingsFile, "utf8");
    const parsed = JSON.parse(stripJsonComments(raw, { trailingCommas: true }).trim() || "{}");
    const checked = vscodeGitSettingsSchema.safeParse(parsed);
    if (checked.success) {
      return checked.data;
    }
    return vscodeGitSettingsSchema.parse({});
  } catch {
    return vscodeGitSettingsSchema.parse({});
  }
}

/**
 * 向上查找包含目标目录的最近 Git 仓库根目录（兼容 .git 目录与 linked worktree 的 .git 文件）
 */
function findEnclosingRepoCandidate(startDir: string): string | null {
  for (let current = startDir; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return null;
  }
}

/**
 * 按广度优先向下扫描子仓库（识别 .git 目录与 .git 文件）
 */
async function scanSubfolderRepoCandidates(
  rootDir: string,
  maxDepth: number,
  ignoredNames: Set<string>,
): Promise<string[]> {
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  // 防止符号链接形成死循环
  const visitedRealDirs = new Set<string>();
  try {
    visitedRealDirs.add(await realpath(rootDir));
  } catch {
    visitedRealDirs.add(rootDir);
  }

  for (let idx = 0; idx < queue.length; idx++) {
    const { dir, depth } = queue[idx];
    if (depth > 0 && existsSync(join(dir, ".git"))) {
      found.push(dir);
    }
    if (maxDepth !== -1 && depth >= maxDepth) {
      continue;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const childDirs = entries
      .filter((entry) => entry.isDirectory() && entry.name !== ".git" && !ignoredNames.has(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const name of childDirs) {
      const childPath = join(dir, name);
      try {
        const childReal = await realpath(childPath);
        if (visitedRealDirs.has(childReal)) continue;
        visitedRealDirs.add(childReal);
        queue.push({ dir: childPath, depth: depth + 1 });
      } catch {
        continue;
      }
    }
  }

  return found;
}

/**
 * 调用 git rev-parse 确认候选目录的真实顶层工作树、gitDir 和 commonDir
 */
async function inspectRepoCandidate(
  candidateDir: string,
  workspaceDir: string,
): Promise<DiscoveredRepo | null> {
  try {
    const out = await runGit(candidateDir, [
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
    ]);
    const lines = out.trim().split(/\r?\n/);
    if (lines.length < 3) return null;

    const topLevelRaw = lines[0].trim();
    const gitDirRaw = lines[1].trim();
    const commonDirRaw = lines[2].trim();
    const absCommon = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(candidateDir, commonDirRaw);

    const [root, gitDir, commonDir] = await Promise.all([
      realpath(topLevelRaw),
      realpath(gitDirRaw),
      realpath(absCommon),
    ]);

    const isInside = isSameOrChildPath(workspaceDir, root);
    // 严格区分真实祖先父仓库与平级外部仓库：只有 workspaceDir 严格位于 root 内部时才是父仓
    const isTrueParent = !isInside && isStrictlyInsidePath(root, workspaceDir);
    if (!isInside && !isTrueParent) {
      // 平级/工作区外无关仓库不纳入当前工作区读写边界
      return null;
    }
    const rel = toPosixPath(relative(workspaceDir, root));
    const repoId = isTrueParent ? PARENT_REPO_ID : rel === "" ? "." : rel;

    return {
      repoId,
      name: basename(root),
      root,
      gitDir,
      commonDir,
      relativeRoot: rel,
      isParent: isTrueParent,
      unregisteredNestedRepoPrefixes: [],
      registeredSubmodulePrefixes: [],
    };
  } catch {
    return null;
  }
}

/**
 * 发现当前 Paseo 工作区下的所有 Git 仓库（自动计算父仓内部嵌套子仓排除前缀）
 */
export async function discoverWorkspaceRepos(
  rawWorkspaceDir: string,
  includeParent = false,
): Promise<WorkspaceRepoDiscovery> {
  const workspaceDir = await realpath(rawWorkspaceDir);
  const settings = await readVscodeGitSettings(workspaceDir);
  const detection = settings["git.autoRepositoryDetection"];
  const ignoredFolders = new Set([...DEFAULT_IGNORED_FOLDERS, ...settings["git.repositoryScanIgnoredFolders"]]);

  const candidateDirs = new Set<string>();
  const enclosing = findEnclosingRepoCandidate(workspaceDir);
  if (enclosing) {
    candidateDirs.add(enclosing);
  }
  if (detection === true || detection === "subFolders") {
    const subCandidates = await scanSubfolderRepoCandidates(
      workspaceDir,
      settings["git.repositoryScanMaxDepth"],
      ignoredFolders,
    );
    for (const dir of subCandidates) {
      candidateDirs.add(dir);
    }
    for (const custom of settings["git.scanRepositories"]) {
      const resolvedCustom = resolve(workspaceDir, custom);
      const found = findEnclosingRepoCandidate(resolvedCustom);
      if (found) candidateDirs.add(found);
    }
  }

  // 解析忽略仓库集合（支持 realpath 精确匹配）
  const ignoredRealRoots = new Set<string>();
  for (const ignored of settings["git.ignoredRepositories"]) {
    const target = resolve(workspaceDir, ignored);
    ignoredRealRoots.add(target);
    try {
      ignoredRealRoots.add(await realpath(target));
    } catch {
      // 忽略路径不存在时保留原始 resolve 结果即可
    }
  }

  const inspected = await Promise.all([...candidateDirs].map((dir) => inspectRepoCandidate(dir, workspaceDir)));
  const byRoot = new Map<string, DiscoveredRepo>();
  for (const repo of inspected) {
    if (!repo) continue;
    if (ignoredRealRoots.has(repo.root)) continue;
    if (!byRoot.has(repo.root)) {
      byRoot.set(repo.root, repo);
    }
  }

  const allRepos = [...byRoot.values()];
  // 区分「已登记的 Git 子模块（160000 跟踪中）」与「未登记的独立嵌套子仓」，避免误杀子模块也防止误加独立子仓
  await Promise.all(
    allRepos.map(async (parent) => {
      const childPrefixes: string[] = [];
      for (const child of allRepos) {
        if (child.root === parent.root) continue;
        if (isStrictlyInsidePath(parent.root, child.root)) {
          const subRel = toPosixPath(relative(parent.root, child.root));
          if (subRel && !isEscapedRelative(subRel)) {
            childPrefixes.push(subRel);
          }
        }
      }
      if (childPrefixes.length === 0) return;

      // 使用 -z（NUL 分隔，不受 core.quotePath 影响，兼容中文/非 ASCII 子模块名）与分批传参查询 160000 子模块条目
      const registered = new Set<string>();
      try {
        const batches = chunkPaths(childPrefixes);
        for (const batch of batches) {
          const [stageOut, headOut] = await Promise.all([
            runGit(parent.root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...batch], {
              accept: [1],
            }),
            runGit(parent.root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "HEAD", "--", ...batch], {
              accept: [1, 128],
            }).catch(() => ""),
          ]);
          for (const entry of `${stageOut}\0${headOut}`.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const tabIdx = entry.indexOf("\t");
            if (tabIdx > 0) {
              registered.add(entry.slice(tabIdx + 1));
            }
          }
        }
      } catch {
        // 查询失败时保守按未登记嵌套仓处理
      }

      parent.registeredSubmodulePrefixes = childPrefixes.filter((p) => registered.has(p));
      parent.unregisteredNestedRepoPrefixes = childPrefixes.filter((p) => !registered.has(p));
    }),
  );

  const parentPolicy = settings["git.openRepositoryInParentFolders"];
  const insideRepos = allRepos.filter((repo) => !repo.isParent);
  const parentRepo = allRepos.find((repo) => repo.isParent) ?? null;

  // 稳定排序：工作区根仓优先，其余按相对路径字典序排列
  insideRepos.sort((a, b) => {
    if (a.repoId === ".") return -1;
    if (b.repoId === ".") return 1;
    return a.relativeRoot.localeCompare(b.relativeRoot);
  });

  const repos = [...insideRepos];
  let parentOffer: DiscoveredRepo | null = null;
  if (parentRepo) {
    if (parentPolicy === "always" || (parentPolicy === "prompt" && includeParent)) {
      repos.unshift(parentRepo);
    } else if (parentPolicy === "prompt") {
      parentOffer = parentRepo;
    }
  }

  return { workspaceDir, repos, parentOffer, parentPolicy };
}

/**
 * 校验目标相对路径是否安全落在给定根目录内（禁止路径穿越与符号链接逃逸）
 * 对于已删除文件，校验其最近存在的祖先目录真实路径仍在根目录内。
 * 注意：POSIX 系统下保留字面反斜杠文件名（如 a\b.txt），仅在 Windows 下转换斜杠。
 */
export async function assertPathWithinRoot(
  rootDir: string,
  relPath: string,
  options: { allowNonExistent?: boolean; allowSymlinkTargetOutside?: boolean } = {},
): Promise<{
  /** 规范化后的绝对路径 */
  absPath: string;
  /** 规范化后的相对路径 */
  normalizedRel: string;
  /** 文件或符号链接本身是否存在 */
  exists: boolean;
  /** 路径本身是否为符号链接 */
  isSymlink: boolean;
}> {
  if (!relPath || relPath.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  const cleanRel = sep === "\\" ? relPath.replace(/\\/g, "/") : relPath;
  if (isAbsolute(cleanRel)) {
    throw new Error("Path must be relative.");
  }
  const realRoot = await realpath(rootDir);
  const absPath = resolve(realRoot, cleanRel);
  const relFromRoot = relative(realRoot, absPath);
  if (!relFromRoot || isEscapedRelative(relFromRoot)) {
    throw new Error(`Path escapes boundary: ${relPath}`);
  }

  // 检查文件本身是否存在（用 lstat 区分符号链接自身与目标）
  let exists = false;
  let isSymlink = false;
  try {
    const stat = await lstat(absPath);
    exists = true;
    if (stat.isSymbolicLink()) {
      isSymlink = true;
      // 无论是否允许外部目标，符号链接自身的父目录必须在根目录内
      const parentReal = await realpath(dirname(absPath));
      if (!isSameOrChildPath(realRoot, parentReal)) {
        throw new Error(`Symlink parent escapes boundary: ${relPath}`);
      }
      if (!options.allowSymlinkTargetOutside) {
        try {
          const targetReal = await realpath(absPath);
          if (!isSameOrChildPath(realRoot, targetReal)) {
            throw new Error(`Symlink target escapes repository boundary: ${relPath}`);
          }
        } catch (targetErr) {
          if ((targetErr as NodeJS.ErrnoException).code !== "ENOENT") {
            throw targetErr;
          }
          // 悬空链接仅在允许读取链接自身（如 Git Diff/Stage）时放行，文件预览/跳转需报错
          if (!options.allowNonExistent) {
            throw new Error(`Symlink target does not exist (dangling symlink): ${relPath}`);
          }
        }
      }
    } else {
      const targetReal = await realpath(absPath);
      if (!isSameOrChildPath(realRoot, targetReal)) {
        throw new Error(`Resolved path escapes boundary: ${relPath}`);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw err;
    }
    if (!options.allowNonExistent) {
      throw new Error(`File does not exist: ${relPath}`);
    }
    // 文件不存在（如已删除文件）：向上寻找最近存在的祖先目录并验证其 realpath 仍在根目录内
    let ancestor = dirname(absPath);
    while (!existsSync(ancestor)) {
      const next = dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
    const ancestorReal = await realpath(ancestor);
    if (!isSameOrChildPath(realRoot, ancestorReal)) {
      throw new Error(`Ancestor directory escapes boundary: ${relPath}`);
    }
  }

  return {
    absPath,
    normalizedRel: toPosixPath(relFromRoot),
    exists,
    isSymlink,
  };
}

/**
 * 将仓库内相对路径格式化为相对于 Paseo 工作区根目录的路径（用于 AI 批注）
 */
export function formatWorkspaceRelativePath(
  workspaceDir: string,
  repo: DiscoveredRepo,
  repoRelPath: string,
): string {
  const cleanFile = (sep === "\\" ? repoRelPath.replace(/\\/g, "/") : repoRelPath).replace(/^\/+/, "");
  const absFile = join(repo.root, cleanFile);
  return toPosixPath(relative(workspaceDir, absFile));
}
