import type { LineChange } from "../../shared/contracts";
import { buildMarksByLine, type LineMarks } from "./mergeSpans";

/**
 * 分栏模式单侧单元格数据
 */
export interface SplitCell {
  /** 1-based 行号 */
  lineNumber: number;
  /** 原始文本内容 */
  text: string;
  /** 词级差异区间 */
  marks: LineMarks;
}

/**
 * Unified（单栏）Diff 行结构
 */
export interface UnifiedDiffRow {
  /** 行类型标识 */
  rowType: "unified";
  /** 唯一稳定键 */
  key: string;
  /** 变更种类：same / remove / add */
  kind: "same" | "remove" | "add";
  /** 左侧原始行号（1-based，新增行为 null） */
  originalLine: number | null;
  /** 右侧修改行号（1-based，删除行为 null） */
  modifiedLine: number | null;
  /** 行原始文本 */
  text: string;
  /** 词级差异区间 */
  marks: LineMarks;
  /** 所属变更块下标（未改动行为 -1） */
  changeIndex: number;
}

/**
 * Split（左右分栏）Diff 行结构
 */
export interface SplitDiffRow {
  /** 行类型标识 */
  rowType: "split";
  /** 唯一稳定键 */
  key: string;
  /** 本行是否属于变更块 */
  changed: boolean;
  /** 左侧原始行单元格（纯新增行为 null） */
  left: SplitCell | null;
  /** 右侧修改行单元格（纯删除行为 null） */
  right: SplitCell | null;
  /** 所属变更块下标（未改动行为 -1） */
  changeIndex: number;
}

/** Diff 行联合类型 */
export type DiffRow = UnifiedDiffRow | SplitDiffRow;

/** Diff 构造输入结构 */
export interface DiffLinesInput {
  /** 左侧原始全文行数组 */
  originalLines: readonly string[];
  /** 右侧修改全文行数组 */
  modifiedLines: readonly string[];
  /** 变更块列表 */
  changes: readonly LineChange[];
}

/**
 * 生成 [start, end) 整数序列
 */
function lineSpan(range: [number, number]): number[] {
  const count = Math.max(0, range[1] - range[0]);
  const arr: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    arr[i] = range[0] + i;
  }
  return arr;
}

/**
 * 遍历两侧全文并同步发射未改动行与变更块
 */
function walkDiff(
  input: DiffLinesInput,
  onSame: (origLine: number, modLine: number) => void,
  onChange: (
    change: LineChange,
    changeIndex: number,
    origMarks: Map<number, LineMarks>,
    modMarks: Map<number, LineMarks>,
  ) => void,
): void {
  let origLine = 1;
  let modLine = 1;

  for (let idx = 0; idx < input.changes.length; idx++) {
    const change = input.changes[idx];
    while (origLine < change.original[0] && modLine < change.modified[0]) {
      onSame(origLine, modLine);
      origLine += 1;
      modLine += 1;
    }

    const origMarks = buildMarksByLine(
      change.inner.map((item) => item.original),
      input.originalLines,
    );
    const modMarks = buildMarksByLine(
      change.inner.map((item) => item.modified),
      input.modifiedLines,
    );
    onChange(change, idx, origMarks, modMarks);

    origLine = change.original[1];
    modLine = change.modified[1];
  }

  while (origLine <= input.originalLines.length && modLine <= input.modifiedLines.length) {
    onSame(origLine, modLine);
    origLine += 1;
    modLine += 1;
  }
}

/**
 * 构造 Unified（单栏上下对照）Diff 行列表
 */
export function buildUnifiedRows(input: DiffLinesInput): UnifiedDiffRow[] {
  const rows: UnifiedDiffRow[] = [];
  walkDiff(
    input,
    (origLine, modLine) => {
      rows.push({
        rowType: "unified",
        key: `u:s:${origLine}:${modLine}`,
        kind: "same",
        originalLine: origLine,
        modifiedLine: modLine,
        text: input.modifiedLines[modLine - 1] ?? "",
        marks: [],
        changeIndex: -1,
      });
    },
    (change, changeIndex, origMarks, modMarks) => {
      for (const line of lineSpan(change.original)) {
        rows.push({
          rowType: "unified",
          key: `u:r:${line}`,
          kind: "remove",
          originalLine: line,
          modifiedLine: null,
          text: input.originalLines[line - 1] ?? "",
          marks: origMarks.get(line) ?? [],
          changeIndex,
        });
      }
      for (const line of lineSpan(change.modified)) {
        rows.push({
          rowType: "unified",
          key: `u:a:${line}`,
          kind: "add",
          originalLine: null,
          modifiedLine: line,
          text: input.modifiedLines[line - 1] ?? "",
          marks: modMarks.get(line) ?? [],
          changeIndex,
        });
      }
    },
  );
  return rows;
}

/**
 * 构造 Split（左右分栏对照）Diff 行列表
 */
export function buildSplitRows(input: DiffLinesInput): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  walkDiff(
    input,
    (origLine, modLine) => {
      rows.push({
        rowType: "split",
        key: `p:s:${origLine}:${modLine}`,
        changed: false,
        left: {
          lineNumber: origLine,
          text: input.originalLines[origLine - 1] ?? "",
          marks: [],
        },
        right: {
          lineNumber: modLine,
          text: input.modifiedLines[modLine - 1] ?? "",
          marks: [],
        },
        changeIndex: -1,
      });
    },
    (change, changeIndex, origMarks, modMarks) => {
      const leftLines = lineSpan(change.original);
      const rightLines = lineSpan(change.modified);
      const maxLen = Math.max(leftLines.length, rightLines.length);
      for (let i = 0; i < maxLen; i++) {
        const lNum = leftLines[i];
        const rNum = rightLines[i];
        rows.push({
          rowType: "split",
          key: `p:c:${changeIndex}:${lNum ?? "x"}:${rNum ?? "x"}:${i}`,
          changed: true,
          left:
            lNum !== undefined
              ? { lineNumber: lNum, text: input.originalLines[lNum - 1] ?? "", marks: origMarks.get(lNum) ?? [] }
              : null,
          right:
            rNum !== undefined
              ? { lineNumber: rNum, text: input.modifiedLines[rNum - 1] ?? "", marks: modMarks.get(rNum) ?? [] }
              : null,
          changeIndex,
        });
      }
    },
  );
  return rows;
}

/**
 * 获取行的未改动右侧行号（仅两侧相同行返回非 null，用于折叠计算）
 */
export function getUnchangedModifiedLine(row: DiffRow): number | null {
  if (row.rowType === "unified") {
    return row.kind === "same" ? row.modifiedLine : null;
  }
  return !row.changed && row.right ? row.right.lineNumber : null;
}

/**
 * 为已删除行寻找最近的右侧工作树对应行号（用于“跳 VS Code 邻近定位”降级）
 */
export function findNearestRightLine(rows: readonly DiffRow[], startIndex: number): number {
  const readRight = (row: DiffRow): number | null => {
    if (row.rowType === "unified") return row.modifiedLine;
    return row.right?.lineNumber ?? null;
  };

  for (let offset = 0; offset < rows.length; offset++) {
    const downIdx = startIndex + offset;
    if (downIdx < rows.length) {
      const found = readRight(rows[downIdx]);
      if (found !== null) return found;
    }
    const upIdx = startIndex - offset;
    if (upIdx >= 0) {
      const found = readRight(rows[upIdx]);
      if (found !== null) return found;
    }
  }
  return 1;
}
