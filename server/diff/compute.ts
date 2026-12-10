import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { DefaultLinesDiffComputer } from "vscode-diff";
import type { DiffGroup, LineChange, diffLoadRpc } from "../../shared/contracts";
import { detectLanguage, normalizeTextLines } from "../../shared/highlightCodec";
import { GIT_ENV, runGit } from "../git/exec";
import { assertPathWithinRoot, formatWorkspaceRelativePath, type DiscoveredRepo } from "../git/repos";
import { resolveTrustedRepo } from "../git/workspace";
import { registerHighlightSource } from "../highlight/shiki";

const execFileAsync = promisify(execFile);

/** 参与文本 Diff 的单侧最大字节数（2MB） */
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/**
 * vscode-diff 默认计算选项：
 * - ignoreTrimWhitespace 设为 false，保证 Makefile/Python/YAML 等纯缩进变更如实呈现，绝不消失
 * - maxComputationTimeMs 设 5 秒防极端文件卡死
 */
const DIFF_OPTIONS = {
  ignoreTrimWhitespace: false,
  maxComputationTimeMs: 5_000,
  computeMoves: false,
};

/**
 * 读取到的单侧内容抽象结果
 */
type SideReadResult =
  | { kind: "missing" }
  | { kind: "binary"; versionRef: string }
  | { kind: "too_large"; sizeBytes: number; versionRef: string }
  | { kind: "text"; content: string; hash: string; versionRef: string };

/**
 * 判断字节缓冲区是否为二进制内容（与 Git 保持一致：检测前 8000 字节是否含 NUL）
 */
function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8_000);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * 读取工作树中的文件内容（符号链接读取链接目标字符串本身，对齐 Git 符号链接 blob 语义）
 */
async function readWorktreeSide(repo: DiscoveredRepo, relPath: string): Promise<SideReadResult> {
  const checked = await assertPathWithinRoot(repo.root, relPath, {
    allowNonExistent: true,
    allowSymlinkTargetOutside: true,
  });
  if (!checked.exists) {
    return { kind: "missing" };
  }
  const info = await lstat(checked.absPath);
  // 符号链接（含悬空链接）：读取其链接目标文本本身，与 Git 索引中保存的 symlink blob 一致
  if (info.isSymbolicLink()) {
    const linkTarget = await readlink(checked.absPath);
    const hash = createHash("sha1").update(`symlink:${linkTarget}`).digest("hex").slice(0, 12);
    return { kind: "text", content: linkTarget, hash, versionRef: `working-tree@${hash}` };
  }
  if (!info.isFile()) {
    return { kind: "missing" };
  }
  if (info.size > MAX_DIFF_BYTES) {
    return { kind: "too_large", sizeBytes: info.size, versionRef: "working-tree" };
  }
  const buf = await readFile(checked.absPath);
  if (isBinaryBuffer(buf)) {
    return { kind: "binary", versionRef: "working-tree" };
  }
  const content = buf.toString("utf8");
  const hash = createHash("sha1").update(buf).digest("hex").slice(0, 12);
  return { kind: "text", content, hash, versionRef: `working-tree@${hash}` };
}

/**
 * 读取 Git 对象原始字节（显式区分 HEAD 与索引 stage，防止 "0:file.txt" 类文件名被误解析）
 */
async function readGitBlobSide(
  repoRoot: string,
  spec: string,
  versionRefOverride: string | null,
  fallbackPrefix: string,
): Promise<SideReadResult> {
  let blobOid = "";
  try {
    const revOut = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", spec], { accept: [1] });
    blobOid = revOut.trim();
  } catch {
    return { kind: "missing" };
  }
  if (!blobOid) {
    return { kind: "missing" };
  }

  const typeOut = (await runGit(repoRoot, ["cat-file", "-t", blobOid], { accept: [1] })).trim();
  if (typeOut !== "blob") {
    return { kind: "missing" };
  }
  const sizeOut = (await runGit(repoRoot, ["cat-file", "-s", blobOid], { accept: [1] })).trim();
  const sizeBytes = Number(sizeOut) || 0;
  const shortBlob = blobOid.slice(0, 7);
  const versionRef = versionRefOverride ?? `${fallbackPrefix} ${shortBlob}`;

  if (sizeBytes > MAX_DIFF_BYTES) {
    return { kind: "too_large", sizeBytes, versionRef };
  }

  const { stdout } = await execFileAsync("git", ["cat-file", "blob", blobOid], {
    cwd: repoRoot,
    env: GIT_ENV,
    encoding: "buffer",
    maxBuffer: MAX_DIFF_BYTES + 1024 * 64,
    timeout: 15_000,
    windowsHide: true,
  });
  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  if (isBinaryBuffer(buf)) {
    return { kind: "binary", versionRef };
  }
  const content = buf.toString("utf8");
  return { kind: "text", content, hash: shortBlob, versionRef };
}

