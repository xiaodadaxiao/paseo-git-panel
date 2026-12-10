import { type PluginHostProps, useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { messages } from "../i18n";
import { PillButton } from "./CodeText";

/**
 * 确认弹窗请求对象
 */
export interface ConfirmDialogState {
  /** 弹窗标题 */
  title: string;
  /** 详细说明文本 */
  message: string;
  /** 确认按钮文案 */
  confirmLabel: string;
  /** 是否高危操作（红色高亮） */
  danger?: boolean;
  /** 确认后执行的回调 */
  onConfirm: () => void;
}

/**
 * 通用二次确认弹窗组件入参
 */
export interface ConfirmModalProps {
  /** 当前弹窗状态（为 null 时隐藏） */
  dialog: ConfirmDialogState | null;
  /** 关闭回调 */
  onClose: () => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
}

/**
 * 基于 Paseo 原生 Modal 封装的操作确认弹窗（用于丢弃更改、永久删除等操作）
 */
export function ConfirmModal({ dialog, onClose, theme }: ConfirmModalProps) {
  const { t } = useTranslation(messages);
  return (
    <Modal
      title={dialog?.title ?? ""}
      open={dialog !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        {dialog ? (
          <View>
            {dialog.message ? (
              <Text style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 20, marginBottom: 16 }}>
                {dialog.message}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center" }}>
              <PillButton
                label={t("common.cancel")}
                theme={theme}
                variant="default"
                onPress={onClose}
                style={{ marginRight: 8 }}
              />
              <PillButton
                label={dialog.confirmLabel}
                theme={theme}
                variant={dialog.danger ? "danger" : "primary"}
                onPress={() => {
                  const action = dialog.onConfirm;
                  onClose();
                  action();
                }}
              />
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
