import { settingsRpc } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginLayoutTab,
  PluginWorkspaceLayout,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import { layoutSettingsSubscription, type LayoutSettingsEvent } from "../shared/contracts";
import {
  autoLayoutStateSchema,
  autoLayoutStateSettings,
  type AutoLayoutBucket,
} from "../shared/settings";

/** 本地记录已自动处理工作区 ID 的存储键前缀（后接 hostScopeId 与 installationScopeId 实现跨宿主与多安装实例隔离） */
const AUTO_LAYOUT_STORAGE_KEY_PREFIX = "git-panel:auto-layout-processed:v1:";

/** 单个特性最多持久化记录的工作区数量安全上限（配合 remove 事件自动裁剪，正常使用不会淘汰活跃工作区） */
const MAX_PERSISTED_WORKSPACE_IDS = 5_000;

/** 等待 Paseo 异步 closeTab 生效的最大观察窗口（毫秒；正常关闭在微任务内完成，超时则判定为未物化默认快照空操作） */
const CLOSE_SETTLE_TIMEOUT_MS = 80;

/** 首次发现工作区但客户端尚未完成布局水合时的退避重试间隔（毫秒） */
const WORKSPACE_RETRY_DELAYS_MS = [250, 600, 1_500, 3_000] as const;

/** 设置订阅或工作区流启动失败时的退避重试间隔（毫秒） */
const STREAM_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const;

/** 宿主内部持久化状态写入冲突时的最大重试次数 */
const MAX_HOST_STORAGE_CONFLICT_RETRIES = 4;

/** 内部自动布局状态 RPC 契约集合 */
const autoLayoutStateRpc = settingsRpc(autoLayoutStateSettings.id);

/**
 * 工作区自动布局偏好配置
 */
export interface AutoLayoutPreferences {
  /** 是否默认在 Explorer 栏中打开 Git 面板（不展开已隐藏的侧边栏） */
  autoOpenInExplorer: boolean;
  /** 是否自动关闭原生「更改 (Changes)」面板 */
  autoCloseNativeChanges: boolean;
}

/**
 * 持久化在本地设备或宿主桶上的已处理工作区集合结构
 */
export interface PersistedProcessedState {
  /** 已自动执行过“默认打开 Git 面板”的工作区 ID 列表 */
  opened: string[];
  /** 已自动执行过“关闭原生更改面板”的工作区 ID 列表 */
  closedChanges: string[];
}

/**
 * 已处理工作区集合的增量变更描述符（用于多端并发冲突重试时做无损合并而非整桶覆盖）
 */
export interface ProcessedStateDelta {
  /** 新增已执行过自动打开的工作区 ID */
  addOpened?: readonly string[];
  /** 移除已执行过自动打开记录的工作区 ID */
  removeOpened?: readonly string[];
  /** 是否清空全部自动打开记录 */
  clearOpened?: boolean;
  /** 新增已执行过自动关闭原生更改的工作区 ID */
  addClosedChanges?: readonly string[];
  /** 移除已执行过自动关闭记录的工作区 ID */
  removeClosedChanges?: readonly string[];
  /** 是否清空全部自动关闭记录 */
  clearClosedChanges?: boolean;
}

/**
 * 自动布局已处理集合的持久化存储适配器接口（支持跨宿主隔离、多安装隔离与并发增量合并）
 */
export interface AutoLayoutStorage {
  /** 按宿主标识读取已处理工作区集合 */
  load(hostScopeId: string): Promise<PersistedProcessedState | null> | PersistedProcessedState | null;
  /** 按宿主标识增量合并写入已处理工作区集合 */
  applyDelta(hostScopeId: string, delta: ProcessedStateDelta): Promise<void> | void;
}

/**
 * 桌面/Web 端存储辅助函数入参（由 index.client.tsx 从 client/web.ts 注入，避免在单测环境引入 react-native）
 */
export interface WebStorageBridge {
  /** 安全读取 Web localStorage（含可用性标记） */
  read<T>(key: string): { available: boolean; value: T | null };
  /** 安全写入 Web localStorage（返回是否写入成功） */
  write(key: string, value: unknown): boolean;
  /** 安全移除 Web localStorage 键（配额不足回退宿主存储时清理残留旧键） */
  remove(key: string): void;
  /** 获取回退到宿主存储时使用的平台分桶标识 */
  getPlatformBucket(): string;
}

/**
 * 单工作区布局自动调整的入参选项
 */
export interface ApplyWorkspaceLayoutOptions {
  /** 本次是否需要确保本插件的 Git 面板位于 Explorer 栏中 */
  needOpen: boolean;
  /** 本次是否需要关闭原生「更改 (Changes)」面板 */
  needCloseChanges: boolean;
  /** 已学习到的当前插件安装实例的限定 panelId（如 "git-panel/source-control"） */
  knownSourceControlPanelId?: string | null;
  /** 首次打开并确认当前插件安装实例的限定 panelId 时的回调 */
  onLearnSourceControlPanelId?: (panelId: string) => void;
  /** 等待异步关闭生效的观察超时毫秒数（可选，默认 80ms） */
  closeSettleTimeoutMs?: number;
}

/**
 * 单工作区布局自动调整的执行结果
 */
export interface ApplyWorkspaceLayoutResult {
  /** 客户端是否已识别该工作区（false 表示尚未加载或抛出 PluginWorkspaceUnavailableError） */
  workspaceReady: boolean;
  /** “确保 Git 面板在 Explorer 中”是否已达成（无需执行时为 true） */
  openedCompleted: boolean;
  /** “关闭原生更改面板”是否已实际达成（无需执行时为 true；若宿主返回未物化默认快照导致关闭为空操作则为 false） */
  closedChangesCompleted: boolean;
  /** 本次调用是否新打开或从主窗格移入了 Git 面板 */
  openedGitPanel: boolean;
  /** 本次调用是否实际移除了原生「更改」面板 */
  closedNativeChanges: boolean;
}

/**
 * 一键立即应用到全部工作区的汇总结果
 */
export interface ApplyAllWorkspacesSummary {
  /** 是否因执行途中关闭开关或插件卸载而取消 */
  cancelled: boolean;
  /** 扫描到的活跃工作区总数 */
  total: number;
  /** 本次全部目标动作均已完成的工作区数 */
  appliedCount: number;
  /** 尚未水合、未物化默认布局或发生错误而暂未完成的工作区数 */
  skippedCount: number;
  /** 本次新打开或移入 Git 面板的工作区数 */
  openedCount: number;
  /** 本次实际关闭原生「更改」面板的工作区数 */
  closedCount: number;
}

/**
 * 工作区自动布局协调器句柄
 */
