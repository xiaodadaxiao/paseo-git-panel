import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Diff 来源分组类型：
 * - changes：工作区相对暂存区（未暂存与未跟踪）
 * - staged：暂存区相对 HEAD（已暂存）
 * - conflicts：合并冲突文件
 */
export const diffGroupSchema = z.enum(["changes", "staged", "conflicts"]);

/** Diff 分组联合类型 */
export type DiffGroup = z.infer<typeof diffGroupSchema>;

/** 主题明暗模式枚举 */
export const themeModeSchema = z.enum(["dark", "light"]);

/** 主题明暗模式类型 */
export type ThemeMode = z.infer<typeof themeModeSchema>;

/** 面板与代码编辑器底色主题枚举（follow-paseo 为默认，无缝继承宿主主题） */
export const surfaceThemeSchema = z.enum(["follow-paseo", "one-dark-pro", "vscode-modern"]);

/** 面板与代码编辑器底色主题类型 */
export type SurfaceTheme = z.infer<typeof surfaceThemeSchema>;

/** 代码语法高亮主题配置偏好（auto 按底色主题自动匹配） */
export const syntaxThemePreferenceSchema = z.enum(["auto", "one-dark-pro", "vscode-plus", "github"]);

/** 代码语法高亮主题配置偏好类型 */
export type SyntaxThemePreference = z.infer<typeof syntaxThemePreferenceSchema>;

/** 实际传给 Shiki 引擎的语法高亮主题标识 */
export const resolvedSyntaxThemeSchema = z.enum(["one-dark-pro", "vscode-plus", "github"]);

/** 实际 Shiki 语法高亮主题类型 */
export type ResolvedSyntaxTheme = z.infer<typeof resolvedSyntaxThemeSchema>;

/** 打开源文件方式枚举（paseo=Paseo 内置文件面板，vscode=本机 VS Code CLI） */
export const openFileTargetSchema = z.enum(["paseo", "vscode"]);

/** 打开源文件方式类型 */
export type OpenFileTarget = z.infer<typeof openFileTargetSchema>;

/**
 * 将用户偏好解析为具体的 Shiki 语法高亮主题标识
 */
export function resolveSyntaxTheme(
  surfaceTheme: SurfaceTheme,
  preference: SyntaxThemePreference,
): ResolvedSyntaxTheme {
  if (preference !== "auto") {
    return preference;
  }
  return surfaceTheme === "vscode-modern" ? "vscode-plus" : "one-dark-pro";
}

/**
 * 冲突状态码（git status --porcelain=v2 两位字母，前者为我方，后者为对方）
 */
