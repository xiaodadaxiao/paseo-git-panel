import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConflictCode, FileChange } from "../../shared/contracts";
import { GIT_ENV, runGit } from "./exec";

/** 单次 git status 最多解析的变更条目上限 */
const STATUS_ENTRY_LIMIT = 8_000;

/** 单次 git status stdout 最大字节上限（16MB） */
const STATUS_BYTE_LIMIT = 16 * 1024 * 1024;

/** 单次 git status 子进程超时（15 秒） */
const STATUS_TIMEOUT_MS = 15_000;

/** 展开单个未跟踪目录时的最大文件数上限 */
const EXPAND_UNTRACKED_LIMIT = 2_000;

/** 全局同时执行的 git status 子进程最大并发数（覆盖快照、目录展开与写入前重查） */
const GLOBAL_STATUS_MAX_CONCURRENCY = 3;

let activeGlobalStatusWorkers = 0;
const globalStatusWaiters: Array<() => void> = [];

/**
 * 在全局最多 3 并发的槽位内执行 git status 相关读取，避免跨模块叠加打爆 CPU
 */
async function withGlobalStatusSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeGlobalStatusWorkers >= GLOBAL_STATUS_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      globalStatusWaiters.push(resolve);
    });
  }
  activeGlobalStatusWorkers += 1;
  try {
    return await task();
  } finally {
    activeGlobalStatusWorkers = Math.max(0, activeGlobalStatusWorkers - 1);
    const next = globalStatusWaiters.shift();
    if (next) next();
  }
}

/**
 * 解析后的 Git 仓库工作树状态结构
 */
export interface ParsedGitStatus {
  /** 当前分支名（detached HEAD 时为 null） */
  branch: string | null;
  /** 当前 HEAD 提交哈希（初始无提交仓库为 null） */
  head: string | null;
  /** 上游跟踪分支名 */
  upstream: string | null;
  /** 已配置上游但本地跟踪引用缺失（未输出 # branch.ab，如空远端首次提交或已被 prune） */
  upstreamGone: boolean;
  /** 领先上游提交数 */
  ahead: number;
  /** 落后上游提交数 */
  behind: number;
  /** 冲突文件列表 */
  conflicts: FileChange[];
  /** 已暂存文件列表 */
  staged: FileChange[];
  /** 未暂存与未跟踪文件列表 */
  changes: FileChange[];
}

/**
 * 仓库状态读取完整结果（包含 merge/rebase 态与截断标记）
 */
export interface RepoStatusResult extends ParsedGitStatus {
  /** 当前进行中的合并或变基操作 */
  operation: "merge" | "rebase" | null;
  /** 变基当前提交说明 */
  rebaseMessage: string | null;
  /** 是否因条目上限、字节上限或超时截断导致结果不完整 */
  incomplete: boolean;
}