export interface WorkspaceAutoLayoutController {
  /** 启动后台配置订阅与工作区自动布局监听（须在插件入口注册完面板后调用） */
  start(): void;
  /** 立即将指定偏好强制应用到当前宿主的全部活跃工作区 */
  applyAllNow(prefs: AutoLayoutPreferences): Promise<ApplyAllWorkspacesSummary>;
  /** 停止所有订阅、定时器与布局监听 */
  stop(): void;
}

/**
 * 待重试的工作区调度记录
 */
interface PendingWorkspaceTask {
  /** 退避定时器句柄 */
  timer: ReturnType<typeof setTimeout> | null;
  /** 布局变化监听卸载函数 */
  unsubLayout: (() => void) | null;
  /** 已重试次数 */
  attempt: number;
}

/**
 * 判断工作区是否为应跳过自动布局的后台、内部或归档中工作区
 */
function shouldSkipWorkspace(workspace: {
  background?: boolean;
  internal?: boolean;
  archivingAt?: string | null;
}): boolean {
  return Boolean(workspace.background || workspace.internal || workspace.archivingAt);
}

/**
 * 判断错误是否为 Paseo 工作区尚未就绪异常（兼容不同打包实例，不引入运行时跨端依赖）
 */
function isWorkspaceUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.name === "PluginWorkspaceUnavailableError";
}

/**
 * 判断标签页当前是否位于 Explorer 窗格中（排除主窗格与移动端全屏工作区浮层）
 */
function isTabInExplorer(state: PluginWorkspaceLayoutState, tab: PluginLayoutTab): boolean {
  if (tab.paneId === null) {
    return false;
  }
  return !state.panes.some((pane) => pane.kind === "main" && pane.tabIds.includes(tab.id));
}

/**
 * 规范化并按安全上限裁剪已处理工作区集合
 */
function normalizePersistedState(
  opened: Iterable<string>,
  closedChanges: Iterable<string>,
): PersistedProcessedState {
  const dedupeAndTrim = (items: Iterable<string>): string[] => {
    const unique = Array.from(
      new Set(Array.from(items).filter((v): v is string => typeof v === "string")),
    );
    return unique.length > MAX_PERSISTED_WORKSPACE_IDS
      ? unique.slice(unique.length - MAX_PERSISTED_WORKSPACE_IDS)
      : unique;
  };
  return {
    opened: dedupeAndTrim(opened),
    closedChanges: dedupeAndTrim(closedChanges),
  };
}

/**
 * 将增量变更无损合并到指定基础快照上，返回合并后的规范化集合
 */
export function mergeProcessedStateDelta(
  base: PersistedProcessedState | null | undefined,
  delta: ProcessedStateDelta,
): PersistedProcessedState {
  const opened = new Set<string>(delta.clearOpened ? [] : (base?.opened ?? []));
  const closedChanges = new Set<string>(
    delta.clearClosedChanges ? [] : (base?.closedChanges ?? []),
  );

  if (delta.removeOpened) {
    for (let i = 0; i < delta.removeOpened.length; i++) {
      opened.delete(delta.removeOpened[i]);
    }
  }
  if (delta.addOpened) {
    for (let i = 0; i < delta.addOpened.length; i++) {
      opened.add(delta.addOpened[i]);
    }
  }

  if (delta.removeClosedChanges) {
    for (let i = 0; i < delta.removeClosedChanges.length; i++) {
      closedChanges.delete(delta.removeClosedChanges[i]);
    }
  }
  if (delta.addClosedChanges) {
    for (let i = 0; i < delta.addClosedChanges.length; i++) {
      closedChanges.add(delta.addClosedChanges[i]);
    }
  }

  return normalizePersistedState(opened, closedChanges);
}

/**
 * 判断增量对象是否包含实质变更
 */
function isDeltaEmpty(delta: ProcessedStateDelta): boolean {
  return (
    !delta.clearOpened &&
    !delta.clearClosedChanges &&
    (!delta.addOpened || delta.addOpened.length === 0) &&
    (!delta.removeOpened || delta.removeOpened.length === 0) &&
    (!delta.addClosedChanges || delta.addClosedChanges.length === 0) &&
    (!delta.removeClosedChanges || delta.removeClosedChanges.length === 0)
  );
}

/**
 * 生成随机安装隔离标识（用于区分同一 Daemon 下通过 --id 挂载的多个插件安装实例）
 */
function generateInstallationScopeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 创建跨平台自动布局状态存储适配器：
 * - 通过当前安装实例专属的 `auto-layout-state` 文档获取或生成稳定 `installationScopeId`，
 *   与 `hostScopeId` 组合作为 Web `localStorage` 键，彻底避免多宿主与同 Daemon 多 `--id` 实例串键；
 * - 写入采用增量合并（delta merge），避免多客户端并发冲突重试时整桶覆盖丢记录；
 * - 当 `localStorage` 不可用（移动端原生端、禁用站点存储或配额溢出）时自动回退至宿主内部设置文档，
 *   并在配额回退时清理残留 Web 旧键、重载时能自动从宿主回读。
 */
