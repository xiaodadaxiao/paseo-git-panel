import type { LineChange } from "../../shared/contracts";
import { getUnchangedModifiedLine, type DiffRow } from "./rows";

/** 变更块上下保留的上下文行数 */
const CONTEXT_LINES = 3;

/** 触发折叠的最少连续未改动行数 */
const MIN_FOLD_LINES = 4;

/** 单次点击展开的步长行数 */
export const REVEAL_STEP_LINES = 20;

/**
 * 一个可折叠的未改动区域定义
 */
export interface UnchangedRegion {
  /** 唯一键（基于两侧起始行与长度） */
  key: string;
  /** 左侧起始行号（1-based） */
  originalStart: number;
  /** 右侧起始行号（1-based） */
  modifiedStart: number;
  /** 折叠区域总行数 */
  length: number;
}

/**
 * 折叠区域的已展开边界记录
 */
export interface RegionRevealState {
  /** 从顶部展开的行数 */
  top: number;
  /** 从底部展开的行数 */
  bottom: number;
}

/**
 * 折叠占位条行数据
 */
export interface FoldPlaceholderRow {
  /** 行类型标识 */
  rowType: "fold";
  /** 唯一稳定键 */
  key: string;
  /** 对应未改动区域下标 */
  regionIndex: number;
  /** 对应区域键 */
  regionKey: string;
  /** 当前剩余隐藏行数 */
  hiddenCount: number;
}

/** Diff 列表最终可渲染行（代码行或折叠条） */
export type DisplayDiffItem = (DiffRow & { revealed?: boolean }) | FoldPlaceholderRow;

/** 初始全折叠状态常量 */
export const EMPTY_REVEAL: RegionRevealState = { top: 0, bottom: 0 };

/**
 * 根据变更块列表计算可折叠的未改动区域
 * 即使 vscode-diff 触发超时，变更块之外仍保证逐行对齐一致，仅折叠这些明确未改动区间。
 */
export function computeUnchangedRegions(
  changes: readonly LineChange[],
  originalCount: number,
  modifiedCount: number,
): UnchangedRegion[] {
  if (changes.length === 0) return [];

  const gaps: Array<{ originalStart: number; modifiedStart: number; length: number }> = [];
  let orig = 1;
  let mod = 1;

  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const gapLen = Math.min(c.original[0] - orig, c.modified[0] - mod);
    if (gapLen > 0) {
      gaps.push({ originalStart: orig, modifiedStart: mod, length: gapLen });
    }
    orig = c.original[1];
    mod = c.modified[1];
  }

  const tailLen = Math.min(originalCount + 1 - orig, modifiedCount + 1 - mod);
  if (tailLen > 0) {
    gaps.push({ originalStart: orig, modifiedStart: mod, length: tailLen });
  }

  const regions: UnchangedRegion[] = [];
  for (let i = 0; i < gaps.length; i++) {
    const gap = gaps[i];
    const atStart = gap.originalStart === 1 && gap.modifiedStart === 1;
    const atEnd =
      gap.originalStart + gap.length === originalCount + 1 &&
      gap.modifiedStart + gap.length === modifiedCount + 1;

    if (atStart && atEnd) {
      continue;
    }

    if (atStart && gap.length >= CONTEXT_LINES + MIN_FOLD_LINES) {
      const len = gap.length - CONTEXT_LINES;
      regions.push({
        key: `${gap.originalStart}:${gap.modifiedStart}:${len}`,
        originalStart: gap.originalStart,
        modifiedStart: gap.modifiedStart,
        length: len,
      });
    } else if (atEnd && gap.length >= CONTEXT_LINES + MIN_FOLD_LINES) {
      const len = gap.length - CONTEXT_LINES;
      const oStart = gap.originalStart + CONTEXT_LINES;
      const mStart = gap.modifiedStart + CONTEXT_LINES;
      regions.push({
        key: `${oStart}:${mStart}:${len}`,
        originalStart: oStart,
        modifiedStart: mStart,
        length: len,
      });
    } else if (!atStart && !atEnd && gap.length >= CONTEXT_LINES * 2 + MIN_FOLD_LINES) {
      const len = gap.length - CONTEXT_LINES * 2;
      const oStart = gap.originalStart + CONTEXT_LINES;
      const mStart = gap.modifiedStart + CONTEXT_LINES;
      regions.push({
        key: `${oStart}:${mStart}:${len}`,
        originalStart: oStart,
        modifiedStart: mStart,
        length: len,
      });
    }
  }

  return regions;
}

/**
 * 向上展开指定行数
 */
export function revealRegionAbove(
  region: UnchangedRegion,
  curr: RegionRevealState,
  step = REVEAL_STEP_LINES,
): RegionRevealState {
  return {
    top: Math.min(curr.top + step, region.length - curr.bottom),
    bottom: curr.bottom,
  };
}

/**
 * 向下展开指定行数
 */
export function revealRegionBelow(
  region: UnchangedRegion,
  curr: RegionRevealState,
  step = REVEAL_STEP_LINES,
): RegionRevealState {
  return {
    top: curr.top,
    bottom: Math.min(curr.bottom + step, region.length - curr.top),
  };
}

/**
 * 完整展开整个未改动区域
 */
export function revealRegionAll(region: UnchangedRegion): RegionRevealState {
  return { top: region.length, bottom: 0 };
}

/**
 * 根据折叠开关与各区域展开状态，将 DiffRow 列表折叠为最终渲染列表
 */
export function applyDiffFolding(
  rows: readonly DiffRow[],
  regions: readonly UnchangedRegion[],
  revealedMap: ReadonlyMap<string, RegionRevealState>,
  enabled: boolean,
): DisplayDiffItem[] {
  if (!enabled || regions.length === 0) {
    return rows as DisplayDiffItem[];
  }

  const out: DisplayDiffItem[] = [];
  let regionIdx = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const modLine = getUnchangedModifiedLine(row);

    while (
      modLine !== null &&
      regionIdx < regions.length &&
      modLine >= regions[regionIdx].modifiedStart + regions[regionIdx].length
    ) {
      regionIdx += 1;
    }

    const region = regions[regionIdx];
    if (modLine === null || !region || modLine < region.modifiedStart) {
      out.push(row);
      continue;
    }

    const state = revealedMap.get(region.key) ?? EMPTY_REVEAL;
    const offset = modLine - region.modifiedStart;
    const hiddenStart = state.top;
    const hiddenEnd = region.length - state.bottom;

    if (offset >= hiddenStart && offset < hiddenEnd) {
      if (offset === hiddenStart) {
        out.push({
          rowType: "fold",
          key: `fold:${region.key}`,
          regionIndex: regionIdx,
          regionKey: region.key,
          hiddenCount: hiddenEnd - hiddenStart,
        });
      }
    } else {
      out.push({ ...row, revealed: true });
    }
  }

  return out;
}

/**
 * 找出渲染列表中每个变更块的首行索引（用于「上一处 / 下一处变更」快捷键导航）
 */
export function collectChangeAnchorIndices(items: readonly DisplayDiffItem[]): number[] {
  const anchors: number[] = [];
  let lastChangeIndex = -1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.rowType === "fold") {
      lastChangeIndex = -1;
      continue;
    }
    if (item.changeIndex >= 0 && item.changeIndex !== lastChangeIndex) {
      anchors.push(i);
      lastChangeIndex = item.changeIndex;
    } else if (item.changeIndex < 0) {
      lastChangeIndex = -1;
    }
  }
  return anchors;
}
