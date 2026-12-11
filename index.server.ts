import { createHash } from "node:crypto";
import { homedir, hostname } from "node:os";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { handleDiffLoad } from "./server/diff/compute";
import { handleOpenVscode } from "./server/editor/vscode";
import { handleFileRead } from "./server/file/read";
import {
  clearSyncJobs,
  handleCommit,
  handleDiscard,
  handleDiscardPreview,
  handleExpandUntracked,
  handleStage,
  handleSyncStart,
  handleSyncStatus,
  handleUnstage,
} from "./server/git/actions";
import { clearSchedulerCaches, handleWorkspaceSnapshot } from "./server/git/scheduler";
import { clearWorkspaceCaches } from "./server/git/workspace";
import { disposeHighlighter, handleHighlightChunk } from "./server/highlight/shiki";
import {
  commitRpc,
  diffLoadRpc,
  discardPreviewRpc,
  discardRpc,
  expandUntrackedRpc,
  fileReadRpc,
  highlightChunkRpc,
  layoutSettingsSubscription,
  openVscodeRpc,
  stageRpc,
  syncStartRpc,
  syncStatusRpc,
  unstageRpc,
  workspaceSnapshotRpc,
} from "./shared/contracts";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  appearanceSettings,
  autoLayoutStateSettings,
  type appearanceSettingsSchema,
} from "./shared/settings";

/**
 * 计算当前 Daemon 宿主与插件安装目录的稳定隔离标识（供客户端按宿主分桶持久化本地布局记录）
 */
function buildHostScopeId(): string {
  const baseHome = process.env.PASEO_HOME || homedir();
  return createHash("sha1")
    .update(`${hostname()}|${baseHome}|${process.cwd()}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * 等待订阅取消信号触发（保持异步 subscription handler 存活直到客户端取消或插件卸载）
 */
function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * 服务端插件入口：注册多仓库 Git、Diff、Shiki 分块高亮、文件读取、自动布局配置订阅与 VS Code 跳转 RPC
 */
export default function contribute(server: PluginServerContext) {
  const hostScopeId = buildHostScopeId();
  const appearanceHandle = server.registerSettings(appearanceSettings);
  server.registerSettings(autoLayoutStateSettings);

  // 订阅工作区自动布局开关变更：先挂载变更监听再读取初始值，若初始 I/O 失败则直接报错关闭流并触发客户端重试
  server.handle(layoutSettingsSubscription, async (_input, { push, signal }) => {
    const pushState = async (state: PluginSettingsState<typeof appearanceSettingsSchema>) => {
      if (signal.aborted) return;
      const values = state.status === "ready" ? state.values : DEFAULT_APPEARANCE_SETTINGS;
      await push({
        hostScopeId,
        autoOpenInExplorer: values.autoOpenInExplorer,
        autoCloseNativeChanges: values.autoCloseNativeChanges,
      });
    };

    let ready = false;
    let unsubscribed = false;
    let queuedUpdate: PluginSettingsState<typeof appearanceSettingsSchema> | null = null;
    const unsub = appearanceHandle.subscribe((next) => {
      if (!ready) {
        queuedUpdate = next;
        return;
      }
      void pushState(next).catch(() => {});
    });

    const cleanupSub = async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      await unsub();
    };
    const onAbort = () => {
      void cleanupSub().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const initial = await appearanceHandle.read();
      let nextToPush: PluginSettingsState<typeof appearanceSettingsSchema> | null =
        queuedUpdate ?? initial;
      queuedUpdate = null;
      while (nextToPush && !signal.aborted) {
        const current = nextToPush;
        nextToPush = null;
        await pushState(current);
        if (queuedUpdate) {
          nextToPush = queuedUpdate;
          queuedUpdate = null;
        }
      }
      if (signal.aborted) return;
      ready = true;
      await waitUntilAborted(signal);
    } finally {
      signal.removeEventListener("abort", onAbort);
      await cleanupSub();
    }
  });

  server.handle(workspaceSnapshotRpc, handleWorkspaceSnapshot);
  server.handle(expandUntrackedRpc, handleExpandUntracked);
  server.handle(stageRpc, handleStage);
  server.handle(unstageRpc, handleUnstage);
  server.handle(discardPreviewRpc, handleDiscardPreview);
  server.handle(discardRpc, handleDiscard);
  server.handle(commitRpc, handleCommit);
  server.handle(syncStartRpc, handleSyncStart);
  server.handle(syncStatusRpc, handleSyncStatus);
  server.handle(diffLoadRpc, handleDiffLoad);
  server.handle(highlightChunkRpc, handleHighlightChunk);
  server.handle(fileReadRpc, handleFileRead);
  server.handle(openVscodeRpc, handleOpenVscode);

  return async () => {
    clearSchedulerCaches();
    clearWorkspaceCaches();
    clearSyncJobs();
    await disposeHighlighter();
  };
}
