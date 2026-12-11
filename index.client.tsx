import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { messages } from "./client/i18n";
import { CodePreviewPanel } from "./client/panels/CodeViewerCore";
import { DiffPanel } from "./client/panels/DiffPanel";
import { SourceControlPanel } from "./client/panels/SourceControlPanel";
import { SettingsScreen } from "./client/screens/SettingsScreen";
import { PREVIEW_TAB_IDENTITY, buildDiffFileKey } from "./client/tabPreview";
import {
  cleanupWebTooltip,
  getAutoLayoutPlatformBucket,
  readWebStorageJson,
  removeWebStorageItem,
  writeWebStorageJson,
} from "./client/web";
import {
  createHybridAutoLayoutStorage,
  createWorkspaceAutoLayoutController,
} from "./client/workspaceAutoLayout";
import { codePreviewParamsSchema, diffPanelParamsSchema } from "./shared/contracts";

/**
 * 客户端插件入口：注册多仓库 Source Control、多 Tab 语法高亮 Diff、代码高亮预览面板、自动布局协调器与命令面板入口
 */
export default function contribute(client: PluginClientContext) {
  const autoLayoutStorage = createHybridAutoLayoutStorage(client, {
    read: readWebStorageJson,
    write: writeWebStorageJson,
    remove: removeWebStorageItem,
    getPlatformBucket: getAutoLayoutPlatformBucket,
  });
  const autoLayout = createWorkspaceAutoLayoutController(client, autoLayoutStorage);

  const stopSc = client.addWorkspacePanel({
    id: "source-control",
    title: messages.message("panels.sourceControl"),
    icon: "GitBranch",
    locations: ["explorer", "workspace"],
    minWidth: 280,
    Component: SourceControlPanel,
  });

  const stopDiff = client.addWorkspacePanel({
    id: "diff",
    title: messages.message("panels.diff"),
    icon: "FileDiff",
    locations: ["workspace"],
    params: diffPanelParamsSchema,
    identity: (params) => (params.mode === "preview" ? PREVIEW_TAB_IDENTITY : buildDiffFileKey(params)),
    Component: DiffPanel,
  });

  const stopPreview = client.addWorkspacePanel({
    id: "code-preview",
    title: messages.message("panels.codePreview"),
    icon: "FileCode",
    locations: ["workspace"],
    params: codePreviewParamsSchema,
    identity: (params) =>
      params.mode === "preview" ? PREVIEW_TAB_IDENTITY : params.workspaceRelativePath,
    Component: CodePreviewPanel,
  });

  const stopCmd = client.addCommandCenterItem({
    id: "open-git-panel",
    title: messages.message("commands.openSourceControl"),
    icon: "GitBranch",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "source-control" }, { placement: { type: "explorer" } });
    },
  });

  /** 绑定当前宿主自动布局控制器的设置页包装组件（避免多宿主实例串扰） */
  const BoundSettingsScreen = (props: PluginSurfaceProps) => (
    <SettingsScreen {...props} onApplyLayoutNow={autoLayout.applyAllNow} />
  );

  const stopSettings = client.addSettingsScreen({
    id: "appearance",
    title: messages.message("settings.navTitle"),
    icon: "Type",
    Component: BoundSettingsScreen,
  });

  // 延迟到入口函数返回、所有面板注册完毕后再启动自动布局订阅（遵循 Paseo workspaceLayout 规范）
  const startTimer = setTimeout(() => {
    autoLayout.start();
  }, 0);

  return () => {
    clearTimeout(startTimer);
    autoLayout.stop();
    cleanupWebTooltip();
    stopSettings();
    stopCmd();
    stopPreview();
    stopDiff();
    stopSc();
  };
}