/** 合法冲突码集合 */
const VALID_CONFLICTS = new Set<string>(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/**
 * 解析 git status --porcelain=v2 --branch -z 的原始输出
 */
export function parsePorcelainV2(raw: string): ParsedGitStatus {
  const result: ParsedGitStatus = {
    branch: null,
    head: null,
    upstream: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    conflicts: [],
    staged: [],
    changes: [],
  };

  let sawBranchAb = false;
  const entries = raw.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;

    if (entry.startsWith("# ")) {
      const parts = entry.split(" ");
      const header = parts[1];
      const value = parts.slice(2).join(" ");
      if (header === "branch.oid") {
        result.head = value === "(initial)" ? null : value;
      } else if (header === "branch.head") {
        result.branch = value === "(detached)" ? null : value;
      } else if (header === "branch.upstream") {
        result.upstream = value || null;
      } else if (header === "branch.ab") {
        sawBranchAb = true;
        result.ahead = Math.max(0, Number(parts[2]) || 0);
        result.behind = Math.max(0, -(Number(parts[3]) || 0));
      }
      continue;
    }

    if (entry.startsWith("1 ") || entry.startsWith("2 ")) {
      // 普通条目：1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      // 重命名/复制：2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const isRename = entry.startsWith("2 ");
      const parts = entry.split(" ");
      const xy = parts[1] ?? "..";
      const sub = parts[2] ?? "N...";
      const mH = parts[3] ?? "";
      const mI = parts[4] ?? "";
      const mW = parts[5] ?? "";
      const indexStatus = xy[0] ?? ".";
      const treeStatus = xy[1] ?? ".";
      const pathStartIdx = isRename ? 9 : 8;
      const filePath = parts.slice(pathStartIdx).join(" ");
      const origPath = isRename ? entries[++i] : undefined;
      const isSubmodule = sub.startsWith("S") || mH === "160000" || mI === "160000" || mW === "160000";

      const isMoved = (code: string) => code === "R" || code === "C";
      if (indexStatus !== ".") {
        result.staged.push({
          path: filePath,
          status: indexStatus,
          ...(isMoved(indexStatus) && origPath ? { from: origPath } : {}),
          ...(isSubmodule ? { isSubmodule: true } : {}),
        });
      }
      if (treeStatus !== ".") {
        result.changes.push({
          path: filePath,
          status: treeStatus,
          ...(isMoved(treeStatus) && origPath ? { from: origPath } : {}),
          ...(isSubmodule ? { isSubmodule: true } : {}),
        });
      }
      continue;
    }

    if (entry.startsWith("u ")) {
      // 冲突条目：u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = entry.split(" ");
      const xy = parts[1] ?? "UU";
      const filePath = parts.slice(10).join(" ");
      const conflict = VALID_CONFLICTS.has(xy) ? (xy as ConflictCode) : "UU";
      result.conflicts.push({
        path: filePath,
        status: "U",
        conflict,
      });
      continue;
    }

    if (entry.startsWith("? ")) {
      const rawPath = entry.slice(2);
      const isDir = rawPath.endsWith("/");
      const cleanPath = isDir ? rawPath.slice(0, -1) : rawPath;
      if (cleanPath) {
        result.changes.push({
          path: cleanPath,
          status: "?",
          ...(isDir ? { isDir: true } : {}),
        });
      }
    }
  }

  result.upstreamGone = result.upstream !== null && !sawBranchAb;
  return result;
}

/**
 * 流式执行 git status 并施加条目数、字节数与时间三重保护
 */
function streamPorcelainV2(
  cwd: string,
  extraArgs: string[],
  entryLimit: number,
  timeoutMs: number,
): Promise<{ out: string; incomplete: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", extraArgs, { cwd, env: GIT_ENV, windowsHide: true });
    let out = "";
    let totalBytes = 0;
    let scannedIdx = 0;
    let keptIdx = 0;
    let entryCount = 0;
    let expectOrigPath = false;
    let stderr = "";
    let finished = false;

    const finishTruncated = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners("data");
      child.kill("SIGTERM");
      resolve({ out: out.slice(0, keptIdx), incomplete: true });
    };

    const timer = setTimeout(() => {
      finishTruncated();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) {
        stderr += chunk;
      }
    });

    child.stdout.on("data", (chunk: string) => {
      if (finished) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > STATUS_BYTE_LIMIT) {
        finishTruncated();
        return;
      }
      out += chunk;
      for (let end = out.indexOf("\0", scannedIdx); end !== -1; end = out.indexOf("\0", scannedIdx)) {
        const prefix = out.slice(scannedIdx, scannedIdx + 2);
        scannedIdx = end + 1;
        if (expectOrigPath) {
          expectOrigPath = false;
        } else if (prefix.startsWith("#")) {
          keptIdx = scannedIdx;
          continue;
        } else if (prefix === "2 ") {
          expectOrigPath = true;
          continue;
        }
        entryCount += 1;
        if (entryCount <= entryLimit) {
          keptIdx = scannedIdx;
        } else {
          finishTruncated();
          return;
        }
      }
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ out, incomplete: false });
      } else {
        reject(new Error(stderr.trim() || `git status exited with code ${code}`));
      }
    });
  });
}

/**
 * 检测仓库是否正处于 merge 或 rebase 中
 */