export const conflictCodeSchema = z.enum(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** 冲突状态码类型 */
export type ConflictCode = z.infer<typeof conflictCodeSchema>;

/**
 * 单个 Git 变更文件条目契约
 */
export const fileChangeSchema = z.object({
  /** 相对于所属 Git 仓库根目录的 POSIX 路径 */
  path: z.string(),
  /** 重命名或复制时的源路径 */
  from: z.string().optional(),
  /** 单字母变更状态：M/A/D/R/C/T/U/? */
  status: z.string(),
  /** 冲突时的双字母状态码 */
  conflict: conflictCodeSchema.optional(),
  /** 是否为未展开的未跟踪目录（--untracked-files=normal） */
  isDir: z.boolean().optional(),
  /** 是否为 Git 子模块 / 嵌套仓库 gitlink（160000） */
  isSubmodule: z.boolean().optional(),
});

/** 单个 Git 变更文件条目类型 */
export type FileChange = z.infer<typeof fileChangeSchema>;

/**
 * 仓库基础摘要（用于父仓库提示等轻量展示）
 */
export const repoSummarySchema = z.object({
  /** 稳定仓库标识（重载插件后仍可解析） */
  repoId: z.string(),
  /** 仓库展示名称 */
  name: z.string(),
  /** 相对于 Paseo 工作区根目录的路径（父仓为 ".." 或向上相对路径） */
  relativeRoot: z.string(),
  /** 当前检出分支名（detached HEAD 时为 null） */
  branch: z.string().nullable(),
});

/** 仓库基础摘要类型 */
export type RepoSummary = z.infer<typeof repoSummarySchema>;

/**
 * 单个 Git 仓库完整状态快照
 */
export const repoSnapshotSchema = z.object({
  /** 稳定仓库标识（如 "."、"packages/game-a" 或 "__parent__"） */
  repoId: z.string(),
  /** 仓库目录名 */
  name: z.string(),
  /** 相对于 Paseo 工作区根目录的路径 */
  relativeRoot: z.string(),
  /** 是否位于工作区目录之外的父仓库 */
  isParent: z.boolean(),
  /** 当前检出分支名（detached HEAD 为 null） */
  branch: z.string().nullable(),
  /** 当前 HEAD 提交哈希（无初始提交时为 null） */
  head: z.string().nullable(),
  /** 当前分支跟踪的上游远程分支 */
  upstream: z.string().nullable(),
  /** 已配置上游跟踪但本地跟踪引用缺失（如空远端首次提交或远端分支已被 prune） */
  upstreamGone: z.boolean(),
  /** 上游跟踪引用缺失时从 Git 配置解析出的原目标远端与分支（防止异名上游被静默改绑） */
  upstreamTarget: z
    .object({
      /** 原配置远程仓库名 */
      remote: z.string(),
      /** 原配置远程分支名（不含 refs/heads/） */
      branch: z.string(),
    })
    .nullable(),
  /** 仓库已配置的远程仓库名列表（用于判断是否可发布分支与多 remote 选择） */
  remotes: z.array(z.string()),
  /** 领先上游提交数 */
  ahead: z.number().int(),
  /** 落后上游提交数 */
  behind: z.number().int(),
  /** 当前进行中的合并或变基操作 */
  operation: z.enum(["merge", "rebase"]).nullable(),
  /** 变基过程中当前提交的说明文本 */
  rebaseMessage: z.string().nullable(),
  /** 合并冲突文件列表 */
  conflicts: z.array(fileChangeSchema),
  /** 已暂存变更文件列表 */
  staged: z.array(fileChangeSchema),
  /** 未暂存与未跟踪变更文件列表 */
  changes: z.array(fileChangeSchema),
  /** 状态输出是否因上限或超时截断而不完整 */
  incomplete: z.boolean(),
  /** 当前快照是否来自调度缓存（等待下次轮转刷新） */
  stale: z.boolean(),
  /** 仓库读取失败时的错误信息 */
  failed: z.string().nullable(),
  /** 本条快照更新时间戳（毫秒） */
  updatedAt: z.number(),
});

/** 单个 Git 仓库状态快照类型 */
export type RepoSnapshot = z.infer<typeof repoSnapshotSchema>;

/**
 * 工作区多仓库状态快照聚合 RPC
 * 由服务端统一调度并发（最多 3 个并发 git status），避免多子仓轮询风暴。
 */
export const workspaceSnapshotRpc = defineRpc({
  name: "git.workspace-snapshot",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 是否包含位于工作区目录之上的父仓库 */
    includeParent: z.boolean().optional(),
    /** 当前 UI 中展开的高优先级仓库 ID 列表 */
    expandedRepoIds: z.array(z.string()).optional(),
    /** 是否强制立即刷新（跳过轮询节流） */
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    /** 工作区权威绝对路径 */
    workspaceDir: z.string(),
    /** 工作区下所有已纳入管理的仓库快照列表 */
    repos: z.array(repoSnapshotSchema),
    /** 存在工作区外父仓且配置为 prompt 时的提示对象 */
    parentOffer: repoSummarySchema.nullable(),
    /** 本次聚合时间戳（毫秒） */
    scannedAt: z.number(),
  }),
});

/**
 * 按需展开单个未跟踪目录内的文件列表 RPC
 */
export const expandUntrackedRpc = defineRpc({
  name: "git.expand-untracked",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 待展开的未跟踪目录相对路径 */
    dirPath: z.string().min(1),
  }),
  output: z.object({
    /** 目录内的未跟踪文件条目 */
    files: z.array(fileChangeSchema),
    /** 是否超过展开上限被截断 */
    truncated: z.boolean(),
  }),
});

/**
 * 暂存指定文件或暂存全部安全文件 RPC
 */
