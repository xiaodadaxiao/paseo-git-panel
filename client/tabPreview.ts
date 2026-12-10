import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import type { CodePreviewParams, DiffPanelParams } from "../shared/contracts";

/** 预览模式共享身份键（使所有单击打开的文件复用同一个标签页） */
export const PREVIEW_TAB_IDENTITY = "__preview__";

/** 判定双击的时间阈值（毫秒） */
export const DOUBLE_CLICK_THRESHOLD_MS = 380;

/**
 * 面板从预览态升级为锁定态时的临时 UI 状态移交对象
 */
export interface PromotedPanelState {
  /** Diff 视图模式 */
  viewMode?: "auto" | "split" | "unified";
  /** 是否折叠未改动行 */
  collapseUnchanged?: boolean;
  /** 批注草稿 */
  draft?: string;
}

/** 预览 Tab 升级为锁定 Tab 时的内存态移交表（按文件键一次性消费） */
const promotedStates = new Map<string, PromotedPanelState>();

/** 按文件键临时记忆的批注草稿（防止在单一预览 Tab 中切换文件时丢弃未发草稿） */
const draftCacheByFile = new Map<string, string>();

/**
 * 计算 Diff 目标在单工作区内的稳定文件键（用于 Tab identity）
 */
export function buildDiffFileKey(params: Pick<DiffPanelParams, "repoId" | "path" | "group">): string {
  return JSON.stringify([params.repoId, params.path, params.group]);
}

/**
 * 计算按工作区隔离的 Diff 草稿/升级移交缓存键（防止跨工作区同名文件串稿）
 */
export function buildScopedDiffCacheKey(
  workspaceId: string,
  params: Pick<DiffPanelParams, "repoId" | "path" | "group">,
): string {
  return JSON.stringify(["diff", workspaceId, params.repoId, params.path, params.group]);
}

/**
 * 计算按工作区隔离的代码预览草稿/升级移交缓存键
 */
export function buildScopedPreviewCacheKey(workspaceId: string, targetPath: string): string {
  return JSON.stringify(["preview", workspaceId, targetPath]);
}

/**
 * 保存预览升级到锁定 Tab 时需要无缝继承的 UI 状态
 */
export function stashPromotedState(key: string, state: PromotedPanelState): void {
  promotedStates.set(key, state);
}

/**
 * 读取并消费一次升级移交状态
 */
export function consumePromotedState(key: string): PromotedPanelState | null {
  const found = promotedStates.get(key) ?? null;
  if (found) {
    promotedStates.delete(key);
  }
  return found;
}

/**
 * 写入指定文件的内存批注草稿缓存
 */
export function setCachedFileDraft(key: string, draft: string): void {
  if (!draft) {
    draftCacheByFile.delete(key);
    return;
  }
  draftCacheByFile.set(key, draft);
}

/**
 * 读取指定文件的内存批注草稿缓存
 */
export function getCachedFileDraft(key: string): string {
  return draftCacheByFile.get(key) ?? "";
}

/**
 * 判断布局中的某个标签是否属于本插件的指定 panelId
 */
function isPanelTab(panelId: string, localPanelId: "diff" | "code-preview"): boolean {
  return panelId === localPanelId || panelId.endsWith(`/${localPanelId}`);
}

/**
 * 按 VS Code 预览标签页语义打开 Diff Tab：
 * - pinned=false（单击）：若该文件已有锁定 Tab 则直接聚焦，否则复用单一预览 Tab；
 * - pinned=true（双击/锁定）：以独立锁定 Tab 打开，并自动关闭显示同一文件的冗余预览 Tab。
 */
