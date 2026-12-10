import { accessSync, constants } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { openVscodeRpc } from "../../shared/contracts";
import { resolveTargetFileLocation } from "../file/read";

/** macOS 桌面应用常见 VS Code CLI 兜底路径列表 */
const MAC_VSCODE_FALLBACK_PATHS = [
  "/usr/local/bin/code",
  "/opt/homebrew/bin/code",
  "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
];

/** Linux 常见 VS Code CLI 兜底路径列表 */
const LINUX_VSCODE_FALLBACK_PATHS = [
  "/usr/bin/code",
  "/usr/local/bin/code",
  "/snap/bin/code",
];

/** 匹配文件名中可能干扰 VS Code --goto 行号解析器的 ":数字" 片段 */
const COLON_NUMBER_SEGMENT = /:\d+/;

/**
 * 探测到的 VS Code CLI 可执行文件信息
 */
interface ResolvedVscodeCli {
  /** VS Code CLI 可执行文件或批处理路径（Windows 为 code.cmd，macOS/Linux 为 code） */
  bin: string;
}

/**
 * 解析 Windows 常见 VS Code CLI（bin/code.cmd）候选安装路径
 * 注意：Windows 严禁直接启动 GUI 进程 Code.exe，否则继承 Paseo Daemon 的 ELECTRON_RUN_AS_NODE=1 会将目标文件当作 Node 脚本执行且引发冷启动超时。
 */
function getWindowsVscodeCliCandidates(): string[] {
  /** Windows 常见安装路径候选列表 */
  const candidates: string[] = [];
  /** 当前用户本地应用数据目录 */
  const localAppData = process.env.LOCALAPPDATA;
  /** 64 位 Program Files 目录 */
  const programFiles = process.env.ProgramFiles;
  /** 32 位 Program Files (x86) 目录 */
  const programFilesX86 = process.env["ProgramFiles(x86)"];
  if (localAppData) {
    candidates.push(join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"));
  }
  if (programFiles) {
    candidates.push(join(programFiles, "Microsoft VS Code", "bin", "code.cmd"));
  }
  if (programFilesX86) {
    candidates.push(join(programFilesX86, "Microsoft VS Code", "bin", "code.cmd"));
  }
  return candidates;
}

/**
 * 检查目标路径是否存在且可执行（Windows 检查可读存在性，POSIX 检查可执行权限 X_OK）
 */
function isRunnableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 构造清理过 Electron Node 标志的子进程环境变量，防止 VS Code CLI 继承 ELECTRON_RUN_AS_NODE
 */
function buildCleanVscodeEnv(): NodeJS.ProcessEnv {
  /** 剔除 ELECTRON_RUN_AS_NODE 后的子进程环境变量副本 */
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  return cleanEnv;
}

/**
 * 按优先级收集所有可用的 VS Code CLI 候选列表（兼顾多版本安装与损坏 shim 顺延回退）
 */
async function resolveVscodeCliCandidates(): Promise<ResolvedVscodeCli[]> {
  /** 已去重且确认存在可执行的候选列表 */
  const candidates: ResolvedVscodeCli[] = [];
  /** 用于跨 PATH 与兜底目录去重的路径集合（Windows 忽略大小写） */
  const seen = new Set<string>();
  const addCandidate = (candidatePath: string) => {
    const dedupeKey = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
    if (seen.has(dedupeKey)) return;
    if (isRunnableFile(candidatePath)) {
      seen.add(dedupeKey);
      candidates.push({ bin: candidatePath });
    }
  };

  if (process.platform === "win32") {
    try {
      const { stdout } = await execCommand("where", ["code.cmd"], { timeout: 3_000 });
      /** where 输出按行拆分后的非空候选列表 */
      const hits = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const hit of hits) {
        addCandidate(hit);
      }
    } catch {
      // PATH 中未找到时继续收集常见安装目录
    }

    for (const fallback of getWindowsVscodeCliCandidates()) {
      addCandidate(fallback);
    }

    if (candidates.length === 0) {
      throw new Error(
        'VS Code CLI "code.cmd" was not found. Install VS Code and ensure "code" is added to PATH.',
      );
    }
    return candidates;
  }

  // macOS 与 Linux：先从 PATH 中用 which 探测，再附加平台常见绝对路径兜底
  try {
    const { stdout } = await execCommand("which", ["code"], { timeout: 3_000 });
    /** which 输出按行拆分后的候选列表 */
    const hits = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const hit of hits) {
      addCandidate(hit);
    }
  } catch {
    // 忽略 PATH 缺失，继续按常见绝对路径兜底
  }

  /** 当前 POSIX 平台的绝对路径兜底列表 */
  const fallbacks =
    process.platform === "darwin" ? MAC_VSCODE_FALLBACK_PATHS : LINUX_VSCODE_FALLBACK_PATHS;
  for (const fallback of fallbacks) {
    addCandidate(fallback);
  }

  if (candidates.length === 0) {
    throw new Error(
      'VS Code CLI "code" was not found. Run "Shell Command: Install \'code\' command in PATH" in VS Code and retry.',
    );
  }
  return candidates;
}