export async function detectGitOperation(
  repoRoot: string,
  gitDir: string,
): Promise<{
  /** 当前操作类型 */
  operation: "merge" | "rebase" | null;
  /** rebase 当前提交说明 */
  rebaseMessage: string | null;
}> {
  const isRebasing =
    (existsSync(join(gitDir, "rebase-apply")) || existsSync(join(gitDir, "rebase-merge"))) &&
    existsSync(join(gitDir, "REBASE_HEAD"));
  if (isRebasing) {
    let rebaseMessage: string | null = null;
    try {
      const rebaseHead = (await readFile(join(gitDir, "REBASE_HEAD"), "utf8")).trim();
      if (rebaseHead) {
        rebaseMessage = (await runGit(repoRoot, ["show", "--no-patch", "--format=%B", rebaseHead])).trimEnd();
      }
    } catch {
      rebaseMessage = null;
    }
    return { operation: "rebase", rebaseMessage };
  }
  if (existsSync(join(gitDir, "MERGE_HEAD"))) {
    return { operation: "merge", rebaseMessage: null };
  }
  return { operation: null, rebaseMessage: null };
}

/**
 * 无并发槽位包装的仓库状态读取内部实现（供 readRepoStatus 与 readDisplayRepoStatus 复用，避免嵌套占槽死锁）
 */
async function readRepoStatusUnlocked(repoRoot: string, gitDir: string): Promise<RepoStatusResult> {
  const [{ out, incomplete }, opState] = await Promise.all([
    streamPorcelainV2(
      repoRoot,
      ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"],
      STATUS_ENTRY_LIMIT,
      STATUS_TIMEOUT_MS,
    ),
    detectGitOperation(repoRoot, gitDir),
  ]);
  const parsed = parsePorcelainV2(out);
  return {
    ...parsed,
    operation: opState.operation,
    rebaseMessage: opState.rebaseMessage,
    incomplete,
  };
}

/**
 * 读取单个仓库完整状态（默认使用 --untracked-files=normal，受全局 3 并发限制）
 */
export async function readRepoStatus(repoRoot: string, gitDir: string): Promise<RepoStatusResult> {
  return withGlobalStatusSlot(() => readRepoStatusUnlocked(repoRoot, gitDir));
}

/**
 * 按需展开单个未跟踪目录，列出其内部的未跟踪文件（受全局 3 并发限制）
 */
export async function expandUntrackedDirectory(
  repoRoot: string,
  dirPath: string,
): Promise<{ files: FileChange[]; truncated: boolean }> {
  return withGlobalStatusSlot(async () => {
    const normalizedDir = dirPath.replace(/\/+$/, "");
    const { out, incomplete } = await streamPorcelainV2(
      repoRoot,
      [
        "--literal-pathspecs",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--",
        normalizedDir,
      ],
      EXPAND_UNTRACKED_LIMIT,
      STATUS_TIMEOUT_MS,
    );
    const parsed = parsePorcelainV2(out);
    const files = parsed.changes.filter((item) => item.status === "?" && !item.isDir);
    return { files, truncated: incomplete };
  });
}

/**
 * 读取仓库已配置的远程仓库名列表（按 git remote 返回顺序去重，失败时保守回退空数组）
 */
export async function listRepoRemotes(repoRoot: string): Promise<string[]> {
  try {
    const out = await runGit(repoRoot, ["remote"], { accept: [1, 128] });
    const seen = new Set<string>();
    const remotes: string[] = [];
    for (const line of out.split(/\r?\n/)) {
      const name = line.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        remotes.push(name);
      }
    }
    return remotes;
  } catch {
    return [];
  }
}

/**
 * 解析指定本地分支在 Git 配置中记录的上游远程与目标分支信息
 */
export interface ConfiguredUpstreamInfo {
  /** 远程仓库名（如 origin） */
  remote: string;
  /** 远程目标分支名（不含 refs/heads/；若配置了非 refs/heads/ 的特殊引用则为 null） */
  branch: string | null;
  /** 原始配置引用值（用于非标准引用报错提示） */
  rawMergeRef: string;
}