export const stageRpc = defineRpc({
  name: "git.stage",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 指定暂存的文件列表 */
    files: z.array(fileChangeSchema),
    /** 是否暂存该仓库全部普通变更（服务端显式排除子仓 gitlink） */
    all: z.boolean().optional(),
  }),
  output: z.object({
    /** 操作是否完成 */
    ok: z.boolean(),
  }),
});

/**
 * 取消暂存指定文件 RPC
 */
export const unstageRpc = defineRpc({
  name: "git.unstage",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 待取消暂存的文件列表 */
    files: z.array(fileChangeSchema).min(1),
  }),
  output: z.object({
    /** 操作是否完成 */
    ok: z.boolean(),
  }),
});

/**
 * 丢弃操作预检条目（记录确认弹窗弹出瞬间的实时文件签名，防止确认期间 Agent 改写被误覆盖）
 */
export const discardPreviewItemSchema = z.object({
  /** 仓库内相对路径 */
  path: z.string(),
  /** 文件状态（"?" 为未跟踪，其余为已跟踪） */
  status: z.string(),
  /** 确认瞬间的实时内容签名（sha1 或 "missing"） */
  worktreeSig: z.string(),
});

/** 丢弃操作预检条目类型 */
export type DiscardPreviewItem = z.infer<typeof discardPreviewItemSchema>;

/**
 * 丢弃操作预检 RPC：展开未跟踪目录并排除嵌套子仓/忽略文件，捕获每个文件的实时内容签名
 */
export const discardPreviewRpc = defineRpc({
  name: "git.discard-preview",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 待丢弃的文件或目录列表 */
    files: z.array(fileChangeSchema).min(1),
  }),
  output: z.object({
    /** 展开并校验边界后的实际待丢弃文件清单（含实时签名） */
    items: z.array(discardPreviewItemSchema),
    /** 已跳过的受保护路径（冲突文件或嵌套子仓） */
    skipped: z.array(z.string()),
    /** 展开未跟踪目录时是否因数量上限截断 */
    truncated: z.boolean(),
  }),
});

/**
 * 丢弃工作区改动或删除未跟踪文件 RPC
 */
export const discardRpc = defineRpc({
  name: "git.discard",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 待丢弃的文件清单（带确认前捕获的实时签名） */
    items: z.array(discardPreviewItemSchema).min(1),
    /** 未跟踪文件的删除方式：优先移入废纸篓或二次确认后永久删除 */
    mode: z.enum(["trash", "permanent"]),
  }),
  output: z.object({
    /** 移入废纸篓是否失败（失败时由客户端发起永久删除二次确认） */
    trashFailed: z.boolean(),
    /** 移入废纸篓失败且仍留在磁盘的未跟踪文件相对路径列表（Linux 部分成功时排除已回收文件） */
    trashFailedPaths: z.array(z.string()).optional(),
    /** 因确认期间内容变化、状态变化或受保护而跳过的文件路径列表 */
    skipped: z.array(z.string()),
  }),
});

/**
 * 提交变更（支持普通提交、Amend、Commit All、继续 Rebase）RPC
 */
export const commitRpc = defineRpc({
  name: "git.commit",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 提交说明文本 */
    message: z.string(),
    /** 是否修改上一次提交（Amend） */
    amend: z.boolean(),
    /** 是否在提交前自动暂存全部普通变更（排除子仓） */
    stageAll: z.boolean(),
    /** 仅当暂存区为空时才执行自动暂存（用于 Smart Commit 确认路径，防止确认期间并发手动暂存后误暂存无关文件） */
    stageAllIfEmptyOnly: z.boolean().optional(),
    /** 期望提交的本地分支名（写锁内二次核验，防弹窗期间切换分支导致错分支提交；detached HEAD 时传 null） */
    expectedBranch: z.string().nullable().optional(),
  }),
  output: z.object({
    /** 提交是否成功 */
    ok: z.boolean(),
    /** 自动暂存步骤是否已生效（提交失败时用于告知前端刷新暂存区） */
    stagedApplied: z.boolean(),
    /** 结构化校验失败码（供客户端按当前界面语言本地化展示） */
    errorCode: z
      .enum([
        "conflicts",
        "no_commits_amend",
        "empty_message",
        "no_staged",
        "missing_identity",
        "branch_changed",
        "staged_changed",
      ])
      .optional(),
    /** 关联数量参数（如未解决冲突数） */
    errorCount: z.number().int().optional(),
    /** 失败时的详细错误信息 */
    error: z.string().optional(),
  }),
});

