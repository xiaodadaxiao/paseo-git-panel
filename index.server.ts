import type { PluginServerContext } from "@getpaseo/plugin/server";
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
  openVscodeRpc,
  stageRpc,
  syncStartRpc,
  syncStatusRpc,
  unstageRpc,
  workspaceSnapshotRpc,
} from "./shared/contracts";
import { appearanceSettings } from "./shared/settings";

/**
 * 服务端插件入口：注册多仓库 Git、Diff、Shiki 分块高亮、文件读取与 VS Code 跳转 RPC
 */
export default function contribute(server: PluginServerContext) {
  server.registerSettings(appearanceSettings);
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
