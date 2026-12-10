import {
  type AgentRef,
  type PluginHostProps,
  useAgent,
  useAgents,
  useComposers,
  usePaseo,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  buildReviewMarkdownPrompt,
  formatLineRange,
  groupSelectedSegments,
  type SelectedCodeLine,
} from "../review/promptBuilder";
import type { UiTypographyConfig } from "../hooks/useAppearanceConfig";
import { messages } from "../i18n";
import { webCursor } from "../web";
import { CompactIconButton, PillButton } from "./CodeText";

/**
 * 单个 Agent 选择胶囊组件入参
 */
interface AgentChoiceChipProps {
  /** Agent 引用 */
  agentRef: AgentRef;
  /** 是否当前选中 */
  selected: boolean;
  /** 点击切换回调 */
  onSelect: (agentId: string) => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 面板界面排版配置 */
  ui?: UiTypographyConfig;
}

/**
 * 工作区单个活跃 Agent 切换标签（按需订阅该 Agent 的标题与状态）
 */
function AgentChoiceChip({ agentRef, selected, onSelect, theme, ui }: AgentChoiceChipProps) {
  const info = useAgent(agentRef, (agent) => ({
    title: agent.title,
    provider: agent.provider,
    status: agent.status,
  }));

  const label = info?.title?.trim() || info?.provider || agentRef.id.slice(0, 8);
  const statusColor =
    info?.status === "running"
      ? theme.colors.statusWarning
      : info?.status === "error"
        ? theme.colors.statusDanger
        : theme.colors.statusSuccess;

  return (
    <Pressable
      onPress={() => onSelect(agentRef.id)}
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: selected ? theme.colors.foregroundMuted : theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
          marginRight: 6,
        },
        webCursor("pointer"),
      ]}
    >
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: statusColor,
          marginRight: 5,
        }}
      />
      <Text
        numberOfLines={1}
        style={[
          ui?.fontStyle,
          {
            color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontSize: ui?.badge ?? 11,
            maxWidth: 140,
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * 底部锚定 AI 审阅批注栏组件入参
 * 置于 FlatList 外部，避免虚拟列表回收 Cell 时导致输入框失焦或丢失草稿。
 */
export interface ReviewComposerBarProps {
  /** 宿主信息 */
  host: PluginHostProps["host"];
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 当前工作区 ID */
  workspaceId: string;
  /** 相对工作区根目录的默认文件路径 */
  workspaceRelativePath: string;
  /** 代码语言标识 */
  lang: string;
  /** 当前选中的代码行快照列表 */
  selectedLines: readonly SelectedCodeLine[];
  /** 当前批注草稿文本（受控，便于随 tab.state 持久化和跨刷新保留） */
  draft: string;
  /** 批注草稿变更回调 */
  onDraftChange: (nextDraft: string) => void;
  /** 清空选区与关闭批注栏回调 */
  onClearSelection: () => void;
  /** 是否开启触屏/无 Shift 区间选行模式 */
  rangeSelectMode?: boolean;
  /** 切换区间选行模式回调 */
  onToggleRangeSelectMode?: () => void;
  /** 面板界面排版与图标尺寸配置 */
  ui?: UiTypographyConfig;
  /** 是否检测到更新的快照版本（写批注期间冻结显示，仅给提示） */
  hasNewerSnapshot?: boolean;
  /** 手动应用最新快照回调 */
  onApplyLatestSnapshot?: () => void;
}

/**
 * 锚定在 Diff / 代码预览面板底部的 AI 行内审阅批注输入栏
 */
export function ReviewComposerBar({
  host,
  theme,
  workspaceId,
  workspaceRelativePath,
  lang,
  selectedLines,
  draft,
  onDraftChange,
  onClearSelection,
  rangeSelectMode = false,
  onToggleRangeSelectMode,
  hasNewerSnapshot = false,
  onApplyLatestSnapshot,
  ui,
}: ReviewComposerBarProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const { t } = useTranslation(messages);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  // 持有最新草稿引用，确保异步发送成功时仅清除已发送的那份文本，绝不覆盖用户等待期间新输入的内容
  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;

  const workspaceAgentRefs = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId && !agent.background && agent.status !== "closed",
    orderBy: ["lastActivityAt", "desc"],
  });

  useEffect(() => {
    if (workspaceAgentRefs.length === 0) {
      setSelectedAgentId(null);
      return;
    }
    if (!selectedAgentId || !workspaceAgentRefs.some((ref) => ref.id === selectedAgentId)) {
      setSelectedAgentId(workspaceAgentRefs[0].id);
    }
  }, [workspaceAgentRefs, selectedAgentId]);

  const activeAgentId = selectedAgentId ?? workspaceAgentRefs[0]?.id ?? null;
  const targetComposers = useComposers(activeAgentId ? { agentId: activeAgentId } : { focused: true });

  const selectionSummary = useMemo(() => {
    const groups = groupSelectedSegments(selectedLines, workspaceRelativePath);
    if (groups.length === 0) return "";
    return groups
      .map((seg) => {
        const range = formatLineRange(seg.startLine, seg.endLine);
        if (seg.side === "original") return t("review.oldLineBadge", { range });
        if (seg.side === "modified") return t("review.newLineBadge", { range });
        return `L${range}`;
      })
      .join(t("review.badgeJoiner"));
  }, [selectedLines, t, workspaceRelativePath]);

  if (selectedLines.length === 0 && !draft.trim()) {
    return null;
  }

  const buildPrompt = (commentText: string) =>
    buildReviewMarkdownPrompt({
      workspaceRelativePath,
      lang,
      comment: commentText,
      lines: selectedLines,
      labels: {
        before: t("review.promptBefore"),
        after: t("review.promptAfter"),
        commentPrefix: t("review.promptCommentPrefix"),
        defaultComment: t("review.promptDefaultComment"),
      },
    });

  // 动作一：填入 Agent 输入框并自动聚焦（保留已有内容，不中断运行中的 Turn）
  const handleInsertToComposer = async () => {
    const currentDraft = latestDraftRef.current;
    if (!activeAgentId) {
      await handleCopyMarkdown(t("review.noAgentCopied"));
      return;
    }
    const composer = targetComposers[0];
    if (!composer) {
      await handleCopyMarkdown(t("review.noComposerCopied"));
      return;
    }
    const prompt = buildPrompt(currentDraft);
    const prefix = composer.prompt.length > 0 && !composer.prompt.endsWith("\n") ? "\n\n" : "";
    try {
      composer.insertText(`${prefix}${prompt}`);
    } catch (error) {
      toast.error(
        t("review.insertFailed", { error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (latestDraftRef.current === currentDraft) {
      onDraftChange("");
    }
    onClearSelection();
    try {
      await composer.focus();
      toast.show(t("review.inserted"), { variant: "success" });
    } catch {
      toast.show(t("review.insertedNoFocus"), { variant: "info" });
    }
  };

  // 动作二：直接入队发送给 Agent（显式使用 queue，发送中锁定输入且仅在草稿未变化时清空）
  const handleSendDirectly = async () => {
    const sentDraft = latestDraftRef.current;
    if (!activeAgentId) {
      await handleCopyMarkdown(t("review.noAgentCopied"));
      return;
    }
    const prompt = buildPrompt(sentDraft);
    setSending(true);
    try {
      await paseo.agents.ref(activeAgentId).send(prompt, { activeTurnBehavior: "queue" });
      if (latestDraftRef.current === sentDraft) {
        onDraftChange("");
      }
      onClearSelection();
      toast.show(t("review.queued"), { variant: "success" });
    } catch (error) {
      toast.error(
        t("review.sendFailed", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSending(false);
    }
  };

  // 动作三：复制结构化 Markdown 兜底
  const handleCopyMarkdown = async (customHint?: string) => {
    try {
      await copyText(buildPrompt(latestDraftRef.current));
      toast.show(customHint ?? t("review.copied"), { variant: "success" });
    } catch (error) {
      toast.error(
        t("review.copyFailed", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const c = theme.colors;
  const uiFontStyle = ui?.fontStyle;
  const bodySize = ui?.body ?? 13;
  const metaSize = ui?.meta ?? 12;
  const badgeSize = ui?.badge ?? 11;
  const iconMd = ui?.iconMd ?? 14;
  const iconSm = ui?.iconSm ?? 13;

  return (
    <View
      style={{
        borderTopWidth: 1,
        borderTopColor: c.border,
        backgroundColor: c.surface1,
        paddingHorizontal: 12,
        paddingVertical: 10,
      }}
    >
      {/* 顶部选中上下文信息条与快照更新提醒 */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0, marginRight: 8 }}>
          <View style={{ marginRight: 6 }}>
            <Icon name="MessageSquarePlus" size={iconMd} color={c.foregroundMuted} />
          </View>
          <Text numberOfLines={1} style={[uiFontStyle, { color: c.foreground, fontSize: metaSize, fontWeight: "600", flexShrink: 1 }]}>
            {workspaceRelativePath}
          </Text>
          {selectionSummary ? (
            <View
              style={{
                marginLeft: 6,
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: c.surface2,
              }}
            >
              <Text numberOfLines={1} style={[uiFontStyle, { color: c.foreground, fontSize: badgeSize, fontWeight: "600" }]}>
                {selectionSummary}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {onToggleRangeSelectMode ? (
            <PillButton
              label={rangeSelectMode ? t("review.rangeSelectDone") : t("review.rangeSelectStart")}
              icon="ListStart"
              fontSize={metaSize}
              iconSize={iconSm}
              theme={theme}
              variant="ghost"
              active={rangeSelectMode}
              title={rangeSelectMode ? t("review.rangeSelectCancelTip") : t("review.rangeSelectStartTip")}
              onPress={onToggleRangeSelectMode}
              style={{ marginRight: 6 }}
            />
          ) : null}
          {hasNewerSnapshot && onApplyLatestSnapshot ? (
            <PillButton
              label={t("review.newerSnapshotBtn")}
              icon="RefreshCw"
              fontSize={metaSize}
              iconSize={iconSm}
              theme={theme}
              variant="ghost"
              title={t("review.newerSnapshotTip")}
              onPress={onApplyLatestSnapshot}
              style={{ marginRight: 6 }}
            />
          ) : null}
          <CompactIconButton
            icon="X"
            size={iconMd}
            theme={theme}
            disabled={sending}
            title={t("review.clearSelectionTip")}
            onPress={onClearSelection}
          />
        </View>
      </View>

      {/* 目标 Agent 选择行 */}
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
        <Text style={[uiFontStyle, { color: c.foregroundMuted, fontSize: badgeSize, marginRight: 8 }]}>
          {t("review.targetAgentLabel")}
        </Text>
        {workspaceAgentRefs.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              {workspaceAgentRefs.map((ref) => (
                <AgentChoiceChip
                  key={ref.key}
                  agentRef={ref}
                  selected={ref.id === activeAgentId}
                  onSelect={setSelectedAgentId}
                  theme={theme}
                  ui={ui}
                />
              ))}
            </View>
          </ScrollView>
        ) : (
          <Text style={[uiFontStyle, { color: c.foregroundMuted, fontSize: badgeSize }]}>
            {t("review.noRunningAgent")}
          </Text>
        )}
      </View>

      {/* 多行批注输入框（发送中锁定编辑，防竞态丢稿） */}
      <TextInput
        value={draft}
        onChangeText={onDraftChange}
        editable={!sending}
        multiline
        placeholder={t("review.placeholder")}
        placeholderTextColor={c.foregroundMuted}
        style={[
          uiFontStyle,
          {
            minHeight: 54,
            maxHeight: 120,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 6,
            backgroundColor: c.surface0,
            color: c.foreground,
            opacity: sending ? 0.65 : 1,
            fontSize: bodySize,
            paddingHorizontal: 10,
            paddingVertical: 8,
            textAlignVertical: "top",
            marginBottom: 8,
          },
        ]}
      />

      {/* 操作按钮区 */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={[uiFontStyle, { color: c.foregroundMuted, fontSize: badgeSize }]}>
          {t("review.selectionHint")}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <PillButton
            label={t("review.copyBtn")}
            icon="Copy"
            fontSize={metaSize}
            iconSize={iconSm}
            theme={theme}
            variant="default"
            title={t("review.copyBtnTip")}
            disabled={sending}
            onPress={() => void handleCopyMarkdown()}
            style={{ marginRight: 6 }}
          />
          <PillButton
            label={t("review.insertBtn")}
            icon="CornerDownLeft"
            fontSize={metaSize}
            iconSize={iconSm}
            theme={theme}
            variant="default"
            active
            title={t("review.insertBtnTip")}
            disabled={sending || selectedLines.length === 0}
            onPress={() => void handleInsertToComposer()}
            style={{ marginRight: 6 }}
          />
          <PillButton
            label={sending ? t("review.sendingBtn") : t("review.sendBtn")}
            icon="Send"
            fontSize={metaSize}
            iconSize={iconSm}
            theme={theme}
            variant="default"
            title={t("review.sendBtnTip")}
            disabled={sending || selectedLines.length === 0 || !activeAgentId}
            onPress={() => void handleSendDirectly()}
          />
        </View>
      </View>
    </View>
  );
}