/** 远程同步结构化阶段对象（供客户端按当前界面语言渲染进度） */
export const syncPhaseDetailSchema = z.object({
  /** 阶段标识码 */
  code: z.enum([
    "queued",
    "fetching",
    "pulling",
    "pushing",
    "publishing",
    "sync_pulling",
    "sync_pushing",
    "completed",
    "failed",
    "resolve_failed",
  ]),
  /** 远程名称（如 origin） */
  remote: z.string().optional(),
  /** 远程目标分支名 */
  branch: z.string().optional(),
  /** 待推送本地提交数量 */
  count: z.number().int().optional(),
});

/** 远程同步结构化阶段类型 */
export type SyncPhaseDetail = z.infer<typeof syncPhaseDetailSchema>;

/**
 * 发起远程 Git 同步任务（Fetch / Pull / Push / Sync）RPC
 * 立即返回 jobId，规避 Paseo 普通 RPC 30 秒超时限制。
 */
export const syncStartRpc = defineRpc({
  name: "git.sync-start",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 远程同步动作类型 */
    action: z.enum(["fetch", "pull", "push", "sync", "publish"]),
    /** 发布分支时指定的目标远程仓库名（多 remote 场景透传，服务端白名单校验） */
    remote: z.string().min(1).optional(),
    /** 期望操作的当前本地分支名（写锁内二次核验，防止弹窗期间切换分支误推） */
    expectedBranch: z.string().min(1).optional(),
    /** 上游跟踪引用缺失时的原目标远程分支名（防止异名上游静默改绑） */
    targetBranch: z.string().min(1).optional(),
    /** 客户端生成的幂等请求 ID（防止重复触发） */
    requestId: z.string().min(1),
  }),
  output: z.object({
    /** 服务端任务 ID */
    jobId: z.string(),
    /** 当前任务状态 */
    status: z.enum(["queued", "running", "succeeded", "failed"]),
    /** 当前阶段说明 */
    phase: z.string().nullable(),
    /** 当前结构化阶段（供客户端本地化渲染） */
    phaseDetail: syncPhaseDetailSchema.nullable().optional(),
    /** 错误信息（如立即校验失败） */
    error: z.string().nullable(),
  }),
});

/**
 * 查询远程 Git 同步任务执行状态 RPC
 */
export const syncStatusRpc = defineRpc({
  name: "git.sync-status",
  input: z.object({
    /** 服务端任务 ID */
    jobId: z.string().min(1),
  }),
  output: z.object({
    /** 服务端任务 ID */
    jobId: z.string(),
    /** 当前任务状态 */
    status: z.enum(["queued", "running", "succeeded", "failed"]),
    /** 当前执行阶段描述 */
    phase: z.string().nullable(),
    /** 当前结构化阶段（供客户端本地化渲染） */
    phaseDetail: syncPhaseDetailSchema.nullable().optional(),
    /** 失败时的错误信息 */
    error: z.string().nullable(),
    /** 任务结束时间戳（运行中为 null） */
    finishedAt: z.number().nullable(),
  }),
});

/** 1-based 行区间 [起始行, 结束行(不含)] */
const lineRangeSchema = z.tuple([z.number().int(), z.number().int()]);

/** 1-based 行列范围 [起始行, 起始列, 结束行, 结束列(不含)] */
const charRangeSchema = z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]);

/**
 * 单个变更块定义（对齐 vscode-diff 输出）
 */
export const lineChangeSchema = z.object({
  /** 左侧原始文本行范围 [start, endExclusive) */
  original: lineRangeSchema,
  /** 右侧修改文本行范围 [start, endExclusive) */
  modified: lineRangeSchema,
  /** 行内字符级差异区间列表 */
  inner: z.array(
    z.object({
      /** 左侧字符范围 */
      original: charRangeSchema,
      /** 右侧字符范围 */
      modified: charRangeSchema,
    }),
  ),
});