export function createHybridAutoLayoutStorage(
  client: PluginClientContext,
  webBridge: WebStorageBridge,
): AutoLayoutStorage {
  let hostWriteChain: Promise<void> = Promise.resolve();
  let cachedInstallScopeId: string | null = null;
  let installScopePromise: Promise<string> | null = null;
  let preferHostFallback = false;

  /** 读取当前安装实例专属文档（返回原始状态与 revision） */
  const readHostDocument = async () => {
    const result = await client.rpc(autoLayoutStateRpc.read, {});
    if (result.status !== "ready") return null;
    const parsed = autoLayoutStateSchema.safeParse(result.values);
    return {
      revision: result.revision,
      data: parsed.success ? parsed.data : { installationScopeId: "", buckets: {} },
    };
  };

  /** 确保获得当前安装实例唯一的稳定隔离标识（仅在启用自动布局后按需初始化一次） */
  const ensureInstallationScopeId = async (): Promise<string> => {
    if (cachedInstallScopeId) return cachedInstallScopeId;
    if (installScopePromise) return installScopePromise;

    installScopePromise = (async () => {
      const candidate = generateInstallationScopeId();
      for (let attempt = 0; attempt <= MAX_HOST_STORAGE_CONFLICT_RETRIES; attempt++) {
        try {
          const doc = await readHostDocument();
          if (!doc) break;
          if (doc.data.installationScopeId) {
            cachedInstallScopeId = doc.data.installationScopeId;
            return cachedInstallScopeId;
          }
          const writeRes = await client.rpc(autoLayoutStateRpc.write, {
            revision: doc.revision,
            values: {
              installationScopeId: candidate,
              buckets: doc.data.buckets,
            },
          });
          if (writeRes.status === "saved") {
            cachedInstallScopeId = candidate;
            return candidate;
          }
          if (writeRes.status !== "conflict") break;
        } catch {
          break;
        }
      }
      cachedInstallScopeId = "default";
      return cachedInstallScopeId;
    })().finally(() => {
      installScopePromise = null;
    });

    return installScopePromise;
  };

  /** 从宿主内部设置文档读取当前平台桶 */
  const readBucketFromHost = async (): Promise<PersistedProcessedState | null> => {
    try {
      const doc = await readHostDocument();
      if (!doc) return null;
      if (doc.data.installationScopeId && !cachedInstallScopeId) {
        cachedInstallScopeId = doc.data.installationScopeId;
      }
      const bucket = doc.data.buckets[webBridge.getPlatformBucket()];
      return bucket ? normalizePersistedState(bucket.opened, bucket.closedChanges) : null;
    } catch {
      return null;
    }
  };

  /** 以增量合并方式写入宿主内部设置文档（冲突重试时重读最新桶并重新叠加增量，避免并发丢记录） */
  const writeDeltaToHost = (
    delta: ProcessedStateDelta,
    seedFromWeb?: PersistedProcessedState | null,
  ): Promise<void> => {
    const bucketKey = webBridge.getPlatformBucket();
    const run = async () => {
      for (let attempt = 0; attempt <= MAX_HOST_STORAGE_CONFLICT_RETRIES; attempt++) {
        try {
          const doc = await readHostDocument();
          if (!doc) return;
          const existingBuckets: Record<string, AutoLayoutBucket> = { ...doc.data.buckets };
          const currentBucket = existingBuckets[bucketKey] ?? { opened: [], closedChanges: [] };
          // 若是从 Web 配额回退迁移过来，先保留原有 Web 条目再叠加最新增量
          const combinedBase = seedFromWeb
            ? normalizePersistedState(
                [...currentBucket.opened, ...seedFromWeb.opened],
                [...currentBucket.closedChanges, ...seedFromWeb.closedChanges],
              )
            : currentBucket;
          const merged = mergeProcessedStateDelta(combinedBase, delta);
          existingBuckets[bucketKey] = {
            opened: merged.opened,
            closedChanges: merged.closedChanges,
          };
          const installId = doc.data.installationScopeId || cachedInstallScopeId || generateInstallationScopeId();
          const writeResult = await client.rpc(autoLayoutStateRpc.write, {
            revision: doc.revision,
            values: {
              installationScopeId: installId,
              buckets: existingBuckets,
            },
          });
          if (writeResult.status === "saved") {
            if (!cachedInstallScopeId) {
              cachedInstallScopeId = installId;
            }
            return;
          }
          if (writeResult.status !== "conflict") {
            return;
          }
        } catch {
          return;
        }
      }
    };

    hostWriteChain = hostWriteChain.then(run, run);
    return hostWriteChain;
  };

  const buildStorageKey = async (hostScopeId: string): Promise<string> => {
    const installId = await ensureInstallationScopeId();
    return `${AUTO_LAYOUT_STORAGE_KEY_PREFIX}${hostScopeId}:${installId}`;
  };

  return {
    async load(hostScopeId: string): Promise<PersistedProcessedState | null> {
      const storageKey = await buildStorageKey(hostScopeId);
      if (!preferHostFallback) {
        const webRes = webBridge.read<Partial<PersistedProcessedState>>(storageKey);
        if (webRes.available && webRes.value) {
          return normalizePersistedState(
            Array.isArray(webRes.value.opened) ? webRes.value.opened : [],
            Array.isArray(webRes.value.closedChanges) ? webRes.value.closedChanges : [],
          );
        }
        if (!webRes.available) {
          preferHostFallback = true;
          return readBucketFromHost();
        }
        // Web 可读但值为空：兼容上一轮因配额不足回退写入宿主存储的场景，尝试从宿主回读
        const hostFallback = await readBucketFromHost();
        if (
          hostFallback &&
          (hostFallback.opened.length > 0 || hostFallback.closedChanges.length > 0)
        ) {
          preferHostFallback = true;
          return hostFallback;
        }
        return null;
      }
      return readBucketFromHost();
    },

    async applyDelta(hostScopeId: string, delta: ProcessedStateDelta): Promise<void> {
      if (isDeltaEmpty(delta)) return;
      const storageKey = await buildStorageKey(hostScopeId);
      if (!preferHostFallback) {
        const webRes = webBridge.read<Partial<PersistedProcessedState>>(storageKey);
        if (webRes.available) {
          const currentWeb = webRes.value
            ? normalizePersistedState(
                Array.isArray(webRes.value.opened) ? webRes.value.opened : [],
                Array.isArray(webRes.value.closedChanges) ? webRes.value.closedChanges : [],
              )
            : null;
          const merged = mergeProcessedStateDelta(currentWeb, delta);
          if (webBridge.write(storageKey, merged)) {
            return;
          }
          // 写入失败（如配额不足）：清理残留旧 Web 键并无损迁移到宿主内部存储
          preferHostFallback = true;
          webBridge.remove(storageKey);
          await writeDeltaToHost(delta, currentWeb);
          return;
        }
        preferHostFallback = true;
      }
      await writeDeltaToHost(delta);
    },
  };
}

/**
 * 观察异步 `layout.close(...)` 是否真实移除了目标 `paseo/changes` 标签：
 * - 若同步已移除则立即返回（0ms）；
 * - 若 Paseo 宿主走异步 `closeTab`（微任务内完成），通过 `layout.subscribe` 立即捕捉并返回成功；
 * - 若等待超时仍残留（例如命中 Paseo 未物化默认快照导致关闭为空操作），返回未完成以便后续被动监听补齐。
 */
