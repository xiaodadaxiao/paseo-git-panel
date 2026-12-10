import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Git 子进程公共环境变量：
 * - GIT_TERMINAL_PROMPT=0：禁止阻塞等待交互式凭据输入
 * - GIT_OPTIONAL_LOCKS=0：只读状态查询不获取 index 锁，避免与 Agent 的 Git 操作冲突
 */
export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};

/** 单次 Git 命令行参数最大字符数（Windows CreateProcessW 上限约 32KB，保守取 12KB；POSIX 取 28KB） */
const MAX_CLI_ARG_LENGTH = process.platform === "win32" ? 12_000 : 28_000;

/** 默认 Git 命令执行超时（毫秒） */
const DEFAULT_GIT_TIMEOUT_MS = 20_000;

/** Git 命令最大输出缓存（64MB，避免单次大输出 OOM） */
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Git 命令执行选项
 */
export interface GitRunOptions {
  /** 视为正常结果而非错误的退出码列表 */
  accept?: number[];
  /** 超时时间（毫秒） */
  timeoutMs?: number;
  /** 额外覆盖的环境变量 */
  env?: Record<string, string>;
  /** 最大输出缓冲区字节数 */
  maxBuffer?: number;
}

/**
 * 在指定目录执行 Git 命令并返回 stdout
 */
export async function runGit(cwd: string, args: string[], options: GitRunOptions = {}): Promise<string> {
  const {
    accept = [],
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    env,
    maxBuffer = DEFAULT_MAX_BUFFER,
  } = options;
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: env ? { ...GIT_ENV, ...env } : GIT_ENV,
      timeout: timeoutMs,
      maxBuffer,
      encoding: "utf8",
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    const err = error as {
      code?: unknown;
      killed?: boolean;
      signal?: string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    if (err.killed && err.signal === "SIGTERM") {
      throw new Error(`Git command timed out (>${Math.round(timeoutMs / 1000)}s): git ${args[0] ?? ""}`, {
        cause: error,
      });
    }
    const accepted =
      typeof err.code === "number" && accept.includes(err.code) && (Boolean(err.stdout) || !err.stderr);
    if (accepted) {
      return err.stdout ?? "";
    }
    const detail = err.stderr?.trim() || err.stdout?.trim() || err.message || "Unknown Git error";
    // 针对外部进程持有 index.lock 的情况提供更友好的提示，且绝不自动删锁文件
    if (detail.includes("index.lock") || (detail.includes("Unable to create") && detail.includes(".lock"))) {
      throw new Error(
        `Git repository is locked by another process (index.lock). Please refresh and retry.\n${detail}`,
        { cause: error },
      );
    }
    throw new Error(detail, { cause: error });
  }
}

/**
 * 将路径数组按命令行长度上限拆分为多批次
 */
export function chunkPaths(paths: readonly string[]): string[][] {
  const result: string[][] = [];
  let current: string[] = [];
  let currentLen = 0;
  for (const p of paths) {
    if (current.length > 0 && currentLen + p.length + 1 > MAX_CLI_ARG_LENGTH) {
      result.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(p);
    currentLen += p.length + 1;
  }
  if (current.length > 0) {
    result.push(current);
  }
  return result;
}

/**
 * 使用全局 --literal-pathspecs + "--" 对路径清单分批执行 Git 命令
 * 避免文件名中包含 ?、*、[ 等字符时被 Git 当作通配符误匹配其他文件。
 */
export async function runGitWithLiteralPaths(
  cwd: string,
  subArgs: string[],
  paths: readonly string[],
  options: GitRunOptions = {},
): Promise<void> {
  const batches = chunkPaths(paths);
  for (const batch of batches) {
    await runGit(cwd, ["--literal-pathspecs", ...subArgs, "--", ...batch], options);
  }
}

/** 按规范化 git-common-dir 维护的写操作串行队列尾部 Promise（永不 reject，防未处理异常） */
const writeQueues = new Map<string, Promise<void>>();

/**
 * 写队列调度配置
 */
export interface EnqueueWriteOptions {
  /** 等待进入写队列的最大毫秒数（超时则取消等待且绝不执行任务，避免 Paseo RPC 超时后静默写入） */
  waitTimeoutMs?: number;
}

/**
 * 将针对同一 Git 公共目录（git-common-dir）的写操作串行排队执行
 * 使用 common-dir 而非工作树目录，确保 linked worktree 共享 refs/fetch/sync 时也不会并发冲突。
 */
export function enqueueGitWrite<T>(
  commonDir: string,
  task: () => Promise<T>,
  options: EnqueueWriteOptions = {},
): Promise<T> {
  const { waitTimeoutMs } = options;
  const prev = writeQueues.get(commonDir) ?? Promise.resolve();

  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  let resolveResult!: (value: T) => void;
  let rejectResult!: (reason: unknown) => void;
  const resultPromise = new Promise<T>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  if (typeof waitTimeoutMs === "number" && Number.isFinite(waitTimeoutMs) && waitTimeoutMs > 0) {
    timer = setTimeout(() => {
      aborted = true;
      rejectResult(
        new Error(
          "Another Git write operation is still running for this repository (or shared worktree); wait timed out and was cancelled.",
        ),
      );
    }, waitTimeoutMs);
  }

  // 队列尾部严格吞掉异常并转为 Promise<void>，杜绝 unhandledRejection 导致进程退出
  const tail = prev.then(async () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (aborted) {
      return;
    }
    try {
      const value = await task();
      resolveResult(value);
    } catch (err) {
      rejectResult(err);
    }
  });

  const cleanupTail = tail.finally(() => {
    if (writeQueues.get(commonDir) === cleanupTail) {
      writeQueues.delete(commonDir);
    }
  });
  writeQueues.set(commonDir, cleanupTail);

  return resultPromise;
}
