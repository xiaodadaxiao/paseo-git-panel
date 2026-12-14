import { type PluginHostProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { messages } from "../i18n";
import { webCursor, webNoSelect } from "../web";
import { PillButton } from "./CodeText";

/**
 * Smart Commit 确认弹窗状态（对齐 VS Code：无暂存更改时提供取消 / 始终 / 暂存全部并提交）
 */
export interface SmartCommitDialogState {
  /** 仓库展示名称 */
  repoName: string;
  /** 是否在提交完成后自动推送/发布 */
  pushAfter: boolean;
  /** 仅本次暂存全部并提交回调 */
  onCommitOnce: () => void;
  /** 保存开启 Smart Commit 并提交回调 */
  onAlwaysCommit: () => void;
  /** 取消弹窗回调（用于释放防重入状态） */
  onCancel?: () => void;
}

/**
 * 多远程仓库选择弹窗状态（对齐 VS Code QuickPick：多 remote 发布分支前选择目标远端）
 */
export interface RemotePickerDialogState {
  /** 仓库展示名称 */
  repoName: string;
  /** 待发布的本地分支名 */
  branch: string;
  /** 可选远程仓库列表 */
  remotes: string[];
  /** 是否用于「提交并推送」前置选择 */
  forCommitAndPush?: boolean;
  /** 选中某个远程仓库后的回调 */
  onSelect: (remote: string) => void;
  /** 取消弹窗回调（用于释放防重入状态） */
  onCancel?: () => void;
}

/**
 * Smart Commit 确认弹窗入参
 */
export interface SmartCommitModalProps {
  /** 当前弹窗状态（为 null 时隐藏） */
  dialog: SmartCommitDialogState | null;
  /** 关闭弹窗回调 */
  onClose: () => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
}

/**
 * 多远程仓库选择弹窗入参
 */
export interface RemotePickerModalProps {
  /** 当前弹窗状态（为 null 时隐藏） */
  dialog: RemotePickerDialogState | null;
  /** 关闭弹窗回调 */
  onClose: () => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
}

/**
 * Smart Commit 确认弹窗（独立组件，不修改公共 ConfirmModal）
 */
export function SmartCommitModal({ dialog, onClose, theme }: SmartCommitModalProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  /**
   * 取消并关闭 Smart Commit 确认弹窗，通知调用方释放防重入状态
   */
  const handleCancel = () => {
    const cancel = dialog?.onCancel;
    onClose();
    cancel?.();
  };

  return (
    <Modal
      title={t("repo.smartCommitTitle")}
      open={dialog !== null}
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
    >
      <Modal.Content>
        {dialog ? (
          <View>
            <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 20, marginBottom: 16 }}>
              {dialog.pushAfter
                ? t("repo.smartCommitPushMessage", { repo: dialog.repoName })
                : t("repo.smartCommitMessage", { repo: dialog.repoName })}
            </Text>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                alignItems: "center",
              }}
            >
              <PillButton
                label={t("common.cancel")}
                theme={theme}
                variant="default"
                onPress={handleCancel}
                style={{ marginRight: 8, marginBottom: 6 }}
              />
              <PillButton
                label={t("repo.smartCommitAlwaysBtn")}
                theme={theme}
                variant="default"
                onPress={() => {
                  const action = dialog.onAlwaysCommit;
                  onClose();
                  action();
                }}
                style={{ marginRight: 8, marginBottom: 6 }}
              />
              <PillButton
                label={
                  dialog.pushAfter
                    ? t("repo.smartCommitOncePushBtn")
                    : t("repo.smartCommitOnceBtn")
                }
                theme={theme}
                variant="primary"
                onPress={() => {
                  const action = dialog.onCommitOnce;
                  onClose();
                  action();
                }}
                style={{ marginBottom: 6 }}
              />
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

/**
 * 多远程仓库选择弹窗（对齐 VS Code 发布分支时的 Remote QuickPick）
 */
export function RemotePickerModal({ dialog, onClose, theme }: RemotePickerModalProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  /**
   * 取消并关闭多远程仓库选择弹窗，通知调用方释放防重入状态
   */
  const handleCancel = () => {
    const cancel = dialog?.onCancel;
    onClose();
    cancel?.();
  };

  return (
    <Modal
      title={
        dialog?.forCommitAndPush
          ? t("repo.pickRemoteCommitPushTitle")
          : t("repo.pickRemotePublishTitle")
      }
      open={dialog !== null}
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
    >
      <Modal.Content>
        {dialog ? (
          <View>
            <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 18, marginBottom: 12 }}>
              {dialog.forCommitAndPush
                ? t("repo.pickRemoteCommitPushDesc", {
                    repo: dialog.repoName,
                    branch: dialog.branch,
                  })
                : t("repo.pickRemotePublishDesc", {
                    repo: dialog.repoName,
                    branch: dialog.branch,
                  })}
            </Text>

            <View style={{ marginBottom: 14 }}>
              {dialog.remotes.map((remoteName, idx) => (
                <Pressable
                  key={remoteName}
                  onPress={() => {
                    const select = dialog.onSelect;
                    onClose();
                    select(remoteName);
                  }}
                  style={({ pressed }) => [
                    {
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 10,
                      paddingVertical: 9,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: pressed ? c.surface2 : c.surface1,
                      marginBottom: idx < dialog.remotes.length - 1 ? 8 : 0,
                    },
                    webCursor("pointer"),
                  ]}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0, marginRight: 8 }}>
                    <View style={{ marginRight: 8, flexShrink: 0 }}>
                      <Icon name="CloudUpload" size={15} color={c.accent} />
                    </View>
                    <Text
                      selectable={false}
                      numberOfLines={1}
                      style={[{ color: c.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }, webNoSelect()]}
                    >
                      {remoteName}
                    </Text>
                  </View>
                  <Text
                    selectable={false}
                    numberOfLines={1}
                    style={[{ color: c.foregroundMuted, fontSize: 11, flexShrink: 1 }, webNoSelect()]}
                  >
                    {`${remoteName}/${dialog.branch}`}
                  </Text>
                </Pressable>
              ))}
            </View>

            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <PillButton
                label={t("common.cancel")}
                theme={theme}
                variant="default"
                onPress={handleCancel}
              />
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