async function waitForTabsRemoved(
  layout: PluginWorkspaceLayout,
  targetIds: readonly string[],
  timeoutMs: number,
): Promise<{ removedCount: number; allRemoved: boolean }> {
  const targetSet = new Set(targetIds);
  const countRemaining = () =>
    layout.get().tabs.filter((tab) => targetSet.has(tab.id)).length;

  const initialRemaining = countRemaining();
  if (initialRemaining === 0) {
    return { removedCount: targetIds.length, allRemoved: true };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsub: (() => void) | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
      const remaining = countRemaining();
      resolve({
        removedCount: Math.max(0, targetIds.length - remaining),
        allRemoved: remaining === 0,
      });
    };

    const check = () => {
      if (countRemaining() === 0) {
        finish();
      }
    };

    unsub = layout.subscribe(check);
    // 兼顾异步关闭未立即触发 subscribe 或在同一微任务队列内完成的场景
    queueMicrotask(check);
    timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * 对单个工作区执行 Explorer 自动布局：
 * 1. 若需要确保本插件 Git 面板在 Explorer 栏：
 *    - 通过宿主自身的裸 `source-control` 解析精确识别当前插件安装实例（不误匹配其他插件的 `source-control`）；
 *    - 若标签已开在主窗格，则使用 `move` 迁入 Explorer 栏；
 *    - 若尚未打开，则优先按“先开后关”在 Explorer 栏打开；
 * 2. 若需要关闭原生 `paseo/changes`，调用关闭后等待 Paseo 异步 `closeTab` 结算并复核快照确认标签已真实移除
 *    （若命中未物化默认快照导致关闭为空操作，则返回 `closedChangesCompleted=false`，交由被动监听等待落地后关闭）；
 * 3. 严格遵守“不要默认展开”：若原本 Explorer 处于隐藏状态，执行后若意外被展开则立即重新隐藏。
 */
export async function applyAutoLayoutToWorkspace(
  layout: PluginWorkspaceLayout,
  options: ApplyWorkspaceLayoutOptions,
): Promise<ApplyWorkspaceLayoutResult> {
  if (!options.needOpen && !options.needCloseChanges) {
    return {
      workspaceReady: true,
      openedCompleted: true,
      closedChangesCompleted: true,
      openedGitPanel: false,
      closedNativeChanges: false,
    };
  }

  const before = layout.get();
  // 客户端尚未水合该工作区时 get() 返回空列表，延后重试
  if (before.tabs.length === 0 && before.panes.length === 0) {
    return {
      workspaceReady: false,
      openedCompleted: !options.needOpen,
      closedChangesCompleted: !options.needCloseChanges,
      openedGitPanel: false,
      closedNativeChanges: false,
    };
  }

  const wasExplorerVisible = before.explorer.visible;
  const explorerPane = before.panes.find((pane) => pane.kind === "explorer") ?? null;
  const initialChangesTabs = before.tabs.filter((tab) => tab.panelId === "paseo/changes");
  const changesWasActiveInExplorer = Boolean(
    wasExplorerVisible &&
      explorerPane &&
      initialChangesTabs.some((tab) => tab.id === explorerPane.activeTabId),
  );

  let openedCompleted = !options.needOpen;
  let closedChangesCompleted = !options.needCloseChanges;
  let openedGitPanel = false;
  let closedNativeChanges = false;

  try {
    const knownPanelId = options.knownSourceControlPanelId ?? null;
    const knownOwnTab = knownPanelId
      ? before.tabs.find((tab) => tab.panelId === knownPanelId) ?? null
      : null;

    if (options.needOpen) {
      if (knownOwnTab && isTabInExplorer(before, knownOwnTab)) {
        openedCompleted = true;
        if (options.needCloseChanges && wasExplorerVisible && changesWasActiveInExplorer) {
          layout.open(
            { panelId: "source-control" },
            { placement: { type: "explorer" }, intent: "reveal" },
          );
        }
      } else if (knownOwnTab) {
        layout.move(knownOwnTab.id, { type: "explorer" });
        if (wasExplorerVisible && changesWasActiveInExplorer) {
          layout.open(
            { panelId: "source-control" },
            { placement: { type: "explorer" }, intent: "reveal" },
          );
        }
        const afterMove = layout.get();
        const movedTab = afterMove.tabs.find((tab) => tab.id === knownOwnTab.id) ?? null;
        openedCompleted = Boolean(movedTab && isTabInExplorer(afterMove, movedTab));
        openedGitPanel = openedCompleted;
      } else {
        const beforeTabIds = new Set(before.tabs.map((tab) => tab.id));
        const beforeExplorerTabIds = new Set(
          before.tabs.filter((tab) => isTabInExplorer(before, tab)).map((tab) => tab.id),
        );
        const initialIntent =
          knownPanelId !== null && wasExplorerVisible && changesWasActiveInExplorer
            ? "reveal"
            : "background";
        const loc = layout.open(
          { panelId: "source-control" },
          { placement: { type: "explorer" }, intent: initialIntent },
        );
        const afterOpen = layout.get();
        const openedTab = afterOpen.tabs.find((tab) => tab.id === loc.tabId) ?? null;
        if (openedTab) {
          options.onLearnSourceControlPanelId?.(openedTab.panelId);
          if (!isTabInExplorer(afterOpen, openedTab)) {
            layout.move(openedTab.id, { type: "explorer" });
          }
        }
        if (wasExplorerVisible && changesWasActiveInExplorer && initialIntent === "background") {
          layout.open(
            { panelId: "source-control" },
            { placement: { type: "explorer" }, intent: "reveal" },
          );
        }
        const afterPlace = layout.get();
        const placedTab = afterPlace.tabs.find((tab) => tab.id === loc.tabId) ?? null;
        openedCompleted = Boolean(placedTab && isTabInExplorer(afterPlace, placedTab));
        openedGitPanel =
          openedCompleted &&
          (!beforeTabIds.has(loc.tabId) || !beforeExplorerTabIds.has(loc.tabId));
      }
    } else if (
      options.needCloseChanges &&
      knownOwnTab &&
      isTabInExplorer(before, knownOwnTab) &&
      wasExplorerVisible &&
      changesWasActiveInExplorer
    ) {
      layout.open(
        { panelId: "source-control" },
        { placement: { type: "explorer" }, intent: "reveal" },
      );
    }

    // 同步/异步关闭前先确保原本隐藏的 Explorer 不被打开动作意外展开
    if (!wasExplorerVisible && layout.get().explorer.visible) {
      layout.explorer.hide();
    }

    // 重新读取布局快照并关闭所有原生 paseo/changes 标签，等待宿主异步关闭结算后再核验结果
    if (options.needCloseChanges) {
      const beforeClose = layout.get();
      const changesTabs = beforeClose.tabs.filter((tab) => tab.panelId === "paseo/changes");
      if (changesTabs.length === 0) {
        closedChangesCompleted = true;
      } else {
        const closingIds = changesTabs.map((tab) => tab.id);
        for (let i = 0; i < closingIds.length; i++) {
          layout.close(closingIds[i]);
        }
        const settled = await waitForTabsRemoved(
          layout,
          closingIds,
          options.closeSettleTimeoutMs ?? CLOSE_SETTLE_TIMEOUT_MS,
        );
        closedNativeChanges = settled.removedCount > 0;
        closedChangesCompleted = settled.allRemoved;
      }
    }

    // 最终兜底：确保异步关闭结束后隐藏态 Explorer 依然保持隐藏
    if (!wasExplorerVisible && layout.get().explorer.visible) {
      layout.explorer.hide();
    }
  } catch (error) {
    if (isWorkspaceUnavailableError(error)) {
      return {
        workspaceReady: false,
        openedCompleted: !options.needOpen,
        closedChangesCompleted: !options.needCloseChanges,
        openedGitPanel: false,
        closedNativeChanges: false,
      };
    }
    throw error;
  }

  return {
    workspaceReady: true,
    openedCompleted,
    closedChangesCompleted,
    openedGitPanel,
    closedNativeChanges,
  };
}

/**
 * 分页拉取当前宿主的全部活跃工作区 ID，支持中途取消检测、重连快照回调与翻页异常时的流句柄自动释放
 */
async function fetchActiveWorkspaceIds(
  paseo: PluginClientContext["paseo"],
  options: {
    /** 是否同时建立工作区变更订阅流 */
    withSubscription: boolean;
    /** 取消判定回调（每页请求前后均检查，避免关闭开关后继续翻页或泄漏流） */
    isCancelled: () => boolean;
    /** 断线重连后收到服务端新快照时的回调（补扫断线期间新建的工作区） */
    onReconnectSnapshot?: (ids: string[]) => void;
  },
): Promise<{
  /** 活跃工作区 ID 列表 */
  ids: string[];
  /** 当 withSubscription=true 时返回底层流订阅句柄（含快照监听清理） */
  releaseSubscription: (() => void) | null;
  /** 是否在翻页过程中被取消 */
  cancelled: boolean;
}> {
  if (options.isCancelled()) {
    return { ids: [], releaseSubscription: null, cancelled: true };
  }

  const collectEntries = (
    entries: readonly { id: string; background?: boolean; internal?: boolean; archivingAt?: string | null }[],
    seen: Set<string>,
    out: string[],
  ) => {
    for (let i = 0; i < entries.length; i++) {
      const ws = entries[i];
      if (!shouldSkipWorkspace(ws) && !seen.has(ws.id)) {
        seen.add(ws.id);
        out.push(ws.id);
      }
    }
  };

  const fetchRemainingPages = async (
    initialCursor: string | null,
    seenIds: Set<string>,
    outIds: string[],
  ): Promise<boolean> => {
    const seenCursors = new Set<string>();
    let cursor = initialCursor;
    while (cursor && !seenCursors.has(cursor)) {
      if (options.isCancelled()) {
        return false;
      }
      seenCursors.add(cursor);
      const nextPage = await paseo.workspaces.list({ page: { limit: 200, cursor } });
      if (options.isCancelled()) {
        return false;
      }
      collectEntries(nextPage.entries, seenIds, outIds);
      cursor = nextPage.pageInfo.hasMore ? nextPage.pageInfo.nextCursor : null;
    }
    return !options.isCancelled();
  };

  let releaseSubscription: (() => void) | null = null;
  let unsubSnapshot: (() => void) | null = null;

  const releaseAll = () => {
    if (unsubSnapshot) {
      unsubSnapshot();
      unsubSnapshot = null;
    }
    if (releaseSubscription) {
      const fn = releaseSubscription;
      releaseSubscription = null;
      fn();
    }
  };

  const firstPage = options.withSubscription
    ? await paseo.workspaces.list({ subscribe: {}, page: { limit: 200 } })
    : await paseo.workspaces.list({ page: { limit: 200 } });

  if ("subscription" in firstPage && firstPage.subscription) {
    const owned = firstPage.subscription;
    releaseSubscription = () => {
      void owned.release().catch(() => {});
    };

    if (options.isCancelled()) {
      releaseAll();
      return { ids: [], releaseSubscription: null, cancelled: true };
    }

    // 监听 OwnedSubscription 重连快照，补扫断线期间创建且未经过增量事件到达的工作区
    if (options.onReconnectSnapshot && typeof owned.subscribe === "function") {
      const initialSubId = firstPage.subscriptionId ?? owned.subscriptionId ?? null;
      let skippedInitialReplay = false;
      let reconnectEpoch = 0;
      const onReconnect = options.onReconnectSnapshot;
      unsubSnapshot = owned.subscribe({
        snapshot(snap) {
          if (options.isCancelled()) return;
          // 跳过刚挂订阅时立即回放的同代首屏快照（外层即将处理）
          if (!skippedInitialReplay && snap.subscriptionId === initialSubId) {
            skippedInitialReplay = true;
            return;
          }
          skippedInitialReplay = true;
          const curReconnect = ++reconnectEpoch;
          const snapIds: string[] = [];
          const snapSeen = new Set<string>();
          collectEntries(snap.entries, snapSeen, snapIds);
          if (!snap.pageInfo.hasMore || !snap.pageInfo.nextCursor) {
            onReconnect(snapIds);
            return;
          }
          void fetchRemainingPages(snap.pageInfo.nextCursor, snapSeen, snapIds)
            .then((completed) => {
              if (completed && curReconnect === reconnectEpoch && !options.isCancelled()) {
                onReconnect(snapIds);
              }
            })
            .catch(() => {});
        },
        update() {},
      });
    }
  }

  if (options.isCancelled()) {
    releaseAll();
    return { ids: [], releaseSubscription: null, cancelled: true };
  }

  const ids: string[] = [];
  const seenIds = new Set<string>();

  try {
    collectEntries(firstPage.entries, seenIds, ids);
    const initialCursor = firstPage.pageInfo.hasMore ? firstPage.pageInfo.nextCursor : null;
    const completed = await fetchRemainingPages(initialCursor, seenIds, ids);
    if (!completed) {
      releaseAll();
      return { ids: [], releaseSubscription: null, cancelled: true };
    }
  } catch (error) {
    releaseAll();
    throw error;
  }

  return {
    ids,
    releaseSubscription: releaseSubscription ? releaseAll : null,
    cancelled: false,
  };
}

/**
 * 创建工作区自动布局后台协调器（每宿主实例独立隔离，支持异步关闭确认、重连快照补扫、并发增量存储与取消保护）
 */
export function createWorkspaceAutoLayoutController(
  client: PluginClientContext,
  storage?: AutoLayoutStorage,
): WorkspaceAutoLayoutController {
  const openedIds = new Set<string>();
  const closedChangesIds = new Set<string>();
  /** 记录实时事件将工作区标为跳过（归档/后台/删除）时的事件版本号，防止旧分页结果回退覆盖 */
  const skippedSinceVersion = new Map<string, number>();
  const pendingTasks = new Map<string, PendingWorkspaceTask>();
  /** 正在异步执行 applyAutoLayoutToWorkspace 的工作区，避免同工作区并发重复触发 close/open */
  const inFlightWorkspaces = new Set<string>();
  /** 异步执行期间又触发了布局变化、结束后需补跑一轮的工作区集合 */
  const rescheduleWorkspaces = new Set<string>();

  let disposed = false;
  let started = false;
  let hasInitialSettings = false;
  let currentHostScopeId: string | null = null;
  let loadedHostScopeId: string | null = null;
  let ownSourceControlPanelId: string | null = null;
  let prefs: AutoLayoutPreferences = {
    autoOpenInExplorer: false,
    autoCloseNativeChanges: false,
  };

  let stopSettingsSub: (() => void) | null = null;
  let settingsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let settingsRetryAttempt = 0;

  let stopWorkspaceEvents: (() => void) | null = null;
  let releaseWorkspaceStream: (() => void) | null = null;
  let watcherRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let watcherRetryAttempt = 0;
  let watcherReady = false;
  let workspaceWatcherEpoch = 0;

  /** 实时工作区事件单调版本号 */
  let wsEventVersion = 0;
  /** 每次设置事件或卸载递增，用于淘汰挂起的异步配置加载 */
  let settingsEventEpoch = 0;
  /** 每次收到 autoOpenInExplorer=false 或停止控制器递增，封死「立即应用」在首帧前的取消空窗 */
  let openCancelEpoch = 0;
  /** 每次收到 autoCloseNativeChanges=false 或停止控制器递增，封死「立即应用」在首帧前的取消空窗 */
  let closeCancelEpoch = 0;

  /** 清理设置订阅重试定时器 */
  const clearSettingsRetry = () => {
    if (settingsRetryTimer) {
      clearTimeout(settingsRetryTimer);
      settingsRetryTimer = null;
    }
  };

  /** 清理工作区监听启动重试定时器 */
  const clearWatcherRetry = () => {
    if (watcherRetryTimer) {
      clearTimeout(watcherRetryTimer);
      watcherRetryTimer = null;
    }
  };

  /** 清理单个工作区的重试定时器与布局监听 */
  const clearPendingTask = (workspaceId: string) => {
    const task = pendingTasks.get(workspaceId);
    if (!task) return;
    if (task.timer) {
      clearTimeout(task.timer);
    }
    if (task.unsubLayout) {
      task.unsubLayout();
    }
    pendingTasks.delete(workspaceId);
  };

  /** 清理全部待重试任务 */
  const clearAllPendingTasks = () => {
    for (const workspaceId of Array.from(pendingTasks.keys())) {
      clearPendingTask(workspaceId);
    }
    rescheduleWorkspaces.clear();
  };

  /** 将增量状态提交给持久化存储适配器 */
  const persistDelta = (delta: ProcessedStateDelta) => {
    if (!storage || !currentHostScopeId || isDeltaEmpty(delta)) return;
    void Promise.resolve(storage.applyDelta(currentHostScopeId, delta)).catch(() => {});
  };

  /** 按需为当前宿主加载持久化已处理集合（仅首次收到该 hostScopeId 时执行） */
  const ensureProcessedSetsLoaded = async (hostScopeId: string): Promise<void> => {
    if (!storage || loadedHostScopeId === hostScopeId) {
      return;
    }
    const saved = await Promise.resolve(storage.load(hostScopeId)).catch(() => null);
    if (disposed || currentHostScopeId !== hostScopeId) {
      return;
    }
    openedIds.clear();
    closedChangesIds.clear();
    if (saved) {
      for (let i = 0; i < saved.opened.length; i++) {
        openedIds.add(saved.opened[i]);
      }
      for (let i = 0; i < saved.closedChanges.length; i++) {
        closedChangesIds.add(saved.closedChanges[i]);
      }
    }
    loadedHostScopeId = hostScopeId;
  };

  /** 判断某工作区在指定拉取起点之后是否已被实时事件标记跳过（归档/后台/删除） */
  const isSkippedSince = (workspaceId: string, fetchStartVersion: number): boolean => {
    const skippedVer = skippedSinceVersion.get(workspaceId);
    return skippedVer !== undefined && skippedVer > fetchStartVersion;
  };

  /** 停止工作区列表与事件监听 */
  const stopWorkspaceWatcher = () => {
    workspaceWatcherEpoch += 1;
    watcherReady = false;
    watcherRetryAttempt = 0;
    clearWatcherRetry();
    clearAllPendingTasks();
    if (stopWorkspaceEvents) {
      stopWorkspaceEvents();
      stopWorkspaceEvents = null;
    }
    if (releaseWorkspaceStream) {
      releaseWorkspaceStream();
      releaseWorkspaceStream = null;
    }
  };

  /**
   * 尝试对单个工作区应用当前已开启但尚未处理过的自动布局项；
   * 使用 inFlightWorkspaces 防重入，避免异步 closeTab 结算期间被同一工作区的多次事件重复触发。
   */
  const scheduleWorkspace = (workspaceId: string, attempt = 0) => {
    if (disposed || skippedSinceVersion.has(workspaceId)) {
      clearPendingTask(workspaceId);
      return;
    }

    const needOpen = prefs.autoOpenInExplorer && !openedIds.has(workspaceId);
    const needCloseChanges = prefs.autoCloseNativeChanges && !closedChangesIds.has(workspaceId);
    if (!needOpen && !needCloseChanges) {
      clearPendingTask(workspaceId);
      return;
    }

    if (inFlightWorkspaces.has(workspaceId)) {
      rescheduleWorkspaces.add(workspaceId);
      return;
    }

    const layout = client.workspaceLayout(workspaceId);
    const startEpoch = workspaceWatcherEpoch;
    inFlightWorkspaces.add(workspaceId);

    void applyAutoLayoutToWorkspace(layout, {
      needOpen,
      needCloseChanges,
      knownSourceControlPanelId: ownSourceControlPanelId,
      onLearnSourceControlPanelId: (panelId) => {
        ownSourceControlPanelId = panelId;
      },
    })
      .then((result) => {
        inFlightWorkspaces.delete(workspaceId);
        if (disposed || startEpoch !== workspaceWatcherEpoch || skippedSinceVersion.has(workspaceId)) {
          rescheduleWorkspaces.delete(workspaceId);
          clearPendingTask(workspaceId);
          return;
        }

        const delta: ProcessedStateDelta = {};
        if (result.workspaceReady) {
          if (needOpen && result.openedCompleted && !openedIds.has(workspaceId)) {
            openedIds.add(workspaceId);
            delta.addOpened = [workspaceId];
          }
          if (
            needCloseChanges &&
            result.closedChangesCompleted &&
            !closedChangesIds.has(workspaceId)
          ) {
            closedChangesIds.add(workspaceId);
            delta.addClosedChanges = [workspaceId];
          }
          persistDelta(delta);
        }

        const allDone =
          result.workspaceReady && result.openedCompleted && result.closedChangesCompleted;
        if (allDone) {
          rescheduleWorkspaces.delete(workspaceId);
          clearPendingTask(workspaceId);
          return;
        }

        const shouldRetryImmediately = rescheduleWorkspaces.delete(workspaceId);
        if (shouldRetryImmediately) {
          scheduleWorkspace(workspaceId, attempt + 1);
          return;
        }

        // 尚未完成（工作区未水合，或命中 Paseo 未物化默认快照）：挂布局监听等待落地
        const existing = pendingTasks.get(workspaceId);
        if (existing?.timer) {
          clearTimeout(existing.timer);
          existing.timer = null;
        }

        let unsubLayout = existing?.unsubLayout ?? null;
        if (!unsubLayout) {
          unsubLayout = layout.subscribe(() => {
            scheduleWorkspace(workspaceId, attempt + 1);
          });
        }

        const delay = !result.workspaceReady ? WORKSPACE_RETRY_DELAYS_MS[attempt] : undefined;
        const timer =
          delay !== undefined
            ? setTimeout(() => {
                scheduleWorkspace(workspaceId, attempt + 1);
              }, delay)
            : null;

        pendingTasks.set(workspaceId, {
          timer,
          unsubLayout,
          attempt,
        });
      })
      .catch(() => {
        inFlightWorkspaces.delete(workspaceId);
        rescheduleWorkspaces.delete(workspaceId);
        clearPendingTask(workspaceId);
      });
  };

  /** 启动工作区新增订阅、重连快照监听并扫描所有现有活跃工作区（失败时彻底重置并退避重试） */
  const ensureWorkspaceWatcher = () => {
    if (disposed || stopWorkspaceEvents) return;
    clearWatcherRetry();
    const epoch = ++workspaceWatcherEpoch;

    stopWorkspaceEvents = client.paseo.workspaces.subscribe((update) => {
      if (disposed || epoch !== workspaceWatcherEpoch) return;
      wsEventVersion += 1;
      if (update.kind === "remove") {
        skippedSinceVersion.set(update.id, wsEventVersion);
        clearPendingTask(update.id);
        const delta: ProcessedStateDelta = {};
        if (openedIds.delete(update.id)) delta.removeOpened = [update.id];
        if (closedChangesIds.delete(update.id)) delta.removeClosedChanges = [update.id];
        persistDelta(delta);
        return;
      }
      if (update.kind === "upsert") {
        if (shouldSkipWorkspace(update.workspace)) {
          skippedSinceVersion.set(update.workspace.id, wsEventVersion);
          clearPendingTask(update.workspace.id);
          return;
        }
        skippedSinceVersion.delete(update.workspace.id);
        scheduleWorkspace(update.workspace.id);
      }
    });

    const fetchStartVersion = wsEventVersion;
    void fetchActiveWorkspaceIds(client.paseo, {
      withSubscription: true,
      isCancelled: () => disposed || epoch !== workspaceWatcherEpoch,
      onReconnectSnapshot: (reconnectIds) => {
        if (disposed || epoch !== workspaceWatcherEpoch) return;
        for (let i = 0; i < reconnectIds.length; i++) {
          const wsId = reconnectIds[i];
          if (!skippedSinceVersion.has(wsId)) {
            scheduleWorkspace(wsId);
          }
        }
      },
    })
      .then(({ ids, releaseSubscription, cancelled }) => {
        if (cancelled || disposed || epoch !== workspaceWatcherEpoch) {
          releaseSubscription?.();
          return;
        }
        releaseWorkspaceStream = releaseSubscription;
        watcherReady = true;
        watcherRetryAttempt = 0;
        for (let i = 0; i < ids.length; i++) {
          const wsId = ids[i];
          if (isSkippedSince(wsId, fetchStartVersion)) {
            continue;
          }
          skippedSinceVersion.delete(wsId);
          scheduleWorkspace(wsId);
        }
      })
      .catch(() => {
        if (disposed || epoch !== workspaceWatcherEpoch) return;
        if (stopWorkspaceEvents) {
          stopWorkspaceEvents();
          stopWorkspaceEvents = null;
        }
        watcherReady = false;
        const delay = STREAM_RETRY_DELAYS_MS[watcherRetryAttempt];
        if (delay !== undefined && (prefs.autoOpenInExplorer || prefs.autoCloseNativeChanges)) {
          watcherRetryAttempt += 1;
          watcherRetryTimer = setTimeout(() => {
            watcherRetryTimer = null;
            if (!disposed && (prefs.autoOpenInExplorer || prefs.autoCloseNativeChanges)) {
              ensureWorkspaceWatcher();
            }
          }, delay);
        }
      });
  };

  /** 响应服务端推送的最新自动布局开关状态 */
  const handleSettingsUpdate = async (next: LayoutSettingsEvent) => {
    if (disposed) return;
    settingsRetryAttempt = 0;
    clearSettingsRetry();

    // 先同步推进关闭态取消纪元，封死首帧尚未到达时挂起的「立即应用」取消空窗
    if (!next.autoOpenInExplorer) {
      openCancelEpoch += 1;
    }
    if (!next.autoCloseNativeChanges) {
      closeCancelEpoch += 1;
    }

    const eventEpoch = ++settingsEventEpoch;
    const prevHostScope = currentHostScopeId;
    const prevPrefs = prefs;
    const wasInitialized = hasInitialSettings;
    currentHostScopeId = next.hostScopeId;

    await ensureProcessedSetsLoaded(next.hostScopeId);
    if (disposed || eventEpoch !== settingsEventEpoch) return;

    const delta: ProcessedStateDelta = {};
    if (!next.autoOpenInExplorer && openedIds.size > 0) {
      openedIds.clear();
      delta.clearOpened = true;
    }
    if (!next.autoCloseNativeChanges && closedChangesIds.size > 0) {
      closedChangesIds.clear();
      delta.clearClosedChanges = true;
    }
    persistDelta(delta);

    const layoutPrefsChanged =
      !wasInitialized ||
      prevHostScope !== next.hostScopeId ||
      prevPrefs.autoOpenInExplorer !== next.autoOpenInExplorer ||
      prevPrefs.autoCloseNativeChanges !== next.autoCloseNativeChanges;

    prefs = {
      autoOpenInExplorer: next.autoOpenInExplorer,
      autoCloseNativeChanges: next.autoCloseNativeChanges,
    };
    hasInitialSettings = true;

    const anyEnabled = prefs.autoOpenInExplorer || prefs.autoCloseNativeChanges;
    if (!anyEnabled) {
      stopWorkspaceWatcher();
      return;
    }

    // 保存字体、配色等无关设置时直接跳过冗余的全量工作区翻页扫描
    if (!layoutPrefsChanged && watcherReady) {
      return;
    }

    if (!stopWorkspaceEvents) {
      ensureWorkspaceWatcher();
      return;
    }

    // 监听已在运行且开启了另一项开关：补扫一次当前所有活跃工作区
    const scanEpoch = workspaceWatcherEpoch;
    const fetchStartVersion = wsEventVersion;
    void fetchActiveWorkspaceIds(client.paseo, {
      withSubscription: false,
      isCancelled: () => disposed || scanEpoch !== workspaceWatcherEpoch,
    })
      .then(({ ids, cancelled }) => {
        if (cancelled || disposed || scanEpoch !== workspaceWatcherEpoch) return;
        for (let i = 0; i < ids.length; i++) {
          const wsId = ids[i];
          if (isSkippedSince(wsId, fetchStartVersion)) {
            continue;
          }
          skippedSinceVersion.delete(wsId);
          scheduleWorkspace(wsId);
        }
      })
      .catch(() => {});
  };

  /** 建立配置订阅并统一接管启动拒绝与异常断流后的有限退避重试 */
  const connectSettingsSubscription = () => {
    if (disposed) return;
    clearSettingsRetry();

    const scheduleReconnect = () => {
      if (disposed || settingsRetryTimer) return;
      if (stopSettingsSub) {
        stopSettingsSub();
        stopSettingsSub = null;
      }
      const delay = STREAM_RETRY_DELAYS_MS[settingsRetryAttempt];
      if (delay === undefined) return;
      settingsRetryAttempt += 1;
      settingsRetryTimer = setTimeout(() => {
        settingsRetryTimer = null;
        connectSettingsSubscription();
      }, delay);
    };

    const sub = client.subscribe(
      layoutSettingsSubscription,
      {},
      (event) => {
        void handleSettingsUpdate(event);
      },
      {
        onClosed(closed) {
          if (!disposed && closed.error) {
            scheduleReconnect();
          }
        },
      },
    );

    stopSettingsSub = () => {
      void sub.release().catch(() => {});
    };

    void sub.ready.catch(() => {
      scheduleReconnect();
    });
  };

  return {
    start() {
      if (disposed || started) return;
      started = true;
      connectSettingsSubscription();
    },

    async applyAllNow(targetPrefs: AutoLayoutPreferences): Promise<ApplyAllWorkspacesSummary> {
      const needOpen = targetPrefs.autoOpenInExplorer;
      const needCloseChanges = targetPrefs.autoCloseNativeChanges;
      if (disposed || (!needOpen && !needCloseChanges)) {
        return {
          cancelled: false,
          total: 0,
          appliedCount: 0,
          skippedCount: 0,
          openedCount: 0,
          closedCount: 0,
        };
      }

      const startOpenCancel = openCancelEpoch;
      const startCloseCancel = closeCancelEpoch;
      const isCancelled = () =>
        disposed ||
        (needOpen && openCancelEpoch !== startOpenCancel) ||
        (needCloseChanges && closeCancelEpoch !== startCloseCancel);

      if (currentHostScopeId) {
        await ensureProcessedSetsLoaded(currentHostScopeId);
      }
      if (isCancelled()) {
        return {
          cancelled: true,
          total: 0,
          appliedCount: 0,
          skippedCount: 0,
          openedCount: 0,
          closedCount: 0,
        };
      }

      const fetchStartVersion = wsEventVersion;
      const fetched = await fetchActiveWorkspaceIds(client.paseo, {
        withSubscription: false,
        isCancelled,
      });
      if (fetched.cancelled || isCancelled()) {
        return {
          cancelled: true,
          total: 0,
          appliedCount: 0,
          skippedCount: 0,
          openedCount: 0,
          closedCount: 0,
        };
      }

      const activeIds = fetched.ids.filter((wsId) => !isSkippedSince(wsId, fetchStartVersion));
      let appliedCount = 0;
      let skippedCount = 0;
      let openedCount = 0;
      let closedCount = 0;
      const addOpened: string[] = [];
      const removeOpened: string[] = [];
      const addClosedChanges: string[] = [];
      const removeClosedChanges: string[] = [];

      const flushDelta = () => {
        persistDelta({
          addOpened,
          removeOpened,
          addClosedChanges,
          removeClosedChanges,
        });
      };

      for (let i = 0; i < activeIds.length; i++) {
        if (isCancelled()) {
          flushDelta();
          return {
            cancelled: true,
            total: activeIds.length,
            appliedCount,
            skippedCount,
            openedCount,
            closedCount,
          };
        }
        const workspaceId = activeIds[i];
        if (isSkippedSince(workspaceId, fetchStartVersion)) {
          continue;
        }
        skippedSinceVersion.delete(workspaceId);

        const layout = client.workspaceLayout(workspaceId);
        let result: ApplyWorkspaceLayoutResult;
        const alreadyInFlight = inFlightWorkspaces.has(workspaceId);
        if (!alreadyInFlight) {
          inFlightWorkspaces.add(workspaceId);
        }
        try {
          result = await applyAutoLayoutToWorkspace(layout, {
            needOpen,
            needCloseChanges,
            knownSourceControlPanelId: ownSourceControlPanelId,
            onLearnSourceControlPanelId: (panelId) => {
              ownSourceControlPanelId = panelId;
            },
          });
        } catch {
          skippedCount += 1;
          continue;
        } finally {
          if (!alreadyInFlight) {
            inFlightWorkspaces.delete(workspaceId);
          }
        }

        if (isCancelled()) {
          flushDelta();
          return {
            cancelled: true,
            total: activeIds.length,
            appliedCount,
            skippedCount,
            openedCount,
            closedCount,
          };
        }

        if (result.openedGitPanel) openedCount += 1;
        if (result.closedNativeChanges) closedCount += 1;

        if (result.workspaceReady) {
          if (needOpen && result.openedCompleted && !openedIds.has(workspaceId)) {
            openedIds.add(workspaceId);
            addOpened.push(workspaceId);
          }
          if (
            needCloseChanges &&
            result.closedChangesCompleted &&
            !closedChangesIds.has(workspaceId)
          ) {
            closedChangesIds.add(workspaceId);
            addClosedChanges.push(workspaceId);
          }
        }

        if (result.workspaceReady && result.openedCompleted && result.closedChangesCompleted) {
          clearPendingTask(workspaceId);
          appliedCount += 1;
        } else {
          skippedCount += 1;
          if (needOpen && !result.openedCompleted && openedIds.delete(workspaceId)) {
            removeOpened.push(workspaceId);
          }
          if (
            needCloseChanges &&
            !result.closedChangesCompleted &&
            closedChangesIds.delete(workspaceId)
          ) {
            removeClosedChanges.push(workspaceId);
          }
          scheduleWorkspace(workspaceId);
        }
      }

      flushDelta();

      return {
        cancelled: false,
        total: activeIds.length,
        appliedCount,
        skippedCount,
        openedCount,
        closedCount,
      };
    },

    stop() {
      disposed = true;
      openCancelEpoch += 1;
      closeCancelEpoch += 1;
      settingsEventEpoch += 1;
      clearSettingsRetry();
      if (stopSettingsSub) {
        stopSettingsSub();
        stopSettingsSub = null;
      }
      stopWorkspaceWatcher();
    },
  };
}