/**
 * 检查目标在索引或 HEAD 中是否为 160000 子模块条目，并按 group 输出准确摘要（支持 staged 与已删除子模块）
 */
async function checkSubmoduleSummary(
  repoRoot: string,
  relPath: string,
  fromPath: string | undefined,
  group: DiffGroup,
): Promise<string | null> {
  const paths = fromPath && fromPath !== relPath ? [fromPath, relPath] : [relPath];
  const [stageOut, headOut] = await Promise.all([
    runGit(repoRoot, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths], { accept: [1] }),
    group === "staged"
      ? runGit(repoRoot, ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", ...paths], {
          accept: [1, 128],
        }).catch(() => "")
      : Promise.resolve(""),
  ]);

  const isSubmodule = `${stageOut}\0${headOut}`
    .split("\0")
    .some((entry) => entry.startsWith("160000 "));
  if (!isSubmodule) {
    return null;
  }

  const diffArgs =
    group === "staged"
      ? ["--literal-pathspecs", "diff", "--cached", "--submodule=short", "--", ...paths]
      : ["--literal-pathspecs", "diff", "--submodule=short", "--", ...paths];
  const diffOut = await runGit(repoRoot, diffArgs, { accept: [1] });
  return (
    diffOut.trim() ||
    `Git submodule entry (${group === "staged" ? "Staged" : "Working Tree"}): ${relPath}`
  );
}

/**
 * 查询当前 HEAD 提交短哈希（无初始提交返回 null）
 */
async function getShortHead(repoRoot: string): Promise<string | null> {
  const out = (await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "--short", "HEAD"], { accept: [1] })).trim();
  return out || null;
}

/**
 * 将 vscode-diff 的 LineRangeMapping 转换为共享契约格式
 */
function convertChanges(
  rawChanges: ReturnType<DefaultLinesDiffComputer["computeDiff"]>["changes"],
): LineChange[] {
  return rawChanges.map((change) => ({
    original: [change.original.startLineNumber, change.original.endLineNumberExclusive],
    modified: [change.modified.startLineNumber, change.modified.endLineNumberExclusive],
    inner: (change.innerChanges ?? []).map((inner) => ({
      original: [
        inner.originalRange.startLineNumber,
        inner.originalRange.startColumn,
        inner.originalRange.endLineNumber,
        inner.originalRange.endColumn,
      ],
      modified: [
        inner.modifiedRange.startLineNumber,
        inner.modifiedRange.startColumn,
        inner.modifiedRange.endLineNumber,
        inner.modifiedRange.endColumn,
      ],
    })),
  }));
}

/**
 * 确定目标分组两侧读取来源与展示标签
 * 注意：索引读取统一使用显式 stage 0 语法 `:0:${path}`，避免 "0:foo.txt" 类文件名被误解析。
 */