export function openDiffTabWithPreview(
  layout: PluginWorkspaceLayout,
  workspaceId: string,
  params: Omit<DiffPanelParams, "mode">,
  pinned: boolean,
): void {
  const tabs = layout.get().tabs;
  const targetKey = buildScopedDiffCacheKey(workspaceId, params);

  // 查找是否已存在该文件的锁定 Tab
  const existingPinned = tabs.find(
    (t) =>
      isPanelTab(t.panelId, "diff") &&
      t.params.mode !== "preview" &&
      t.params.repoId === params.repoId &&
      t.params.path === params.path &&
      t.params.group === params.group,
  );

  // 查找当前正在展示同一文件的预览 Tab
  const matchingPreview = tabs.find(
    (t) =>
      isPanelTab(t.panelId, "diff") &&
      t.params.mode === "preview" &&
      t.params.repoId === params.repoId &&
      t.params.path === params.path &&
      t.params.group === params.group,
  );

  if (!pinned && existingPinned) {
    // 已有锁定 Tab：直接更新/聚焦该锁定 Tab，不重复开预览副本
    layout.open(
      { panelId: "diff", params: { ...params, mode: "pinned" } },
      { placement: { type: "focused" } },
    );
    return;
  }

  if (pinned) {
    // 若由预览升级为锁定，保留该预览 Tab 的草稿移交
    const existingDraft = getCachedFileDraft(targetKey);
    if (existingDraft && !promotedStates.has(targetKey)) {
      stashPromotedState(targetKey, { draft: existingDraft });
    }
    const placement = matchingPreview?.paneId
      ? ({ type: "pane", paneId: matchingPreview.paneId } as const)
      : ({ type: "focused" } as const);
    layout.open({ panelId: "diff", params: { ...params, mode: "pinned" } }, { placement });
    if (matchingPreview) {
      layout.close(matchingPreview.id);
    }
    return;
  }

  // 单击模式：复用唯一预览 Tab
  layout.open(
    { panelId: "diff", params: { ...params, mode: "preview" } },
    { placement: { type: "focused" } },
  );
}

/**
 * 按 VS Code 预览标签页语义打开代码高亮预览 Tab（单击复用单一预览 Tab，双击锁定独立 Tab）
 */
export function openCodePreviewTabWithPreview(
  layout: PluginWorkspaceLayout,
  workspaceId: string,
  params: Omit<CodePreviewParams, "mode">,
  pinned: boolean,
): void {
  const tabs = layout.get().tabs;
  const targetKey = buildScopedPreviewCacheKey(workspaceId, params.workspaceRelativePath);

  const existingPinned = tabs.find(
    (t) =>
      isPanelTab(t.panelId, "code-preview") &&
      t.params.mode !== "preview" &&
      t.params.workspaceRelativePath === params.workspaceRelativePath,
  );

  const matchingPreview = tabs.find(
    (t) =>
      isPanelTab(t.panelId, "code-preview") &&
      t.params.mode === "preview" &&
      t.params.workspaceRelativePath === params.workspaceRelativePath,
  );

  if (!pinned && existingPinned) {
    layout.open(
      { panelId: "code-preview", params: { ...params, mode: "pinned" } },
      { placement: { type: "focused" } },
    );
    return;
  }

  if (pinned) {
    const existingDraft = getCachedFileDraft(targetKey);
    if (existingDraft && !promotedStates.has(targetKey)) {
      stashPromotedState(targetKey, { draft: existingDraft });
    }
    const placement = matchingPreview?.paneId
      ? ({ type: "pane", paneId: matchingPreview.paneId } as const)
      : ({ type: "focused" } as const);
    layout.open({ panelId: "code-preview", params: { ...params, mode: "pinned" } }, { placement });
    if (matchingPreview) {
      layout.close(matchingPreview.id);
    }
    return;
  }

  layout.open(
    { panelId: "code-preview", params: { ...params, mode: "preview" } },
    { placement: { type: "focused" } },
  );
}

/**
 * 判断路径是否属于 Windows 盘符绝对路径或 UNC 网络共享路径
 */
function isWindowsStylePath(raw: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(raw) || /^\\\\[^\\]/.test(raw) || /^\/\/[^/]/.test(raw);
}