/**
 * 解析指定本地分支在 Git 配置中记录的上游远程与目标分支名
 * 优先走 for-each-ref，若因受限 fetch refspec 导致 upstream 原子为空，再兜底读取 branch.<name>.remote / merge 原始配置，防止异名上游被静默改绑
 */
export async function resolveConfiguredUpstream(
  repoRoot: string,
  branch: string,
): Promise<ConfiguredUpstreamInfo | null> {
  try {
    const raw = (
      await runGit(
        repoRoot,
        ["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", `refs/heads/${branch}`],
        { accept: [1] },
      )
    ).trim();
    const [remote, fullRef] = raw.split("\0");
    if (remote && fullRef) {
      const targetBranch = fullRef.startsWith("refs/heads/")
        ? fullRef.slice("refs/heads/".length)
        : fullRef.startsWith("refs/")
          ? null
          : fullRef;
      return {
        remote,
        branch: targetBranch,
        rawMergeRef: fullRef,
      };
    }

    // 受限 fetch refspec（如单分支克隆或仅映射部分分支）下 for-each-ref 的 upstream 原子为空，补查原始 git config
    const [cfgRemote, cfgMerge] = await Promise.all([
      runGit(repoRoot, ["config", "--get", "--", `branch.${branch}.remote`], { accept: [1] }),
      runGit(repoRoot, ["config", "--get", "--", `branch.${branch}.merge`], { accept: [1] }),
    ]);
    const trimmedRemote = cfgRemote.trim();
    const trimmedMerge = cfgMerge.trim();
    if (!trimmedRemote || !trimmedMerge) {
      return null;
    }
    const targetBranch = trimmedMerge.startsWith("refs/heads/")
      ? trimmedMerge.slice("refs/heads/".length)
      : trimmedMerge.startsWith("refs/")
        ? null
        : trimmedMerge;
    return {
      remote: trimmedRemote,
      branch: targetBranch,
      rawMergeRef: trimmedMerge,
    };
  } catch {
    return null;
  }
}

/**
 * 仓库展示态完整读取结果（在单一全局并发槽内执行，避免多仓强刷引发 git remote 子进程风暴）
 */
export interface DisplayRepoStatusBundle {
  /** 仓库工作树与分支状态 */
  status: RepoStatusResult;
  /** 仓库已配置的远程仓库名列表 */
  remotes: string[];
  /** 上游跟踪引用缺失或受限 refspec 隐蔽绑定时解析出的原目标远端与分支 */
  upstreamTarget: {
    /** 原配置远程仓库名 */
    remote: string;
    /** 原配置远程分支名 */
    branch: string;
  } | null;
}

/**
 * 在全局并发限制内读取单个仓库的展示态完整信息（git status + git remote + 必要的上游配置补查）
 */
export async function readDisplayRepoStatus(
  repoRoot: string,
  gitDir: string,
): Promise<DisplayRepoStatusBundle> {
  return withGlobalStatusSlot(async () => {
    const [status, remotes] = await Promise.all([
      readRepoStatusUnlocked(repoRoot, gitDir),
      listRepoRemotes(repoRoot),
    ]);

    let upstreamTarget: { remote: string; branch: string } | null = null;
    // 仅在跟踪引用缺失或未解析出 upstream 时补查原始配置（正常健康上游零额外子进程）
    if (status.branch && (status.upstreamGone || status.upstream === null)) {
      const configured = await resolveConfiguredUpstream(repoRoot, status.branch);
      if (configured) {
        if (configured.branch) {
          upstreamTarget = { remote: configured.remote, branch: configured.branch };
          // 受限 fetch refspec 下 git status 不输出 branch.upstream，标记为 upstreamGone 保留真实原目标
          if (status.upstream === null) {
            status.upstreamGone = true;
          }
        } else {
          // 存在非 refs/heads/ 的特殊上游配置（如 refs/pull/*）：标记为 upstreamGone 且不给可自动发布目标，防止静默改绑
          status.upstreamGone = true;
        }
      }
    }

    return { status, remotes, upstreamTarget };
  });
}
