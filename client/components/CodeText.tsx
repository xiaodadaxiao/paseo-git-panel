import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo } from "react";
import { Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import type { SyntaxTokenSpan } from "../../shared/highlightCodec";
import { mergeSyntaxAndDiffMarks, type LineMarks } from "../diff/mergeSpans";
import { useWebTooltipProps, webCursor, webNoSelect } from "../web";

/**
 * 合并渲染后的单行语法高亮代码文本入参
 */
export interface HighlightedCodeTextProps {
  /** 行原始文本 */
  text: string;
  /** 该行的 Shiki 语法 Token 列表（未加载完时为 undefined） */
  tokens: readonly SyntaxTokenSpan[] | undefined;
  /** 主题调色板数组 */
  palette: readonly string[];
  /** 词级差异区间列表 */
  marks: LineMarks;
  /** 词级差异背景高亮色 */
  wordHighlightBg: string;
  /** 默认文字前景色 */
  defaultColor: string;
  /** 标准等宽字体样式 */
  codeStyle: TextStyle & { fontFamily: string; fontSize: number; lineHeight: number };
}

/**
 * 单行语法高亮与词级 Diff 叠加文本组件（使用 memo 减少 FlatList 滚动重绘）
 */
export const HighlightedCodeText = memo(function HighlightedCodeText({
  text,
  tokens,
  palette,
  marks,
  wordHighlightBg,
  defaultColor,
  codeStyle,
}: HighlightedCodeTextProps) {
  const segments = useMemo(
    () => mergeSyntaxAndDiffMarks(text, tokens, marks),
    [text, tokens, marks],
  );

  if (segments.length === 0) {
    return (
      <Text selectable style={[codeStyle, { color: defaultColor, flex: 1, minWidth: 0 }]}>
        {" "}
      </Text>
    );
  }

  return (
    <Text selectable style={[codeStyle, { color: defaultColor, flex: 1, minWidth: 0 }]}>
      {segments.map((seg, idx) => {
        const fg = seg.colorIdx >= 0 && palette[seg.colorIdx] ? palette[seg.colorIdx] : defaultColor;
        const isItalic = (seg.fontStyle & 1) !== 0;
        const isBold = (seg.fontStyle & 2) !== 0;
        const isUnderline = (seg.fontStyle & 4) !== 0;
        return (
          <Text
            key={idx}
            style={{
              fontFamily: codeStyle.fontFamily,
              fontSize: codeStyle.fontSize,
              lineHeight: codeStyle.lineHeight,
              color: fg,
              fontStyle: isItalic ? "italic" : "normal",
              fontWeight: isBold ? "700" : "400",
              textDecorationLine: isUnderline ? "underline" : "none",
              backgroundColor: seg.marked ? wordHighlightBg : undefined,
            }}
          >
            {seg.text}
          </Text>
        );
      })}
    </Text>
  );
});

/**
 * 轻量图标按钮组件入参
 */
export interface CompactIconButtonProps {
  /** Lucide 图标名称 */
  icon: string;
  /** 点击回调 */
  onPress: (event: unknown) => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 图标像素尺寸 */
  size?: number;
  /** 图标颜色覆盖 */
  color?: string;
  /** 是否处于激活/选中态 */
  active?: boolean;
  /** 是否禁用 */
  disabled?: boolean;
  /** 鼠标悬浮原生提示文本（桌面/Web 端） */
  title?: string;
  /** 附加外边距样式 */
  style?: ViewStyle;
}

/**
 * 轻量图标操作按钮（用于工具栏与文件/代码行快捷操作）
 */
export function CompactIconButton({
  icon,
  onPress,
  theme,
  size = 14,
  color,
  active = false,
  disabled = false,
  title,
  style,
}: CompactIconButtonProps) {
  const tooltipProps = useWebTooltipProps(title, {
    bg: theme.colors.surface2,
    border: theme.colors.border,
    fg: theme.colors.foreground,
  });
  // 按图标尺寸微调按钮内边距，确保不同界面字号下视觉比例均衡
  const padH = size <= 12 ? 4 : size >= 16 ? 6 : 5;
  const padV = size <= 12 ? 3 : size >= 16 ? 5 : 4;

  // 外层 View 承载悬浮提示事件，确保按钮处于 disabled 状态时鼠标悬浮也能正常显示提示文案
  return (
    <View {...tooltipProps} style={style}>
      <Pressable
        disabled={disabled}
        onPress={(ev) => {
          if (!disabled) onPress(ev);
        }}
        style={({ pressed }) => [
          {
            paddingHorizontal: padH,
            paddingVertical: padV,
            borderRadius: 4,
            backgroundColor: active || pressed ? theme.colors.surface2 : "transparent",
            opacity: disabled ? 0.38 : 1,
            alignItems: "center",
            justifyContent: "center",
          },
          webCursor(disabled ? "default" : "pointer"),
        ]}
      >
        <Icon name={icon} size={size} color={color ?? (active ? theme.colors.foreground : theme.colors.foregroundMuted)} />
      </Pressable>
    </View>
  );
}

/**
 * 轻量文字标签按钮组件入参
 */
export interface PillButtonProps {
  /** 按钮文案 */
  label: string;
  /** 可选前置 Lucide 图标名 */
  icon?: string;
  /** 可选文字字号覆盖 */
  fontSize?: number;
  /** 可选图标尺寸覆盖 */
  iconSize?: number;
  /** 点击回调 */
  onPress: () => void;
  /** 主题对象 */
  theme: PluginHostProps["theme"];
  /** 视觉样式类型 */
  variant?: "default" | "primary" | "danger" | "ghost";
  /** 是否处于选中态 */
  active?: boolean;
  /** 是否禁用 */
  disabled?: boolean;
  /** 鼠标悬浮原生提示文本（桌面/Web 端） */
  title?: string;
  /** 附加外层样式 */
  style?: ViewStyle;
}

/**
 * 轻量胶囊/扁平操作按钮
 */
export function PillButton({
  label,
  icon,
  fontSize = 12,
  iconSize,
  onPress,
  theme,
  variant = "default",
  active = false,
  disabled = false,
  title,
  style,
}: PillButtonProps) {
  const c = theme.colors;
  const tooltipProps = useWebTooltipProps(title, {
    bg: c.surface2,
    border: c.border,
    fg: c.foreground,
  });
  let bg = c.surface1;
  let border = c.border;
  let fg = c.foreground;

  if (variant === "primary") {
    bg = c.accent;
    border = c.accent;
    fg = c.accentForeground;
  } else if (variant === "danger") {
    bg = "transparent";
    border = c.statusDanger;
    fg = c.statusDanger;
  } else if (variant === "ghost") {
    bg = active ? c.surface2 : "transparent";
    border = active ? c.border : "transparent";
    fg = active ? c.foreground : c.foregroundMuted;
  } else if (active) {
    bg = c.surface2;
    border = c.foregroundMuted;
  }

  return (
    <View {...tooltipProps} style={style}>
      <Pressable
        disabled={disabled}
        onPress={() => {
          if (!disabled) onPress();
        }}
        style={({ pressed }) => [
          {
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: 5,
            borderWidth: 1,
            borderColor: border,
            backgroundColor: bg,
            opacity: disabled ? 0.45 : pressed ? 0.78 : 1,
          },
          webCursor(disabled ? "default" : "pointer"),
        ]}
      >
        {icon ? (
          <View style={{ marginRight: 4 }}>
            <Icon name={icon} size={iconSize ?? Math.max(12, fontSize + 1)} color={fg} />
          </View>
        ) : null}
        <Text selectable={false} numberOfLines={1} style={[{ color: fg, fontSize, fontWeight: "500" }, webNoSelect()]}>
          {label}
        </Text>
      </Pressable>
    </View>
  );
}
