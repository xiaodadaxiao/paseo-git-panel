/**
 * 单个语法高亮 Token 区间结构（基于单行 0-based UTF-16 字符偏移）
 */
export interface SyntaxTokenSpan {
  /** 行内起始偏移（0-based，包含） */
  start: number;
  /** 行内结束偏移（0-based，不包含） */
  end: number;
  /** 对应调色板 palette 的颜色下标 */
  colorIdx: number;
  /** 字体样式位掩码：1=斜体，2=粗体，4=下划线 */
  fontStyle: number;
}

/**
 * 将单行语法高亮 Token 区间数组编码为紧凑字符串
 * 格式："start,end,colorIdx,fontStyle;..."，用于显著降低 Zod 校验与 JSON 解析耗时。
 */
export function encodeTokenLine(spans: readonly SyntaxTokenSpan[]): string {
  if (spans.length === 0) return "";
  const parts: string[] = new Array(spans.length);
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    parts[i] = `${s.start},${s.end},${s.colorIdx},${s.fontStyle}`;
  }
  return parts.join(";");
}

/**
 * 将紧凑字符串解码为单行语法高亮 Token 区间数组
 */
export function decodeTokenLine(encoded: string): SyntaxTokenSpan[] {
  if (!encoded) return [];
  const rawParts = encoded.split(";");
  const result: SyntaxTokenSpan[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const item = rawParts[i];
    if (!item) continue;
    const nums = item.split(",");
    if (nums.length < 4) continue;
    const start = Number(nums[0]);
    const end = Number(nums[1]);
    const colorIdx = Number(nums[2]);
    const fontStyle = Number(nums[3]);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      result.push({ start, end, colorIdx, fontStyle });
    }
  }
  return result;
}

/**
 * 判断 UTF-16 码元是否为高代理项（0xD800 - 0xDBFF）
 */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * 判断 UTF-16 码元是否为低代理项（0xDC00 - 0xDFFF）
 */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 将 [start, end) 偏移对齐到完整的 UTF-16 代理对边界
 * 防止 Emoji（如 😀 -> 😁）被词级 Diff 切在高低代理项中间导致渲染乱码。
 */
export function alignSurrogateRange(text: string, start: number, end: number): [number, number] {
  const len = text.length;
  let s = Math.max(0, Math.min(start, len));
  let e = Math.max(s, Math.min(end, len));
  if (s > 0 && s < len && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
    s -= 1;
  }
  if (e > 0 && e < len && isLowSurrogate(text.charCodeAt(e)) && isHighSurrogate(text.charCodeAt(e - 1))) {
    e += 1;
  }
  return [s, e];
}

/**
 * 原型安全的字典查询，防止文件名或扩展名命中 Object.prototype 属性（如 constructor、toString）
 */
function lookupOwn(map: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/** 扩展名到 Shiki 语言 ID 的映射表（覆盖全球主流前后端、移动端与运维语言） */
const EXT_TO_LANG: Readonly<Record<string, string>> = {
  // 前端与 Web
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  json: "json",
  jsonc: "jsonc",
  json5: "jsonc",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  csproj: "xml",
  fsproj: "xml",
  vbproj: "xml",
  graphql: "graphql",
  gql: "graphql",
  // 文档与配置
  md: "markdown",
  markdown: "markdown",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  env: "dotenv",
  prisma: "prisma",
  proto: "protobuf",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
  // Shell 与各平台脚本
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  ksh: "shellscript",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "bat",
  cmd: "bat",
  // 后端、系统与移动端
  py: "python",
  pyi: "python",
  pyw: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  php: "php",
  phtml: "php",
  rb: "ruby",
  rake: "ruby",
  gemspec: "ruby",
  sql: "sql",
  dart: "dart",
  lua: "lua",
  groovy: "groovy",
  gradle: "groovy",
  zig: "zig",
  mk: "makefile",
  mak: "makefile",
  dockerfile: "dockerfile",
};

/** 特殊无后缀或固定文件名到 Shiki 语言 ID 的映射表 */
const FILENAME_TO_LANG: Readonly<Record<string, string>> = {
  ".bashrc": "shellscript",
  ".bash_profile": "shellscript",
  ".bash_logout": "shellscript",
  ".zshrc": "shellscript",
  ".zprofile": "shellscript",
  ".zshenv": "shellscript",
  ".profile": "shellscript",
  ".prettierrc": "json",
  ".eslintrc": "json",
  ".babelrc": "json",
  ".swcrc": "json",
  ".editorconfig": "ini",
  ".gitconfig": "ini",
  ".npmrc": "ini",
  ".yarnrc": "ini",
  ".env": "dotenv",
  "tsconfig.json": "jsonc",
  "jsconfig.json": "jsonc",
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  bsdmakefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  fastfile: "ruby",
  vagrantfile: "ruby",
  brewfile: "ruby",
  jenkinsfile: "groovy",
  "cargo.lock": "toml",
  "poetry.lock": "toml",
  pipfile: "toml",
};

/**
 * 根据文件路径推断 Shiki 语法高亮语言标识；未匹配时返回 "text"
 */
export function detectLanguage(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const exact = lookupOwn(FILENAME_TO_LANG, baseName);
  if (exact) {
    return exact;
  }
  // 匹配带变体后缀的常见配置文件（如 Dockerfile.prod、.env.local、tsconfig.app.json）
  if (baseName.startsWith("dockerfile.") || baseName.startsWith("containerfile.")) {
    return "dockerfile";
  }
  if (baseName.startsWith(".env.")) {
    return "dotenv";
  }
  if ((baseName.startsWith("tsconfig.") || baseName.startsWith("jsconfig.")) && baseName.endsWith(".json")) {
    return "jsonc";
  }
  if (baseName.startsWith("makefile.")) {
    return "makefile";
  }
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) {
    return "text";
  }
  const ext = baseName.slice(dotIdx + 1);
  return lookupOwn(EXT_TO_LANG, ext) ?? "text";
}

/**
 * 统一文本换行符为 LF 并返回全文、逐行数组以及每行在全文中的起始偏移
 * 保证 vscode-diff 与 Shiki 始终基于完全一致的字符坐标工作。
 */
export function normalizeTextLines(raw: string): {
  /** 统一为 LF 的全文 */
  text: string;
  /** 按 LF 拆分后的行数组（保留末尾空行） */
  lines: string[];
  /** 每行在 text 中的 0-based 起始偏移 */
  lineStarts: number[];
} {
  const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = text.split("\n");
  const lineStarts: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStarts[i] = offset;
    offset += lines[i].length + 1;
  }
  return { text, lines, lineStarts };
}
