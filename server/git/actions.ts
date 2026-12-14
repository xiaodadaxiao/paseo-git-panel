import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  DiscardPreviewItem,
  FileChange,
  SyncPhaseDetail,
  commitRpc,
  discardPreviewRpc,
  discardRpc,
  expandUntrackedRpc,
  stageRpc,
  syncStartRpc,
  syncStatusRpc,
  unstageRpc,
} from "../../shared/contracts";
import { chunkPaths, enqueueGitWrite, runGit, runGitWithLiteralPaths } from "./exec";
import { assertPathWithinRoot, type DiscoveredRepo } from "./repos";
import { markRepoMutated } from "./scheduler";
import { expandUntrackedDirectory, listRepoRemotes, readRepoStatus, resolveConfiguredUpstream } from "./status";
import { resolveTrustedRepo } from "./workspace";

const execFileAsync = promisify(execFile);

/** 同步本地写操作在写队列中的最长等待时间（低于 Paseo 30s RPC 超时，防止超时后静默写入） */
const LOCAL_WRITE_QUEUE_TIMEOUT_MS = 20_000;

/** 远程网络操作硬超时（2 分钟） */
const REMOTE_TIMEOUT_MS = 120_000;

/** 同步任务状态记录过期清理时间（10 分钟） */
const SYNC_JOB_RETENTION_MS = 10 * 60_000;

/**
 * 异步远程同步任务内部状态
 */
interface SyncJobRecord {
  /** 任务 ID */
  jobId: string;
  /** 幂等请求 ID */
  requestId: string;
  /** 当前状态 */
  status: "queued" | "running" | "succeeded" | "failed";
  /** 当前阶段描述 */
  phase: string | null;
  /** 当前结构化阶段信息（供客户端本地化渲染） */
  phaseDetail: SyncPhaseDetail | null;
  /** 错误信息 */
  error: string | null;
  /** 创建时间戳 */
  createdAt: number;
  /** 完成时间戳 */
  finishedAt: number | null;
}

/** 按 jobId 索引的同步任务表 */
const syncJobs = new Map<string, SyncJobRecord>();

/** 按 requestId 去重的映射表 */
const syncJobByRequestId = new Map<string, string>();

/**
 * 判断仓库内路径是否命中未登记的独立嵌套子仓（允许已登记的 Git 子模块单条操作）
 */