/** 单个变更块类型 */
export type LineChange = z.infer<typeof lineChangeSchema>;

/**
 * 阶段一：快速加载文件 Diff 文本与词级差异 RPC（不等待 Shiki 高亮）
 */
export const diffLoadRpc = defineRpc({
  name: "diff.load",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 仓库标识 */
    repoId: z.string().min(1),
    /** 仓库内文件相对路径 */
    path: z.string().min(1),
    /** 重命名时的旧路径 */
    from: z.string().optional(),
    /** 对比分组 */
    group: diffGroupSchema,
    /** 文件状态提示（可选，服务端会以实时 Git 状态为准核实） */
    status: z.string().optional(),
  }),
  output: z.discriminatedUnion("kind", [
    z.object({
      /** 二进制文件不可按文本 Diff */
      kind: z.literal("binary"),
      /** 说明文案 */
      reason: z.string(),
      /** 快照版本标识 */
      snapshotId: z.string(),
      /** 工作区相对路径 */
      workspaceRelativePath: z.string(),
      /** 文件是否在工作树中存在 */
      worktreeExists: z.boolean(),
    }),
    z.object({
      /** 超大文件跳过文本 Diff */
      kind: z.literal("too_large"),
      /** 说明文案 */
      reason: z.string(),
      /** 文件字节大小 */
      sizeBytes: z.number(),
      /** 快照版本标识 */
      snapshotId: z.string(),
      /** 工作区相对路径 */
      workspaceRelativePath: z.string(),
      /** 文件是否在工作树中存在 */
      worktreeExists: z.boolean(),
    }),
    z.object({
      /** 子模块 / 嵌套仓库条目 */
      kind: z.literal("submodule"),
      /** 子模块提交摘要 */
      summary: z.string(),
      /** 快照版本标识 */
      snapshotId: z.string(),
      /** 工作区相对路径 */
      workspaceRelativePath: z.string(),
    }),
    z.object({
      /** 两侧完全一致或暂存后当前分组已无差异 */
      kind: z.literal("empty"),
      /** 结构化空差异原因码（供客户端本地化展示） */
      reasonCode: z.enum(["missing", "identical"]).optional(),
      /** 说明文案 */
      reason: z.string(),
      /** 快照版本标识 */
      snapshotId: z.string(),
      /** 工作区相对路径 */
      workspaceRelativePath: z.string(),
      /** 文件是否在工作树中存在 */
      worktreeExists: z.boolean(),
    }),
    z.object({
      /** 标准文本 Diff 数据 */
      kind: z.literal("diff"),
      /** 独立于 git status 的内容快照版本哈希 */
      snapshotId: z.string(),
      /** 推断出的 Shiki 语言标识 */
      lang: z.string(),
      /** 相对于 Paseo 工作区根目录的路径（右侧当前路径，用于 AI 批注） */
      workspaceRelativePath: z.string(),
      /** 左侧（变更前）相对于工作区根目录的路径（重命名时保留旧路径） */
      leftWorkspaceRelativePath: z.string(),
      /** 左侧版本展示标题 */
      leftLabel: z.string(),
      /** 右侧版本展示标题 */
      rightLabel: z.string(),
      /** 左侧版本机器引用（如 "HEAD a1b2c3d" / "index" / "empty"） */
      leftVersionRef: z.string(),
      /** 右侧版本机器引用（如 "working-tree" / "index" / "deleted"） */
      rightVersionRef: z.string(),
      /** 工作树中该文件是否存在 */
      worktreeExists: z.boolean(),
      /** 右侧行号是否与实时工作树 1:1 对应（决定能否精准跳 VS Code） */
      isRightWorktree: z.boolean(),
      /** 是否处于合并冲突对比状态 */
      isConflict: z.boolean(),
      /** 左侧全文行数组（统一 LF 拆分，保留末尾空行） */
      originalLines: z.array(z.string()),
      /** 右侧全文行数组 */
      modifiedLines: z.array(z.string()),
      /** 变更块及词级差异列表 */
      changes: z.array(lineChangeSchema),
      /** vscode-diff 计算是否超时降级 */
      hitTimeout: z.boolean(),
      /** 阶段二异步拉取语法高亮所需的服务端缓存键 */
      highlightKeys: z.object({
        /** 左侧全文高亮缓存键（不可高亮时为 null） */
        original: z.string().nullable(),
        /** 右侧全文高亮缓存键（不可高亮时为 null） */
        modified: z.string().nullable(),
      }),
    }),
  ]),
});