async function loadSidesForGroup(
  repo: DiscoveredRepo,
  path: string,
  from: string | undefined,
  group: DiffGroup,
): Promise<{
  left: SideReadResult;
  right: SideReadResult;
  leftLabel: string;
  rightLabel: string;
  isRightWorktree: boolean;
  isConflict: boolean;
}> {
  const oldPath = from ?? path;
  if (group === "staged") {
    const shortHead = await getShortHead(repo.root);
    const [left, right] = await Promise.all([
      shortHead
        ? readGitBlobSide(repo.root, `HEAD:${oldPath}`, `HEAD ${shortHead}`, "HEAD")
        : Promise.resolve<SideReadResult>({ kind: "missing" }),
      readGitBlobSide(repo.root, `:0:${path}`, null, "index"),
    ]);
    return {
      left,
      right,
      leftLabel: shortHead ? `HEAD (${shortHead})` : "Empty",
      rightLabel: right.kind === "missing" ? "Deleted (Index)" : "Index (Staged)",
      isRightWorktree: false,
      isConflict: false,
    };
  }

  if (group === "conflicts") {
    // 合并冲突场景：优先展示 stage 2 (ours) 或 stage 1 (base) 与当前带冲突标记的工作树对比
    let left = await readGitBlobSide(repo.root, `:2:${path}`, null, "stage-2(ours)");
    let leftLabel = "Ours (stage 2)";
    if (left.kind === "missing") {
      left = await readGitBlobSide(repo.root, `:1:${path}`, null, "stage-1(base)");
      leftLabel = "Base (stage 1)";
    }
    const right = await readWorktreeSide(repo, path);
    return {
      left,
      right,
      leftLabel: left.kind === "missing" ? "Empty" : leftLabel,
      rightLabel: right.kind === "missing" ? "Deleted" : "Working Tree (Conflict)",
      isRightWorktree: right.kind !== "missing",
      isConflict: true,
    };
  }

  // group === "changes"：比较暂存区（显式 stage 0）与工作树
  const [left, right] = await Promise.all([
    readGitBlobSide(repo.root, `:0:${oldPath}`, null, "index"),
    readWorktreeSide(repo, path),
  ]);
  return {
    left,
    right,
    leftLabel: left.kind === "missing" ? "Untracked" : "Index",
    rightLabel: right.kind === "missing" ? "Deleted" : "Working Tree",
    isRightWorktree: right.kind !== "missing",
    isConflict: false,
  };
}

/**
 * 处理 diff.load RPC：阶段一快速返回全文行与词级差异（不阻塞等待 Shiki 高亮）
 */