function isUnregisteredNestedSubRepoPath(repo: DiscoveredRepo, relPath: string): boolean {
  const clean = relPath.replace(/\/+$/, "");
  for (const prefix of repo.unregisteredNestedRepoPrefixes) {
    if (clean === prefix || clean.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断未跟踪目录路径是否可能包住某个独立嵌套子仓
 */
function dirContainsUnregisteredSubRepo(repo: DiscoveredRepo, dirRelPath: string): boolean {
  const cleanDir = dirRelPath.replace(/\/+$/, "");
  for (const prefix of repo.unregisteredNestedRepoPrefixes) {
    if (prefix === cleanDir || prefix.startsWith(`${cleanDir}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 计算工作树中单个文件或符号链接的实时内容签名（用于 Discard 确认前后防覆盖校验）
 */
async function computeWorktreeSignature(repoRoot: string, relPath: string): Promise<string> {
  const checked = await assertPathWithinRoot(repoRoot, relPath, {
    allowNonExistent: true,
    allowSymlinkTargetOutside: true,
  });
  if (!checked.exists) {
    return "missing";
  }
  const st = await lstat(checked.absPath);
  if (st.isSymbolicLink()) {
    const linkTarget = await readlink(checked.absPath);
    return `symlink:${createHash("sha1").update(linkTarget).digest("hex").slice(0, 16)}`;
  }
  if (!st.isFile()) {
    return `nonfile:${st.mode}:${st.mtimeMs}`;
  }
  const buf = await readFile(checked.absPath);
  return `file:${createHash("sha1").update(buf).digest("hex").slice(0, 16)}`;
}

/**
 * 将文件列表中的未跟踪目录安全展开为经 Git 过滤（自动跳过 .gitignore 与嵌套子仓）的实际文件清单
 */
async function expandSafeFileEntries(
  repo: DiscoveredRepo,
  files: readonly FileChange[],
  options: { excludeUnregisteredNested: boolean },
): Promise<{
  /** 展开后的安全文件列表 */
  expanded: FileChange[];
  /** 跳过的受保护路径 */
  skipped: string[];
  /** 是否触发未跟踪目录展开上限截断 */
  truncated: boolean;
}> {
  const expanded: FileChange[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  let truncated = false;

  const pushUnique = (item: FileChange) => {
    const key = `${item.status}:${item.path}:${item.from ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      expanded.push(item);
    }
  };

  for (const file of files) {
    const checked = await assertPathWithinRoot(repo.root, file.path, {
      allowNonExistent: true,
      allowSymlinkTargetOutside: true,
    });
    const normPath = checked.normalizedRel;

    if (options.excludeUnregisteredNested && isUnregisteredNestedSubRepoPath(repo, normPath)) {
      skipped.push(normPath);
      continue;
    }

    // 针对折叠的未跟踪目录（或实际指向目录的未跟踪条目），必须先由 git 展开为真实未跟踪文件清单
    let isUntrackedDir = Boolean(file.isDir);
    if (!isUntrackedDir && file.status === "?" && checked.exists) {
      try {
        const st = await lstat(checked.absPath);
        if (st.isDirectory()) {
          isUntrackedDir = true;
        }
      } catch {
        // 忽略并发消失
      }
    }

    if (isUntrackedDir) {
      const subRes = await expandUntrackedDirectory(repo.root, normPath);
      if (subRes.truncated) {
        truncated = true;
      }
      for (const child of subRes.files) {
        const childChecked = await assertPathWithinRoot(repo.root, child.path, {
          allowNonExistent: true,
          allowSymlinkTargetOutside: true,
        });
        if (options.excludeUnregisteredNested && isUnregisteredNestedSubRepoPath(repo, childChecked.normalizedRel)) {
          skipped.push(childChecked.normalizedRel);
          continue;
        }
        pushUnique({ ...child, path: childChecked.normalizedRel });
      }
      continue;
    }

    // 若目录内嵌套子仓但未标记 isDir，也做一次前缀保护
    if (options.excludeUnregisteredNested && dirContainsUnregisteredSubRepo(repo, normPath)) {
      skipped.push(normPath);
      continue;
    }

    pushUnique({ ...file, path: normPath });
  }

  return { expanded, skipped, truncated };
}

/**
 * 提取 FileChange 列表涉及的全部路径（含重命名旧路径）并做仓库边界校验
 */
async function collectValidatedPaths(
  repo: DiscoveredRepo,
  files: readonly FileChange[],
  options: { excludeUnregisteredNested?: boolean } = {},
): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of files) {
    const candidates = file.from ? [file.from, file.path] : [file.path];
    for (const rawPath of candidates) {
      const checked = await assertPathWithinRoot(repo.root, rawPath, {
        allowNonExistent: true,
        allowSymlinkTargetOutside: true,
      });
      if (options.excludeUnregisteredNested && isUnregisteredNestedSubRepoPath(repo, checked.normalizedRel)) {
        continue;
      }
      if (!seen.has(checked.normalizedRel)) {
        seen.add(checked.normalizedRel);
        out.push(checked.normalizedRel);
      }
    }
  }
  return out;
}

/**
 * 安全执行「暂存全部普通变更」：
 * - 若 status 被截断（incomplete），拒绝静默部分暂存；
 * - 展开未跟踪目录并显式排除未登记嵌套子仓，绝不把独立子仓加为 160000 gitlink。
 */
async function stageAllSafeInQueue(repo: DiscoveredRepo): Promise<number> {
  const live = await readRepoStatus(repo.root, repo.gitDir);
  if (live.conflicts.length > 0) {
    throw new Error("Unresolved merge conflicts exist. Resolve conflicts before staging all changes.");
  }
  if (live.incomplete) {
    throw new Error(
      "Repository change list exceeded safety limit (incomplete status). Stage All was aborted to avoid partial staging; update .gitignore or stage files in smaller batches.",
    );
  }
  const { expanded, truncated } = await expandSafeFileEntries(repo, live.changes, {
    excludeUnregisteredNested: true,
  });
  if (truncated) {
    throw new Error("Untracked folder exceeded file limit and was truncated. Update .gitignore or stage folders individually.");
  }
  const paths = await collectValidatedPaths(repo, expanded, { excludeUnregisteredNested: true });
  if (paths.length === 0) return 0;
  await runGitWithLiteralPaths(repo.root, ["add", "--all"], paths);
  return paths.length;
}

/**
 * 判断仓库是否已有 HEAD 提交
 */
async function hasHeadCommit(repoRoot: string): Promise<boolean> {
  const out = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], { accept: [1] });
  return out.trim().length > 0;
}

/**
 * 待移入系统回收站的未跟踪条目元信息（附带确认前签名用于回退工具前二次核验）
 */
interface TrashCandidateEntry {
  /** 仓库内规范化相对路径 */
  relPath: string;
  /** 工作树绝对路径 */
  absPath: string;
  /** 用户确认弹窗前捕获的内容签名 */
  worktreeSig: string;
}

/**
 * 筛选仍残留在磁盘上的未跟踪条目（使用 lstat 保留悬空符号链接，并重新校验签名与未跟踪状态以防中途被改写）
 */
async function filterSafeRemainingForTrash(
  repoRoot: string,
  entries: ReadonlyArray<TrashCandidateEntry>,
): Promise<{
  /** 仍存在于磁盘且签名与未跟踪状态未变的条目 */
  remaining: TrashCandidateEntry[];
  /** 因在回收站失败间隙被改写或被跟踪而保护跳过的路径 */
  skipped: string[];
}> {
  const remaining: TrashCandidateEntry[] = [];
  const skipped: string[] = [];

  for (const entry of entries) {
    // 使用 lstat 而非 existsSync，确保悬空符号链接仍被视为留在磁盘上
    try {
      await lstat(entry.absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // 已被上一个回收站命令移走
        continue;
      }
      remaining.push(entry);
      continue;
    }

    // 仍在磁盘上：核验内容签名与 Git 未跟踪状态未被改写，避免回退工具误删新写入内容
    const liveSig = await computeWorktreeSignature(repoRoot, entry.relPath);
    if (liveSig !== entry.worktreeSig) {
      skipped.push(entry.relPath);
      continue;
    }
    const statusOut = await runGit(repoRoot, [
      "--literal-pathspecs",
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--",
      entry.relPath,
    ]);
    if (!statusOut.startsWith("? ")) {
      skipped.push(entry.relPath);
      continue;
    }
    remaining.push(entry);
  }

  return { remaining, skipped };
}

/**
 * 调用系统回收站/废纸篓命令安全移入未跟踪文件，返回未能移入且仍安全待处理的相对路径及需保护跳过的路径
 * （macOS 用 /usr/bin/trash；Linux 优先尝试 gio trash，失败时对剩余条目复核签名与状态后再回退 trash-put）
 */
async function moveToSystemTrash(
  repoRoot: string,
  entries: ReadonlyArray<TrashCandidateEntry>,
): Promise<{ failedPaths: string[]; skippedPaths: string[] }> {
  if (entries.length === 0) return { failedPaths: [], skippedPaths: [] };

  if (process.platform === "darwin") {
    try {
      for (const batch of chunkPaths(entries.map((e) => e.absPath))) {
        await execFileAsync("/usr/bin/trash", ["--", ...batch], { cwd: repoRoot, timeout: 30_000 });
      }
      return { failedPaths: [], skippedPaths: [] };
    } catch {
      const checked = await filterSafeRemainingForTrash(repoRoot, entries);
      return {
        failedPaths: checked.remaining.map((e) => e.relPath),
        skippedPaths: checked.skipped,
      };
    }
  }

  if (process.platform === "linux") {
    // Linux 桌面环境依次尝试 FreeDesktop 标准的 gio trash 与 trash-put；部分失败时先复核签名与状态再交由下一个工具
    const linuxCommands: Array<{ bin: string; baseArgs: string[] }> = [
      { bin: "gio", baseArgs: ["trash", "--"] },
      { bin: "trash-put", baseArgs: ["--"] },
    ];
    let remaining = [...entries];
    const skippedPaths: string[] = [];
    for (const cmd of linuxCommands) {
      if (remaining.length === 0) break;
      try {
        await execFileAsync("which", [cmd.bin], { timeout: 2_000 });
      } catch {
        continue;
      }
      try {
        for (const batch of chunkPaths(remaining.map((e) => e.absPath))) {
          await execFileAsync(cmd.bin, [...cmd.baseArgs, ...batch], {
            cwd: repoRoot,
            timeout: 30_000,
          });
        }
        return { failedPaths: [], skippedPaths };
      } catch {
        const checked = await filterSafeRemainingForTrash(repoRoot, remaining);
        remaining = checked.remaining;
        skippedPaths.push(...checked.skipped);
      }
    }
    return {
      failedPaths: remaining.map((e) => e.relPath),
      skippedPaths,
    };
  }

  return {
    failedPaths: entries.map((e) => e.relPath),
    skippedPaths: [],
  };
}

/**
 * 处理 git.expand-untracked RPC：按需展开未跟踪目录（过滤未登记嵌套子仓）
 */
export async function handleExpandUntracked(
  input: RpcInput<typeof expandUntrackedRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof expandUntrackedRpc>> {
  const { repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  const checked = await assertPathWithinRoot(repo.root, input.dirPath, { allowNonExistent: false });
  const res = await expandUntrackedDirectory(repo.root, checked.normalizedRel);
  return {
    files: res.files.filter((f) => !isUnregisteredNestedSubRepoPath(repo, f.path)),
    truncated: res.truncated,
  };
}

/**
 * 处理 git.stage RPC：暂存指定文件/目录或安全暂存全部变更（支持已登记子模块单条暂存）
 */
export async function handleStage(
  input: RpcInput<typeof stageRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof stageRpc>> {
  const { repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  await enqueueGitWrite(
    repo.commonDir,
    async () => {
      if (input.all) {
        await stageAllSafeInQueue(repo);
      } else {
        const { expanded, truncated } = await expandSafeFileEntries(repo, input.files, {
          excludeUnregisteredNested: true,
        });
        if (truncated) {
          throw new Error("Untracked folder exceeded expansion limit. Stage smaller batches instead.");
        }
        const paths = await collectValidatedPaths(repo, expanded, { excludeUnregisteredNested: true });
        if (paths.length === 0) {
          throw new Error("No valid files to stage (unregistered nested repositories must be staged inside their own repo).");
        }
        await runGitWithLiteralPaths(repo.root, ["add", "--all"], paths);
      }
      markRepoMutated(repo.root);
    },
    { waitTimeoutMs: LOCAL_WRITE_QUEUE_TIMEOUT_MS },
  );
  return { ok: true };
}

/**
 * 处理 git.unstage RPC：取消暂存（自动兼容无 HEAD 初始仓库）
 */
export async function handleUnstage(
  input: RpcInput<typeof unstageRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof unstageRpc>> {
  const { repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  await enqueueGitWrite(
    repo.commonDir,
    async () => {
      const paths = await collectValidatedPaths(repo, input.files);
      if (paths.length === 0) return;
      const hasHead = await hasHeadCommit(repo.root);
      if (hasHead) {
        await runGitWithLiteralPaths(repo.root, ["restore", "--staged"], paths);
      } else {
        // 初始仓库无 HEAD 时 git restore --staged 会报错，改用 git rm --cached -f 保留工作树
        await runGitWithLiteralPaths(repo.root, ["rm", "--cached", "-f", "--quiet"], paths);
      }
      markRepoMutated(repo.root);
    },
    { waitTimeoutMs: LOCAL_WRITE_QUEUE_TIMEOUT_MS },
  );
  return { ok: true };
}

/**
 * 处理 git.discard-preview RPC：展开未跟踪目录并捕获确认瞬间每个文件的实时签名
 */
export async function handleDiscardPreview(
  input: RpcInput<typeof discardPreviewRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof discardPreviewRpc>> {
  const { repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  const live = await readRepoStatus(repo.root, repo.gitDir);
  const conflictSet = new Set(live.conflicts.map((item) => item.path));

  const { expanded, skipped, truncated } = await expandSafeFileEntries(repo, input.files, {
    excludeUnregisteredNested: true,
  });

  const items: DiscardPreviewItem[] = [];
  for (const file of expanded) {
    if (conflictSet.has(file.path) || file.isSubmodule) {
      skipped.push(file.path);
      continue;
    }
    const worktreeSig = await computeWorktreeSignature(repo.root, file.path);
    items.push({
      path: file.path,
      status: file.status,
      worktreeSig,
    });
  }

  return { items, skipped, truncated };
}

/**
 * 处理 git.discard RPC：在写队列内重查实时状态与内容签名，防止确认期间 Agent 改写被误覆盖
 */
export async function handleDiscard(
  input: RpcInput<typeof discardRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof discardRpc>> {
  const { repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  return enqueueGitWrite(
    repo.commonDir,
    async () => {
      const live = await readRepoStatus(repo.root, repo.gitDir);
      const liveChangeByPath = new Map<string, FileChange>();
      for (const item of live.changes) {
        liveChangeByPath.set(item.path, item);
      }
      const conflictSet = new Set(live.conflicts.map((item) => item.path));

      const trackedPaths: string[] = [];
      const untrackedEntries: TrashCandidateEntry[] = [];
      const skipped: string[] = [];

      for (const reqItem of input.items) {
        const checked = await assertPathWithinRoot(repo.root, reqItem.path, {
          allowNonExistent: true,
          allowSymlinkTargetOutside: true,
        });
        const normPath = checked.normalizedRel;

        if (conflictSet.has(normPath) || isUnregisteredNestedSubRepoPath(repo, normPath)) {
          skipped.push(normPath);
          continue;
        }

        // 校验实时工作树内容签名与确认弹窗弹出瞬间一致（若期间被 Agent 改写则跳过保护）
        const currentSig = await computeWorktreeSignature(repo.root, normPath);
        if (currentSig !== reqItem.worktreeSig) {
          skipped.push(normPath);
          continue;
        }

        const wasUntracked = reqItem.status === "?";
        const liveItem = liveChangeByPath.get(normPath);
        if (!liveItem) {
          // 可能是从折叠未跟踪目录展开出的单个未跟踪文件：用精准 git status 核验
          if (wasUntracked && checked.exists) {
            const singleOut = await runGit(repo.root, [
              "--literal-pathspecs",
              "status",
              "--porcelain=v2",
              "-z",
              "--untracked-files=all",
              "--",
              normPath,
            ]);
            if (singleOut.startsWith("? ")) {
              untrackedEntries.push({
                relPath: normPath,
                absPath: checked.absPath,
                worktreeSig: reqItem.worktreeSig,
              });
              continue;
            }
          }
          skipped.push(normPath);
          continue;
        }

        const isUntrackedNow = liveItem.status === "?";
        if (wasUntracked !== isUntrackedNow || liveItem.isDir || liveItem.isSubmodule) {
          skipped.push(normPath);
          continue;
        }

        if (isUntrackedNow) {
          if (checked.exists) {
            untrackedEntries.push({
              relPath: normPath,
              absPath: checked.absPath,
              worktreeSig: reqItem.worktreeSig,
            });
          } else {
            skipped.push(normPath);
          }
        } else {
          trackedPaths.push(normPath);
        }
      }

      if (trackedPaths.length > 0) {
        await runGitWithLiteralPaths(repo.root, ["restore", "--worktree"], trackedPaths);
      }

      let trashFailed = false;
      let trashFailedPaths: string[] = [];
      if (untrackedEntries.length > 0) {
        if (input.mode === "trash") {
          const trashRes = await moveToSystemTrash(repo.root, untrackedEntries);
          trashFailedPaths = trashRes.failedPaths;
          if (trashRes.skippedPaths.length > 0) {
            skipped.push(...trashRes.skippedPaths);
          }
          trashFailed = trashFailedPaths.length > 0;
        } else {
          await runGitWithLiteralPaths(
            repo.root,
            ["clean", "-fd", "--quiet"],
            untrackedEntries.map((e) => e.relPath),
          );
        }
      }

      markRepoMutated(repo.root);
      return {
        trashFailed,
        ...(trashFailed ? { trashFailedPaths } : {}),
        skipped,
      };
    },
    { waitTimeoutMs: LOCAL_WRITE_QUEUE_TIMEOUT_MS },
  );
}

/**
 * 处理 git.commit RPC：提交变更（含 Amend、Commit All、MERGE_HEAD 空差异合并提交与继续 Rebase）
 */
export async function handleCommit(
  input: RpcInput<typeof commitRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof commitRpc>> {
  const { repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  return enqueueGitWrite(
    repo.commonDir,
    async () => {
      let stagedApplied = false;
      try {
        const live = await readRepoStatus(repo.root, repo.gitDir);

        // 在任何 Git 写入（含自动暂存）前核验当前分支未在确认弹窗期间被切换
        if (input.expectedBranch !== undefined && live.branch !== input.expectedBranch) {
          return {
            ok: false,
            stagedApplied: false,
            errorCode: "branch_changed" as const,
            error: `Active branch changed from "${input.expectedBranch ?? "(detached)"}" to "${live.branch ?? "(detached)"}". Refresh and retry.`,
          };
        }

        if (live.conflicts.length > 0) {
          return {
            ok: false,
            stagedApplied: false,
            errorCode: "conflicts" as const,
            errorCount: live.conflicts.length,
            error: `${live.conflicts.length} unresolved merge conflict(s) remain. Resolve and stage them first.`,
          };
        }

        // Rebase 进行中：直接继续 rebase（禁止在 rebase 态自动暂存无关工作区改动）
        if (live.operation === "rebase") {
          await runGit(repo.root, ["rebase", "--continue"], {
            env: { GIT_EDITOR: "true" },
            timeoutMs: 30_000,
          });
          markRepoMutated(repo.root);
          return { ok: true, stagedApplied };
        }

        const hasHead = await hasHeadCommit(repo.root);
        if (input.amend && !hasHead) {
          return {
            ok: false,
            stagedApplied,
            errorCode: "no_commits_amend" as const,
            error: "Cannot amend: this repository has no commits yet.",
          };
        }

        const trimmedMsg = input.message.trim();
        if (!input.amend && !trimmedMsg) {
          return {
            ok: false,
            stagedApplied,
            errorCode: "empty_message" as const,
            error: "Please enter a commit message.",
          };
        }

        // Smart Commit 路径：若确认期间其他客户端已手动暂存了文件，拒绝顺带暂存其余未暂存文件
        if (input.stageAll && input.stageAllIfEmptyOnly && live.staged.length > 0) {
          return {
            ok: false,
            stagedApplied: false,
            errorCode: "staged_changed" as const,
            error: "Staged changes appeared before Smart Commit ran. Review staged files and retry.",
          };
        }

        // MERGE_HEAD 存在时禁止自动暂存无关工作区文件；即使所有冲突选 ours 导致 index 与 HEAD 一致，也允许生成双亲合并提交
        const isMergeCommit = live.operation === "merge";
        if (input.stageAll && !isMergeCommit) {
          const count = await stageAllSafeInQueue(repo);
          stagedApplied = count > 0;
        }

        const afterStage = stagedApplied ? await readRepoStatus(repo.root, repo.gitDir) : live;
        if (!input.amend && !isMergeCommit && afterStage.staged.length === 0) {
          return {
            ok: false,
            stagedApplied,
            errorCode: "no_staged" as const,
            error: "No staged changes to commit.",
          };
        }

        const commitArgs = ["-c", "user.useConfigOnly=true", "commit"];
        if (input.amend) commitArgs.push("--amend");
        if (trimmedMsg) {
          commitArgs.push("--message", trimmedMsg);
        } else {
          commitArgs.push("--no-edit");
        }

        await runGit(repo.root, commitArgs, { timeoutMs: 30_000 });
        markRepoMutated(repo.root);
        return { ok: true, stagedApplied };
      } catch (error) {
        markRepoMutated(repo.root);
        const rawMsg = error instanceof Error ? error.message : String(error);
        const missingIdentity = /no (name|email) was given and auto-detection is disabled/i.test(rawMsg);
        const friendly = missingIdentity
          ? 'Please configure Git "user.name" and "user.email" before committing.'
          : rawMsg;
        return {
          ok: false,
          stagedApplied,
          ...(missingIdentity ? { errorCode: "missing_identity" as const } : {}),
          error: friendly,
        };
      }
    },
    { waitTimeoutMs: LOCAL_WRITE_QUEUE_TIMEOUT_MS },
  );
}

/**
 * 清理过期的同步任务状态记录，避免长驻 Daemon 内存增长
 */
function pruneExpiredSyncJobs(): void {
  const now = Date.now();
  for (const [jobId, record] of syncJobs) {
    if (record.finishedAt !== null && now - record.finishedAt > SYNC_JOB_RETENTION_MS) {
      syncJobs.delete(jobId);
      if (syncJobByRequestId.get(record.requestId) === jobId) {
        syncJobByRequestId.delete(record.requestId);
      }
    }
  }
}

/**
 * 解析当前检出分支及其上游配置（含受限 fetch refspec 下的原始 branch.<name>.remote/merge 兜底）
 */
async function resolveBranchAndUpstream(repoRoot: string): Promise<{
  /** 当前短分支名 */
  branch: string;
  /** 远程名（如 origin） */
  remote: string | null;
  /** 上游分支名（不含 refs/heads/；若配置了非标准 refs/* 引用则为 null） */
  upstreamBranch: string | null;
  /** 原始上游引用名（仅在配置了非标准引用时用于报错） */
  rawMergeRef: string | null;
}> {
  const branch = (await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { accept: [1] })).trim();
  if (!branch) {
    throw new Error("Repository is in detached HEAD state. Switch to a local branch before syncing.");
  }
  const configured = await resolveConfiguredUpstream(repoRoot, branch);
  if (!configured) {
    return { branch, remote: null, upstreamBranch: null, rawMergeRef: null };
  }
  return {
    branch,
    remote: configured.remote,
    upstreamBranch: configured.branch,
    rawMergeRef: configured.rawMergeRef,
  };
}

/**
 * 远程同步执行附加参数（用于发布分支目标校验与防弹窗期间切分支误推）
 */
interface ExecuteSyncOptions {
  /** 指定的目标远程仓库名 */
  remote?: string;
  /** 期望操作的本地分支名 */
  expectedBranch?: string;
  /** 上游引用缺失时客户端展示的原目标远程分支名 */
  targetBranch?: string;
}

/**
 * 执行具体远程同步流程（支持 Fetch / Pull / Push / Sync / Publish，Sync 显式采用 --ff-only 拉取后再推送）
 */
async function executeSyncAction(
  repo: DiscoveredRepo,
  action: "fetch" | "pull" | "push" | "sync" | "publish",
  onPhase: (phase: string, detail: SyncPhaseDetail) => void,
  options: ExecuteSyncOptions = {},
): Promise<void> {
  if (action === "fetch") {
    onPhase("Fetching remote updates...", { code: "fetching" });
    await runGit(repo.root, ["fetch", "--prune"], { timeoutMs: REMOTE_TIMEOUT_MS });
    return;
  }

  const { branch, remote, upstreamBranch, rawMergeRef } = await resolveBranchAndUpstream(repo.root);
  if (options.expectedBranch && branch !== options.expectedBranch) {
    throw new Error(
      `Active branch changed from "${options.expectedBranch}" to "${branch}". Refresh and retry.`,
    );
  }

  if (action === "publish") {
    const hasHead = await hasHeadCommit(repo.root);
    if (!hasHead) {
      throw new Error("Cannot publish branch: this repository has no commits yet.");
    }
    const remotes = await listRepoRemotes(repo.root);
    if (remotes.length === 0) {
      throw new Error("No Git remote configured for this repository.");
    }

    let targetRemote: string;
    let remoteBranch: string;

    // 只要分支在 Git 配置中已绑定上游 remote，一律禁止落入「无上游」兜底分支，防止静默改绑到其他远端或同名分支
    if (remote) {
      if (!upstreamBranch && rawMergeRef) {
        throw new Error(
          `Branch "${branch}" is configured with non-branch upstream ref "${rawMergeRef}" on "${remote}". Push manually from terminal to avoid overwriting upstream config.`,
        );
      }
      if (!remotes.includes(remote)) {
        throw new Error(
          `Branch "${branch}" tracks missing remote "${remote}". Update or unset its upstream configuration before publishing.`,
        );
      }
      if (!upstreamBranch) {
        throw new Error(
          `Branch "${branch}" has incomplete upstream configuration on "${remote}". Update or unset its upstream configuration before publishing.`,
        );
      }
      // 保留原有上游绑定关系（尤其是本地跟踪引用缺失且本地/远端分支异名时，绝不静默改绑为同名分支）
      if (options.remote && options.remote !== remote) {
        throw new Error(
          `Upstream remote for branch "${branch}" changed to "${remote}". Refresh and retry.`,
        );
      }
      if (options.targetBranch && options.targetBranch !== upstreamBranch) {
        throw new Error(
          `Upstream target branch for "${branch}" changed to "${upstreamBranch}". Refresh and retry.`,
        );
      }
      targetRemote = remote;
      remoteBranch = upstreamBranch;
    } else {
      if (options.targetBranch && options.targetBranch !== branch) {
        throw new Error(
          `Upstream configuration for branch "${branch}" changed. Refresh and retry.`,
        );
      }
      if (options.remote) {
        if (!remotes.includes(options.remote)) {
          throw new Error(`Git remote "${options.remote}" does not exist.`);
        }
        targetRemote = options.remote;
      } else if (remotes.length === 1) {
        targetRemote = remotes[0];
      } else {
        throw new Error(
          `Multiple Git remotes exist (${remotes.join(", ")}). Please select a target remote to publish.`,
        );
      }
      remoteBranch = branch;
    }

    onPhase(`Publishing ${branch} to ${targetRemote}/${remoteBranch}...`, {
      code: "publishing",
      remote: targetRemote,
      branch: remoteBranch,
    });
    await runGit(
      repo.root,
      ["push", "--set-upstream", "--", targetRemote, `refs/heads/${branch}:refs/heads/${remoteBranch}`],
      { timeoutMs: REMOTE_TIMEOUT_MS },
    );
    return;
  }

  if (!remote || !upstreamBranch) {
    throw new Error(`Branch "${branch}" has no upstream branch configured for ${action}.`);
  }

  if (action === "pull") {
    onPhase(`Pulling (fast-forward only): ${remote}/${upstreamBranch}...`, {
      code: "pulling",
      remote,
      branch: upstreamBranch,
    });
    await runGit(repo.root, ["pull", "--ff-only", "--tags", "--", remote, upstreamBranch], {
      timeoutMs: REMOTE_TIMEOUT_MS,
    });
    return;
  }

  if (action === "push") {
    onPhase(`Pushing to ${remote}/${upstreamBranch}...`, {
      code: "pushing",
      remote,
      branch: upstreamBranch,
    });
    await runGit(repo.root, ["push", "--", remote, `refs/heads/${branch}:refs/heads/${upstreamBranch}`], {
      timeoutMs: REMOTE_TIMEOUT_MS,
    });
    return;
  }

  // sync：先 fast-forward-only 拉取，拉取成功后再按需推送
  onPhase(`Pulling (ff-only): ${remote}/${upstreamBranch}...`, {
    code: "sync_pulling",
    remote,
    branch: upstreamBranch,
  });
  await runGit(repo.root, ["pull", "--ff-only", "--tags", "--", remote, upstreamBranch], {
    timeoutMs: REMOTE_TIMEOUT_MS,
  });

  const aheadText = (await runGit(repo.root, ["rev-list", "--count", "@{upstream}..HEAD"], { accept: [1] })).trim();
  const aheadCount = Number(aheadText) || 0;
  if (aheadCount > 0) {
    onPhase(`Pushing ${aheadCount} commit(s) to ${remote}/${upstreamBranch}...`, {
      code: "sync_pushing",
      remote,
      branch: upstreamBranch,
      count: aheadCount,
    });
    await runGit(repo.root, ["push", "--", remote, `refs/heads/${branch}:refs/heads/${upstreamBranch}`], {
      timeoutMs: REMOTE_TIMEOUT_MS,
    });
  }
}

/**
 * 处理 git.sync-start RPC：在首次 await 前同步登记幂等占位记录，防止同 requestId 并发双发
 */
export async function handleSyncStart(
  input: RpcInput<typeof syncStartRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof syncStartRpc>> {
  pruneExpiredSyncJobs();

  const existingId = syncJobByRequestId.get(input.requestId);
  if (existingId) {
    const existing = syncJobs.get(existingId);
    if (existing) {
      return {
        jobId: existing.jobId,
        status: existing.status,
        phase: existing.phase,
        phaseDetail: existing.phaseDetail,
        error: existing.error,
      };
    }
  }

  // 在任何 await 之前同步写入任务记录，彻底消除并发同 requestId 竞态
  const jobId = randomUUID();
  const record: SyncJobRecord = {
    jobId,
    requestId: input.requestId,
    status: "queued",
    phase: "Queued...",
    phaseDetail: { code: "queued" },
    error: null,
    createdAt: Date.now(),
    finishedAt: null,
  };
  syncJobs.set(jobId, record);
  syncJobByRequestId.set(input.requestId, jobId);

  let repo: DiscoveredRepo;
  try {
    const resolved = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
    repo = resolved.repo;
  } catch (error) {
    record.status = "failed";
    record.phase = "Repository resolution failed";
    record.phaseDetail = { code: "resolve_failed" };
    record.error = error instanceof Error ? error.message : String(error);
    record.finishedAt = Date.now();
    return {
      jobId: record.jobId,
      status: record.status,
      phase: record.phase,
      phaseDetail: record.phaseDetail,
      error: record.error,
    };
  }

  // 后台异步进入仓库写锁执行，不阻塞本次 RPC 响应
  void enqueueGitWrite(repo.commonDir, async () => {
    record.status = "running";
    try {
      await executeSyncAction(
        repo,
        input.action,
        (phase, detail) => {
          record.phase = phase;
          record.phaseDetail = detail;
        },
        {
          remote: input.remote,
          expectedBranch: input.expectedBranch,
          targetBranch: input.targetBranch,
        },
      );
      record.status = "succeeded";
      record.phase = "Completed";
      record.phaseDetail = { code: "completed" };
    } catch (error) {
      record.status = "failed";
      record.phase = "Failed";
      record.phaseDetail = { code: "failed" };
      record.error = error instanceof Error ? error.message : String(error);
    } finally {
      record.finishedAt = Date.now();
      markRepoMutated(repo.root);
    }
  });

  return {
    jobId: record.jobId,
    status: record.status,
    phase: record.phase,
    phaseDetail: record.phaseDetail,
    error: record.error,
  };
}

/**
 * 处理 git.sync-status RPC：查询异步远程同步任务当前进度与结果
 */
export async function handleSyncStatus(
  input: RpcInput<typeof syncStatusRpc>,
): Promise<RpcOutput<typeof syncStatusRpc>> {
  pruneExpiredSyncJobs();
  const record = syncJobs.get(input.jobId);
  if (!record) {
    return {
      jobId: input.jobId,
      status: "failed",
      phase: null,
      phaseDetail: null,
      error: "Sync job expired or not found. Refresh to check the latest repository state.",
      finishedAt: Date.now(),
    };
  }
  return {
    jobId: record.jobId,
    status: record.status,
    phase: record.phase,
    phaseDetail: record.phaseDetail,
    error: record.error,
    finishedAt: record.finishedAt,
  };
}

/**
 * 清空同步任务表（插件停止时调用）
 */
export function clearSyncJobs(): void {
  syncJobs.clear();
  syncJobByRequestId.clear();
}