/** Diff 加载响应类型 */
export type DiffLoadResult = z.infer<typeof diffLoadRpc.output>;

/**
 * 阶段二：按行分块拉取 Shiki 语法高亮 Token RPC
 * 每行编码为紧凑字符串 "start,end,colorIdx,fontStyle;..." 以降低 Zod 校验耗时。
 */
export const highlightChunkRpc = defineRpc({
  name: "highlight.chunk",
  input: z.object({
    /** 服务端缓存键 */
    tokenKey: z.string().min(1),
    /** 目标明暗主题模式 */
    themeMode: themeModeSchema,
    /** 目标代码语法高亮主题（缺省默认 one-dark-pro） */
    syntaxTheme: resolvedSyntaxThemeSchema.default("one-dark-pro"),
    /** 起始行索引（0-based，包含） */
    startLine: z.number().int().min(0),
    /** 结束行索引（0-based，不包含） */
    endLine: z.number().int().min(1),
  }),
  output: z.object({
    /** 本次主题调色板（索引对应编码中的 colorIdx） */
    palette: z.array(z.string()),
    /** 返回分块的起始行索引 */
    startLine: z.number().int(),
    /** 每行紧凑编码后的语法 Token 字符串数组 */
    lines: z.array(z.string()),
    /** 是否因大文件/超长行/纯文本跳过高亮 */
    skipped: z.boolean(),
    /** 缓存键是否已过期（客户端可重新触发 diff.load 或 file.read） */
    expired: z.boolean(),
  }),
});

/** 高亮分块响应类型 */
export type HighlightChunkResult = z.infer<typeof highlightChunkRpc.output>;

/**
 * 读取代码文件内容用于高亮预览面板（Workspace Panel 与 File Panel 共用）RPC
 */
export const fileReadRpc = defineRpc({
  name: "file.read",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 相对工作区路径（优先使用） */
    workspaceRelativePath: z.string().optional(),
    /** 仓库标识（配合 repoRelativePath 使用） */
    repoId: z.string().optional(),
    /** 仓库内相对路径 */
    repoRelativePath: z.string().optional(),
    /** 来自 File Panel 的路径（服务端强制校验边界） */
    filePath: z.string().optional(),
  }),
  output: z.object({
    /** 读取结果类型 */
    kind: z.enum(["text", "binary", "too_large", "missing"]),
    /** 相对于工作区根目录的路径 */
    workspaceRelativePath: z.string(),
    /** 文件名 */
    fileName: z.string(),
    /** 推断出的 Shiki 语言标识 */
    lang: z.string(),
    /** 内容快照哈希 */
    snapshotId: z.string(),
    /** 文本行数组 */
    lines: z.array(z.string()),
    /** 阶段二异步高亮缓存键 */
    tokenKey: z.string().nullable(),
    /** 文件字节大小 */
    sizeBytes: z.number(),
    /** 结构化不可预览原因码（供客户端本地化展示） */
    reasonCode: z.enum(["missing", "dangling", "not_file", "too_large", "binary"]).optional(),
    /** 异常或跳过原因说明 */
    reason: z.string().optional(),
  }),
});

/** 文件读取响应类型 */
export type FileReadResult = z.infer<typeof fileReadRpc.output>;

/**
 * 调用本机 VS Code 精准跳转到文件与行号 RPC
 */