export async function handleDiffLoad(
  input: RpcInput<typeof diffLoadRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof diffLoadRpc>> {
  const { workspaceDir, repo } = await resolveTrustedRepo(context.paseo, input.workspaceId, input.repoId);
  const checkedPath = await assertPathWithinRoot(repo.root, input.path, {
    allowNonExistent: true,
    allowSymlinkTargetOutside: true,
  });
  const checkedFrom = input.from
    ? await assertPathWithinRoot(repo.root, input.from, {
        allowNonExistent: true,
        allowSymlinkTargetOutside: true,
      })
    : null;

  const normPath = checkedPath.normalizedRel;
  const normFrom = checkedFrom?.normalizedRel;
  const workspaceRelativePath = formatWorkspaceRelativePath(workspaceDir, repo, normPath);
  const leftWorkspaceRelativePath = formatWorkspaceRelativePath(workspaceDir, repo, normFrom ?? normPath);

  // 子模块条目单独返回准确摘要（含 staged 与已删除子模块）
  const submoduleSummary = await checkSubmoduleSummary(repo.root, normPath, normFrom, input.group);
  if (submoduleSummary !== null) {
    const snapshotId = createHash("sha1")
      .update(`sub:${input.group}:${normPath}:${submoduleSummary}`)
      .digest("hex")
      .slice(0, 16);
    return {
      kind: "submodule",
      summary: submoduleSummary,
      snapshotId,
      workspaceRelativePath,
    };
  }

  const { left, right, leftLabel, rightLabel, isRightWorktree, isConflict } = await loadSidesForGroup(
    repo,
    normPath,
    normFrom,
    input.group,
  );
  const worktreeExists = checkedPath.exists;

  if (left.kind === "binary" || right.kind === "binary") {
    const snapshotId = createHash("sha1")
      .update(
        `bin:${input.group}:${normPath}:${left.kind === "binary" ? left.versionRef : ""}:${right.kind === "binary" ? right.versionRef : ""}`,
      )
      .digest("hex")
      .slice(0, 16);
    return {
      kind: "binary",
      reason: "Binary file or unsupported encoding; text diff is unavailable.",
      snapshotId,
      workspaceRelativePath,
      worktreeExists,
    };
  }

  if (left.kind === "too_large" || right.kind === "too_large") {
    const sizeBytes =
      left.kind === "too_large"
        ? left.sizeBytes
        : right.kind === "too_large"
          ? right.sizeBytes
          : MAX_DIFF_BYTES;
    const snapshotId = createHash("sha1")
      .update(`big:${input.group}:${normPath}:${sizeBytes}`)
      .digest("hex")
      .slice(0, 16);
    return {
      kind: "too_large",
      reason: `File is too large (${(sizeBytes / 1024 / 1024).toFixed(2)} MB, limit 2 MB). Text diff skipped; open the file directly instead.`,
      sizeBytes,
      snapshotId,
      workspaceRelativePath,
      worktreeExists,
    };
  }

  if (left.kind === "missing" && right.kind === "missing") {
    return {
      kind: "empty",
      reasonCode: "missing",
      reason: "This file no longer exists in the selected diff group.",
      snapshotId: createHash("sha1").update(`empty:${input.group}:${normPath}`).digest("hex").slice(0, 16),
      workspaceRelativePath,
      worktreeExists,
    };
  }

  const leftTextRaw = left.kind === "text" ? left.content : "";
  const rightTextRaw = right.kind === "text" ? right.content : "";
  const leftHash = left.kind === "text" ? left.hash : "missing";
  const rightHash = right.kind === "text" ? right.hash : "missing";

  const snapshotId = createHash("sha1")
    .update(`${input.group}:${normPath}:${leftHash}:${rightHash}`)
    .digest("hex")
    .slice(0, 16);

  const isRename = Boolean(normFrom && normFrom !== normPath);
  if (!isConflict && !isRename && left.kind === "text" && right.kind === "text" && leftTextRaw === rightTextRaw) {
    return {
      kind: "empty",
      reasonCode: "identical",
      reason: "Both sides are identical (changes may have just been staged or reverted).",
      snapshotId,
      workspaceRelativePath,
      worktreeExists,
    };
  }

  const lang = detectLanguage(normPath);
  const origNorm = left.kind === "text" ? normalizeTextLines(leftTextRaw) : { text: "", lines: [], lineStarts: [] };
  const modNorm = right.kind === "text" ? normalizeTextLines(rightTextRaw) : { text: "", lines: [], lineStarts: [] };

  let changes: LineChange[];
  let hitTimeout = false;
  if (left.kind === "missing") {
    changes = modNorm.lines.length > 0 ? [{ original: [1, 1], modified: [1, modNorm.lines.length + 1], inner: [] }] : [];
  } else if (right.kind === "missing") {
    changes = origNorm.lines.length > 0 ? [{ original: [1, origNorm.lines.length + 1], modified: [1, 1], inner: [] }] : [];
  } else {
    const diffResult = new DefaultLinesDiffComputer().computeDiff(origNorm.lines, modNorm.lines, DIFF_OPTIONS);
    changes = convertChanges(diffResult.changes);
    hitTimeout = diffResult.hitTimeout;
  }

  const originalHighlightKey =
    left.kind === "text" ? registerHighlightSource(origNorm.text, origNorm.lines, origNorm.lineStarts, lang) : null;
  const modifiedHighlightKey =
    right.kind === "text" ? registerHighlightSource(modNorm.text, modNorm.lines, modNorm.lineStarts, lang) : null;

  return {
    kind: "diff",
    snapshotId,
    lang,
    workspaceRelativePath,
    leftWorkspaceRelativePath,
    leftLabel,
    rightLabel,
    leftVersionRef: left.kind === "text" ? left.versionRef : "empty",
    rightVersionRef: right.kind === "text" ? right.versionRef : "deleted",
    worktreeExists,
    isRightWorktree,
    isConflict,
    originalLines: origNorm.lines,
    modifiedLines: modNorm.lines,
    changes,
    hitTimeout,
    highlightKeys: {
      original: originalHighlightKey,
      modified: modifiedHighlightKey,
    },
  };
}
