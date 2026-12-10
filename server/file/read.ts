import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { fileReadRpc } from "../../shared/contracts";
import { detectLanguage, normalizeTextLines } from "../../shared/highlightCodec";
import { assertPathWithinRoot, formatWorkspaceRelativePath, toPosixPath } from "../git/repos";
import { resolveTrustedRepo, resolveWorkspaceDir } from "../git/workspace";
import { registerHighlightSource } from "../highlight/shiki";

/** 预览支持的最大文件字节数（2MB） */
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

/**
 * 判断字节缓冲区是否为二进制文件
 */
function isBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8_000);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * 将请求参数解析为受信任的绝对文件路径与工作区相对路径
 */
export async function resolveTargetFileLocation(
  paseo: PluginHandlerContext["paseo"],
  input: {
    workspaceId: string;
    workspaceRelativePath?: string;
    repoId?: string;
    repoRelativePath?: string;
    filePath?: string;
  },
): Promise<{
  /** 目标文件绝对路径 */
  absPath: string;
  /** 相对于工作区根目录的 POSIX 路径 */
  workspaceRelativePath: string;
  /** 文件是否存在 */
  exists: boolean;
}> {
  if (input.repoId && input.repoRelativePath) {
    const { workspaceDir, repo } = await resolveTrustedRepo(paseo, input.workspaceId, input.repoId);
    const checked = await assertPathWithinRoot(repo.root, input.repoRelativePath, { allowNonExistent: true });
    return {
      absPath: checked.absPath,
      workspaceRelativePath: formatWorkspaceRelativePath(workspaceDir, repo, checked.normalizedRel),
      exists: checked.exists,
    };
  }

  const workspaceDir = await resolveWorkspaceDir(paseo, input.workspaceId);
  let relCandidate = input.workspaceRelativePath;
  if (!relCandidate && input.filePath) {
    relCandidate = isAbsolute(input.filePath)
      ? toPosixPath(relative(workspaceDir, input.filePath))
      : input.filePath;
  }
  if (!relCandidate) {
    throw new Error("Missing file path parameter.");
  }

  const checked = await assertPathWithinRoot(workspaceDir, relCandidate, { allowNonExistent: true });
  return {
    absPath: checked.absPath,
    workspaceRelativePath: checked.normalizedRel,
    exists: checked.exists,
  };
}

/**
 * 处理 file.read RPC：安全读取文本文件并登记 Shiki 异步高亮源
 */
export async function handleFileRead(
  input: RpcInput<typeof fileReadRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof fileReadRpc>> {
  const target = await resolveTargetFileLocation(context.paseo, input);
  const fileName = basename(target.absPath);
  const lang = detectLanguage(target.workspaceRelativePath);

  if (!target.exists) {
    return {
      kind: "missing",
      workspaceRelativePath: target.workspaceRelativePath,
      fileName,
      lang,
      snapshotId: "missing",
      lines: [],
      tokenKey: null,
      sizeBytes: 0,
      reasonCode: "missing",
      reason: "File does not exist or has been deleted.",
    };
  }

  let info;
  try {
    info = await stat(target.absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        kind: "missing",
        workspaceRelativePath: target.workspaceRelativePath,
        fileName,
        lang,
        snapshotId: "dangling",
        lines: [],
        tokenKey: null,
        sizeBytes: 0,
        reasonCode: "dangling",
        reason: "File or symlink target does not exist.",
      };
    }
    throw err;
  }
  if (!info.isFile()) {
    return {
      kind: "missing",
      workspaceRelativePath: target.workspaceRelativePath,
      fileName,
      lang,
      snapshotId: "not-file",
      lines: [],
      tokenKey: null,
      sizeBytes: 0,
      reasonCode: "not_file",
      reason: "Target path is not a regular file.",
    };
  }

  if (info.size > MAX_PREVIEW_BYTES) {
    return {
      kind: "too_large",
      workspaceRelativePath: target.workspaceRelativePath,
      fileName,
      lang,
      snapshotId: `big:${info.size}:${info.mtimeMs}`,
      lines: [],
      tokenKey: null,
      sizeBytes: info.size,
      reasonCode: "too_large",
      reason: `File is too large (${(info.size / 1024 / 1024).toFixed(2)} MB, limit 2 MB). Open the file directly instead.`,
    };
  }

  const buf = await readFile(target.absPath);
  if (isBinary(buf)) {
    return {
      kind: "binary",
      workspaceRelativePath: target.workspaceRelativePath,
      fileName,
      lang,
      snapshotId: `bin:${info.size}:${info.mtimeMs}`,
      lines: [],
      tokenKey: null,
      sizeBytes: info.size,
      reasonCode: "binary",
      reason: "Binary files cannot be previewed as syntax-highlighted text.",
    };
  }

  const rawText = buf.toString("utf8");
  const normalized = normalizeTextLines(rawText);
  const snapshotId = createHash("sha1").update(buf).digest("hex").slice(0, 16);
  const tokenKey = registerHighlightSource(normalized.text, normalized.lines, normalized.lineStarts, lang);

  return {
    kind: "text",
    workspaceRelativePath: target.workspaceRelativePath,
    fileName,
    lang,
    snapshotId,
    lines: normalized.lines,
    tokenKey,
    sizeBytes: info.size,
  };
}