export const openVscodeRpc = defineRpc({
  name: "editor.open-vscode",
  input: z.object({
    /** Paseo 工作区 ID */
    workspaceId: z.string().min(1),
    /** 相对工作区路径 */
    workspaceRelativePath: z.string().optional(),
    /** 仓库标识 */
    repoId: z.string().optional(),
    /** 仓库内相对路径 */
    repoRelativePath: z.string().optional(),
    /** 来自 File Panel 的路径 */
    filePath: z.string().optional(),
    /** 目标行号（1-based 正整数） */
    line: z.number().int().min(1).optional(),
    /** 目标列号（1-based 正整数） */
    column: z.number().int().min(1).optional(),
  }),
  output: z.object({
    /** 是否唤起成功 */
    ok: z.boolean(),
    /** 是否成功使用了 --goto 精准行号参数（文件名含 :数字 时会降级为仅打开文件） */
    usedGoto: z.boolean(),
    /** 结构化降级提示码（供客户端本地化展示） */
    warningCode: z.enum(["colon_in_path"]).optional(),
    /** 降级或提示文案 */
    warning: z.string().optional(),
  }),
});

/** 标签页打开模式：preview=单击复用的预览标签，pinned=双击或固定后的独立锁定标签 */
export const tabOpenModeSchema = z.enum(["preview", "pinned"]);

/** 标签页打开模式类型 */
export type TabOpenMode = z.infer<typeof tabOpenModeSchema>;

/**
 * Diff 面板参数 Zod 校验定义（扁平结构，满足 Paseo addWorkspacePanel 约束）
 */
export const diffPanelParamsSchema = z.object({
  /** 仓库稳定标识 */
  repoId: z.string(),
  /** 仓库内文件相对路径 */
  path: z.string(),
  /** 重命名旧路径（可选） */
  from: z.string().optional(),
  /** 对比分组：changes / staged / conflicts */
  group: diffGroupSchema,
  /** 文件状态提示（可选） */
  status: z.string().optional(),
  /** 跳转定位行号提示（可选，配合 revision 生效） */
  lineHint: z.number().int().min(1).optional(),
  /** 打开模式：preview=复用单一预览 Tab，pinned=独立锁定 Tab（省略默认 pinned） */
  mode: tabOpenModeSchema.optional(),
});

/** Diff 面板参数类型 */
export type DiffPanelParams = z.infer<typeof diffPanelParamsSchema>;

/**
 * 代码高亮预览 Workspace Panel 参数 Zod 校验定义
 * 用于从 Git 树或带行号场景打开，避开 Paseo 带行号原生文件打开强制切回内置纯文本面板的限制。
 */
export const codePreviewParamsSchema = z.object({
  /** 仓库稳定标识（可选） */
  repoId: z.string().optional(),
  /** 仓库内相对路径（可选） */
  repoRelativePath: z.string().optional(),
  /** 工作区相对路径（优先） */
  workspaceRelativePath: z.string(),
  /** 目标定位起始行号（可选） */
  lineStart: z.number().int().min(1).optional(),
  /** 目标定位结束行号（可选） */
  lineEnd: z.number().int().min(1).optional(),
  /** 打开模式：preview=复用单一预览 Tab，pinned=独立锁定 Tab（省略默认 pinned） */
  mode: tabOpenModeSchema.optional(),
});

/** 代码高亮预览面板参数类型 */
export type CodePreviewParams = z.infer<typeof codePreviewParamsSchema>;

/**
 * 工作区自动布局配置事件模型（由 Daemon 实时推送给客户端后台协调器）
 */
export const layoutSettingsEventSchema = z.object({
  /** 当前 Daemon 宿主与插件安装实例的稳定隔离标识（用于客户端多宿主本地存储分桶） */
  hostScopeId: z.string().min(1),
  /** 是否在工作区 Explorer 栏中默认打开 Git 面板（不展开已隐藏的侧边栏） */
  autoOpenInExplorer: z.boolean(),
  /** 是否自动关闭原生「更改 (Changes)」面板 */
  autoCloseNativeChanges: z.boolean(),
});

/** 工作区自动布局配置事件类型 */
export type LayoutSettingsEvent = z.infer<typeof layoutSettingsEventSchema>;

/**
 * 订阅插件工作区自动布局开关变更（Daemon 侧注册设置后立即推送初始值并在修改时实时广播）
 */
export const layoutSettingsSubscription = defineSubscription({
  name: "settings.layout-watch",
  input: z.object({}),
  event: layoutSettingsEventSchema,
});