/**
 * 计算传给 Paseo 内置 `paseo/file` 面板的目标路径：
 * - 工作区内路径：返回规范化的相对工作区路径（保留 POSIX 合法反斜杠与尾部空格）；
 * - 工作区外父仓库路径（以 `..` 开头）：结合 workspaceDirectory 归一为绝对路径（兼容 POSIX、Windows 盘符根与 UNC 共享根）；
 * - 已是绝对路径：直接规范化返回。
 */
export function resolvePaseoFileTargetPath(
  workspaceDirectory: string | null | undefined,
  filePath: string,
): string {
  if (!filePath) return "";
  const isWindowsWorkspace = Boolean(workspaceDirectory && isWindowsStylePath(workspaceDirectory));
  // 仅在 Windows 工作区或无工作区上下文且路径本身为 Windows 盘符/UNC 时转换反斜杠，避免改写 POSIX 下形如 "C:\notes.txt" 的合法文件名
  const useWindowsSlash =
    isWindowsWorkspace || (!workspaceDirectory && isWindowsStylePath(filePath));
  const normalized = useWindowsSlash ? filePath.replace(/\\/g, "/") : filePath;

  if (normalized.startsWith("/") || (useWindowsSlash && /^[a-zA-Z]:\//.test(normalized))) {
    return normalized;
  }

  const cleanRel = normalized.startsWith("./") ? normalized.slice(2) : normalized;
  const isOutsideWorkspace = cleanRel === ".." || cleanRel.startsWith("../");
  if (!isOutsideWorkspace || !workspaceDirectory) {
    return cleanRel;
  }

  // 解析 `../` 向上穿越段，同时锁定 UNC 共享根 / Windows 盘符根 / POSIX 根避免误删根锚点
  const baseRaw = isWindowsWorkspace ? workspaceDirectory.replace(/\\/g, "/") : workspaceDirectory;
  const uncMatch = baseRaw.match(/^(\/\/[^/]+\/[^/]+)(\/.*)?$/);
  const driveMatch = !uncMatch ? baseRaw.match(/^([a-zA-Z]:)(\/.*)?$/) : null;
  const isPosixRoot = !uncMatch && !driveMatch && baseRaw.startsWith("/");
  const restBase = uncMatch ? (uncMatch[2] ?? "") : driveMatch ? (driveMatch[2] ?? "") : baseRaw;

  const baseParts = restBase.split("/").filter(Boolean);
  const relParts = cleanRel.split("/");
  for (let i = 0; i < relParts.length; i++) {
    const seg = relParts[i];
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseParts.length > 0) baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }

  if (uncMatch) {
    return baseParts.length > 0 ? `${uncMatch[1]}/${baseParts.join("/")}` : uncMatch[1];
  }
  if (driveMatch) {
    return `${driveMatch[1]}/${baseParts.join("/")}`;
  }
  return isPosixRoot ? `/${baseParts.join("/")}` : baseParts.join("/");
}

/**
 * 使用 Paseo 内置文件面板（`paseo/file`）打开指定源文件，并按需定位起始/结束行号
 */
export function openFileInPaseo(
  layout: PluginWorkspaceLayout,
  workspaceDirectory: string | null | undefined,
  filePath: string,
  lineStart?: number,
  lineEnd?: number,
): void {
  const targetPath = resolvePaseoFileTargetPath(workspaceDirectory, filePath);
  if (!targetPath) {
    throw new Error("File path is empty and cannot be opened in Paseo.");
  }
  const safeStart =
    typeof lineStart === "number" && Number.isFinite(lineStart) && lineStart >= 1
      ? Math.floor(lineStart)
      : undefined;
  const safeEnd =
    safeStart !== undefined &&
    typeof lineEnd === "number" &&
    Number.isFinite(lineEnd) &&
    lineEnd >= safeStart
      ? Math.floor(lineEnd)
      : undefined;

  layout.open(
    {
      panelId: "paseo/file",
      params: {
        path: targetPath,
        ...(safeStart !== undefined ? { lineStart: safeStart } : {}),
        ...(safeEnd !== undefined ? { lineEnd: safeEnd } : {}),
      },
    },
    { placement: { type: "focused" } },
  );
}
