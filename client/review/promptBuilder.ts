/**
 * 单条被选中的代码行快照（用于构造发给 Agent 的精确批注上下文）
 */
export interface SelectedCodeLine {
  /** 所属侧别：original=变更前/左侧，modified=变更后/右侧，file=文件预览 */
  side: "original" | "modified" | "file";
  /** 该行所属工作区相对路径（重命名时左侧为旧路径，右侧为新路径） */
  path?: string;
  /** 该侧版本标识（例如 "working-tree@a1b2c3d4"、"HEAD a1b2c3d"、"index 9f8e7d6"） */
  versionRef: string;
  /** 1-based 行号 */
  lineNumber: number;
  /** 该行原始文本 */
  text: string;
  /** Diff 行前缀符号（"+"、"-"、" "，文件预览模式为空） */
  prefix?: "+" | "-" | " ";
}

/**
 * AI 审阅批注 Markdown 文案标签（支持按界面语言切换中英文）
 */
export interface ReviewPromptLabels {
  /** 变更前侧别标签 */
  before: string;
  /** 变更后侧别标签 */
  after: string;
  /** 批注正文前缀 */
  commentPrefix: string;
  /** 未填写批注时的默认提示 */
  defaultComment: string;
}

/** 默认英文 Markdown 批注标签 */
const DEFAULT_REVIEW_PROMPT_LABELS: ReviewPromptLabels = {
  before: "before",
  after: "after",
  commentPrefix: "Comment: ",
  defaultComment: "Please review the code snippet above.",
};

/**
 * AI 审阅批注构造入参
 */
export interface ReviewPromptInput {
  /** 默认工作区相对路径（行级未显式指定 path 时兜底使用） */
  workspaceRelativePath: string;
  /** 代码语言标识（用于 Markdown 代码块围栏） */
  lang: string;
  /** 用户输入的审阅意见 */
  comment: string;
  /** 选中的代码行列表（按视图出现顺序） */
  lines: readonly SelectedCodeLine[];
  /** 可选的本地化标签（未传时使用英文默认值） */
  labels?: Partial<ReviewPromptLabels>;
}

/**
 * 连续同侧代码段分组
 */
interface ContiguousSegment {
  /** 侧别 */
  side: SelectedCodeLine["side"];
  /** 该段所属工作区相对路径 */
  path: string;
  /** 版本引用 */
  versionRef: string;
  /** 起始行号 */
  startLine: number;
  /** 结束行号 */
  endLine: number;
  /** 行内容列表 */
  lines: SelectedCodeLine[];
}

/**
 * 将选中的代码行按「路径 + 侧别 + 版本 + 连续行号」拆分为清晰的连续段落
 * 防止在 Unified Diff 中混选删除行与新增行（或重命名双侧）时行号或路径错绑误导 Agent。
 */
export function groupSelectedSegments(
  lines: readonly SelectedCodeLine[],
  defaultPath = "",
): ContiguousSegment[] {
  if (lines.length === 0) return [];
  const groups: ContiguousSegment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const linePath = line.path ?? defaultPath;
    const prev = groups[groups.length - 1];
    if (
      prev &&
      prev.path === linePath &&
      prev.side === line.side &&
      prev.versionRef === line.versionRef &&
      line.lineNumber === prev.endLine + 1
    ) {
      prev.endLine = line.lineNumber;
      prev.lines.push(line);
    } else {
      groups.push({
        side: line.side,
        path: linePath,
        versionRef: line.versionRef,
        startLine: line.lineNumber,
        endLine: line.lineNumber,
        lines: [line],
      });
    }
  }

  return groups;
}

/**
 * 格式化单个行号区间字符串（单行如 "42"，多行如 "42-48"）
 */
export function formatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
}

/**
 * 格式化侧别与版本说明标签
 */
function formatSideBadge(segment: ContiguousSegment, labels: ReviewPromptLabels): string {
  if (segment.side === "file") {
    return segment.versionRef ? ` (${segment.versionRef})` : "";
  }
  if (segment.side === "original") {
    return ` (${labels.before} / ${segment.versionRef})`;
  }
  return ` (${labels.after} / ${segment.versionRef})`;
}

/**
 * 构造发送给 Paseo 工作区 Agent 的结构化 Code Review Markdown 提示词
 */
export function buildReviewMarkdownPrompt(input: ReviewPromptInput): string {
  const labels: ReviewPromptLabels = {
    before: input.labels?.before ?? DEFAULT_REVIEW_PROMPT_LABELS.before,
    after: input.labels?.after ?? DEFAULT_REVIEW_PROMPT_LABELS.after,
    commentPrefix: input.labels?.commentPrefix ?? DEFAULT_REVIEW_PROMPT_LABELS.commentPrefix,
    defaultComment: input.labels?.defaultComment ?? DEFAULT_REVIEW_PROMPT_LABELS.defaultComment,
  };
  const segments = groupSelectedSegments(input.lines, input.workspaceRelativePath);
  const fenceLang = input.lang && input.lang !== "text" ? input.lang : "";
  const trimmedComment = input.comment.trim();
  const blocks: string[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const rangeStr = formatLineRange(seg.startLine, seg.endLine);
    const badge = formatSideBadge(seg, labels);
    const header = `\`${seg.path}:${rangeStr}\`${badge}`;
    const codeBody = seg.lines
      .map((item) => (item.prefix ? `${item.prefix} ${item.text}` : item.text))
      .join("\n");
    const fence = codeBody.includes("```") ? "````" : "```";
    blocks.push(`${header}\n${fence}${fenceLang}\n${codeBody}\n${fence}`);
  }

  const commentSection = trimmedComment
    ? `> ${labels.commentPrefix}${trimmedComment.replace(/\n/g, "\n> ")}`
    : `> ${labels.defaultComment}`;
  return `${blocks.join("\n\n")}\n\n${commentSection}\n`;
}
