import { alignSurrogateRange, type SyntaxTokenSpan } from "../../shared/highlightCodec";

/** 词级差异区间列表：[start, end) 0-based UTF-16 半开区间 */
export type LineMarks = Array<[number, number]>;

/** 1-based 行列范围：[startLine, startCol, endLine, endCol] */
export type CharRangeTuple = [number, number, number, number];

/**
 * 语法前景色与词级差异背景色合并后的渲染片段
 */
export interface MergedTextSegment {
  /** 片段显示文本（Tab 已按视觉展宽） */
  text: string;
  /** 对应调色板下标，-1 表示使用默认前景色 */
  colorIdx: number;
  /** 字体样式位掩码：1=斜体，2=粗体，4=下划线 */
  fontStyle: number;
  /** 是否命中词级差异背景高亮 */
  marked: boolean;
}

/**
 * 合并同一行内可能相邻或重叠的 [start, end) 词级差异区间
 */
function normalizeMarks(rawMarks: LineMarks, lineText: string): LineMarks {
  if (rawMarks.length === 0) return [];
  const aligned: LineMarks = [];
  for (let i = 0; i < rawMarks.length; i++) {
    const [s, e] = alignSurrogateRange(lineText, rawMarks[i][0], rawMarks[i][1]);
    if (e > s) {
      aligned.push([s, e]);
    }
  }
  if (aligned.length <= 1) return aligned;
  aligned.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: LineMarks = [aligned[0]];
  for (let i = 1; i < aligned.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = aligned[i];
    if (curr[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push([curr[0], curr[1]]);
    }
  }
  return merged;
}

/**
 * 将 vscode-diff 的 1-based 字符范围转换为按 1-based 行号索引的 0-based 半开区间表
 * 处理跨行末尾列为 1 时末行无涂色、以及 Emoji UTF-16 代理对边界对齐。
 */
export function buildMarksByLine(
  ranges: readonly CharRangeTuple[],
  lines: readonly string[],
): Map<number, LineMarks> {
  const byLine = new Map<number, LineMarks>();
  for (let r = 0; r < ranges.length; r++) {
    const [startLine, startCol, endLine, endCol] = ranges[r];
    for (let line = startLine; line <= endLine && line <= lines.length; line++) {
      if (line < 1) continue;
      const lineText = lines[line - 1] ?? "";
      // 跨行范围结束于末行第 1 列时，末行没有实际高亮字符
      if (line === endLine && line > startLine && endCol <= 1) {
        continue;
      }
      const start = line === startLine ? Math.max(0, startCol - 1) : 0;
      const end = line === endLine ? Math.max(0, endCol - 1) : lineText.length;
      if (end > start) {
        const list = byLine.get(line);
        if (list) {
          list.push([start, end]);
        } else {
          byLine.set(line, [[start, end]]);
        }
      }
    }
  }

  for (const [line, rawMarks] of byLine) {
    const normalized = normalizeMarks(rawMarks, lines[line - 1] ?? "");
    if (normalized.length > 0) {
      byLine.set(line, normalized);
    } else {
      byLine.delete(line);
    }
  }
  return byLine;
}

/**
 * 仅在渲染阶段将制表符展宽为空格（保持原始偏移与复制坐标基准不变）
 */
function expandTabsForDisplay(text: string): string {
  return text.includes("\t") ? text.replace(/\t/g, "  ") : text;
}

/**
 * 在 O(T + M) 时间内将单行的 Shiki 语法 Token 区间与词级 Diff 标记区间合并为无重叠渲染片段
 */
export function mergeSyntaxAndDiffMarks(
  lineText: string,
  tokens: readonly SyntaxTokenSpan[] | undefined,
  marks: LineMarks,
): MergedTextSegment[] {
  const len = lineText.length;
  if (len === 0) {
    return [];
  }

  const hasTokens = Boolean(tokens && tokens.length > 0);
  const hasMarks = marks.length > 0;

  if (!hasTokens && !hasMarks) {
    return [
      {
        text: expandTabsForDisplay(lineText),
        colorIdx: -1,
        fontStyle: 0,
        marked: false,
      },
    ];
  }

  // 收集所有区间切分断点并去重排序
  const boundaries = new Set<number>([0, len]);
  if (tokens) {
    for (let i = 0; i < tokens.length; i++) {
      const [s, e] = alignSurrogateRange(lineText, tokens[i].start, tokens[i].end);
      if (e > s) {
        boundaries.add(s);
        boundaries.add(e);
      }
    }
  }
  for (let i = 0; i < marks.length; i++) {
    const [s, e] = alignSurrogateRange(lineText, marks[i][0], marks[i][1]);
    if (e > s) {
      boundaries.add(s);
      boundaries.add(e);
    }
  }

  const points = [...boundaries].sort((a, b) => a - b);
  const segments: MergedTextSegment[] = [];
  let tokenIdx = 0;
  let markIdx = 0;

  for (let i = 0; i + 1 < points.length; i++) {
    const segStart = points[i];
    const segEnd = points[i + 1];
    if (segEnd <= segStart) continue;

    // 双指针定位覆盖 [segStart, segEnd) 的语法 Token
    let colorIdx = -1;
    let fontStyle = 0;
    if (tokens) {
      while (tokenIdx < tokens.length && tokens[tokenIdx].end <= segStart) {
        tokenIdx += 1;
      }
      const currToken = tokens[tokenIdx];
      if (currToken && currToken.start <= segStart && currToken.end >= segEnd) {
        colorIdx = currToken.colorIdx;
        fontStyle = currToken.fontStyle;
      }
    }

    // 双指针定位是否落在词级差异区间内
    let marked = false;
    while (markIdx < marks.length && marks[markIdx][1] <= segStart) {
      markIdx += 1;
    }
    const currMark = marks[markIdx];
    if (currMark && currMark[0] <= segStart && currMark[1] >= segEnd) {
      marked = true;
    }

    const slice = expandTabsForDisplay(lineText.slice(segStart, segEnd));
    const prev = segments[segments.length - 1];
    if (prev && prev.colorIdx === colorIdx && prev.fontStyle === fontStyle && prev.marked === marked) {
      prev.text += slice;
    } else {
      segments.push({ text: slice, colorIdx, fontStyle, marked });
    }
  }

  return segments;
}