/**
 * 依次尝试通过 Paseo 跨平台进程助手调用 VS Code CLI，首个损坏 shim 失败时自动顺延尝试下一个可用安装
 */
async function launchVscodeCli(candidates: readonly ResolvedVscodeCli[], args: string[]): Promise<void> {
  /** 剔除 ELECTRON_RUN_AS_NODE 后的统一环境变量 */
  const cleanEnv = buildCleanVscodeEnv();
  /** 记录最后一次启动失败的异常 */
  let lastError: unknown = null;

  for (const candidate of candidates) {
    try {
      await execCommand(candidate.bin, args, {
        env: cleanEnv,
        timeout: 15_000,
      });
      return;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to launch VS Code CLI: ${String(lastError)}`);
}

/**
 * 判断路径（忽略 Windows 盘符前缀后）是否含可能干扰 --goto 行号解析的 ":数字" 片段
 */
export function hasAmbiguousGotoColon(absPath: string): boolean {
  const withoutDrive = absPath.replace(/^[a-zA-Z]:/, "");
  return COLON_NUMBER_SEGMENT.test(withoutDrive);
}

/**
 * 处理 editor.open-vscode RPC：跨平台在 VS Code 中精准打开文件与指定行号
 */
export async function handleOpenVscode(
  input: RpcInput<typeof openVscodeRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof openVscodeRpc>> {
  const target = await resolveTargetFileLocation(context.paseo, input);
  if (!target.exists) {
    throw new Error(`File does not exist in working tree: ${target.workspaceRelativePath}`);
  }
  try {
    await stat(target.absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Symlink target does not exist: ${target.workspaceRelativePath}`);
    }
    throw err;
  }

  const candidates = await resolveVscodeCliCandidates();
  const hasLine = typeof input.line === "number" && Number.isInteger(input.line) && input.line >= 1;
  const hasColumn = typeof input.column === "number" && Number.isInteger(input.column) && input.column >= 1;

  // 若路径主体含 ":数字"（如 foo:10.ts），VS Code 的 --goto 解析器会误判行号，自动降级为直接打开文件
  if (hasLine && !hasAmbiguousGotoColon(target.absPath)) {
    const gotoTarget = hasColumn
      ? `${target.absPath}:${input.line}:${input.column}`
      : `${target.absPath}:${input.line}`;
    await launchVscodeCli(candidates, ["--goto", gotoTarget]);
    return { ok: true, usedGoto: true };
  }

  await launchVscodeCli(candidates, ["--", target.absPath]);
  if (hasLine) {
    return {
      ok: true,
      usedGoto: false,
      warningCode: "colon_in_path",
      warning: "File path contains ':number', opened without line jump.",
    };
  }
  return { ok: true, usedGoto: false };
}
