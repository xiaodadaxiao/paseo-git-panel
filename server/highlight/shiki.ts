import { createHash } from "node:crypto";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import langAstro from "@shikijs/langs/astro";
import langBat from "@shikijs/langs/bat";
import langC from "@shikijs/langs/c";
import langCpp from "@shikijs/langs/cpp";
import langCsharp from "@shikijs/langs/csharp";
import langCss from "@shikijs/langs/css";
import langDart from "@shikijs/langs/dart";
import langDockerfile from "@shikijs/langs/dockerfile";
import langDotenv from "@shikijs/langs/dotenv";
import langGo from "@shikijs/langs/go";
import langGraphql from "@shikijs/langs/graphql";
import langGroovy from "@shikijs/langs/groovy";
import langHcl from "@shikijs/langs/hcl";
import langHtml from "@shikijs/langs/html";
import langIni from "@shikijs/langs/ini";
import langJava from "@shikijs/langs/java";
import langJs from "@shikijs/langs/javascript";
import langJson from "@shikijs/langs/json";
import langJsonc from "@shikijs/langs/jsonc";
import langJsx from "@shikijs/langs/jsx";
import langKotlin from "@shikijs/langs/kotlin";
import langLess from "@shikijs/langs/less";
import langLua from "@shikijs/langs/lua";
import langMakefile from "@shikijs/langs/makefile";
import langMarkdown from "@shikijs/langs/markdown";
import langPhp from "@shikijs/langs/php";
import langPowershell from "@shikijs/langs/powershell";
import langPrisma from "@shikijs/langs/prisma";
import langProtobuf from "@shikijs/langs/protobuf";
import langPython from "@shikijs/langs/python";
import langRuby from "@shikijs/langs/ruby";
import langRust from "@shikijs/langs/rust";
import langScss from "@shikijs/langs/scss";
import langShell from "@shikijs/langs/shellscript";
import langSql from "@shikijs/langs/sql";
import langSvelte from "@shikijs/langs/svelte";
import langSwift from "@shikijs/langs/swift";
import langToml from "@shikijs/langs/toml";
import langTsx from "@shikijs/langs/tsx";
import langTs from "@shikijs/langs/typescript";
import langVue from "@shikijs/langs/vue";
import langXml from "@shikijs/langs/xml";
import langYaml from "@shikijs/langs/yaml";
import langZig from "@shikijs/langs/zig";
import themeDarkPlus from "@shikijs/themes/dark-plus";
import themeGithubDark from "@shikijs/themes/github-dark";
import themeGithubLight from "@shikijs/themes/github-light";
import themeLightPlus from "@shikijs/themes/light-plus";
import themeOneDarkPro from "@shikijs/themes/one-dark-pro";
import themeOneLight from "@shikijs/themes/one-light";
import { createHighlighterCore, type HighlighterCore, type LanguageRegistration } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import onigWasm from "shiki/wasm";
import type { ResolvedSyntaxTheme, ThemeMode, highlightChunkRpc } from "../../shared/contracts";
import { encodeTokenLine, type SyntaxTokenSpan } from "../../shared/highlightCodec";

/** 参与语法高亮的最大文件字节数（512KB） */
const MAX_HIGHLIGHT_BYTES = 512 * 1024;

/** 参与语法高亮的最大行数 */
const MAX_HIGHLIGHT_LINES = 5_000;

/** 参与语法高亮的单行最大字符数（用于识别压缩文件并自动跳过） */
const MAX_HIGHLIGHT_LINE_LENGTH = 2_000;

/** 原文源缓存最大条目数（LRU） */
const MAX_SOURCE_CACHE_SIZE = 60;

/** 分词结果缓存最大条目数（LRU） */
const MAX_TOKEN_CACHE_SIZE = 60;

/** 最大并发 Shiki 分词任务数 */
const MAX_TOKENIZE_CONCURRENCY = 2;

/**
 * 缓存的待高亮全文快照
 */
interface HighlightSourceEntry {
  /** 统一 LF 的全文 */
  text: string;
  /** 每行 0-based 起始偏移 */
  lineStarts: number[];
  /** Shiki 语言标识 */
  lang: string;
}

/**
 * 缓存的完整文件高亮分词结果
 */
interface TokenizedFileEntry {
  /** 主题颜色调色板 */
  palette: string[];
  /** 逐行紧凑编码后的 Token 字符串 */
  encodedLines: string[];
}

/**
 * 单例 Shiki 引擎会话（将已加载语法状态与实例绑定，避免 dispose 后状态错乱）
 */
interface HighlighterSession {
  /** Shiki Core 实例 */
  highlighter: HighlighterCore;
  /** 当前实例已加载的语言标识集合 */
  loadedLangs: Set<string>;
  /** 正在并发加载中的语言 Promise 去重表 */
  loadingLangs: Map<string, Promise<void>>;
}

/** 可扩展的语法高亮主题映射表（按配置标识 + 明暗模式映射到 Shiki 主题名） */
const SHIKI_THEME_NAME_MAP: Readonly<Record<ResolvedSyntaxTheme, Readonly<Record<ThemeMode, string>>>> = {
  "one-dark-pro": { dark: "one-dark-pro", light: "one-light" },
  "vscode-plus": { dark: "dark-plus", light: "light-plus" },
  github: { dark: "github-dark", light: "github-light" },
};

/** 静态引入的 44 种主流语言语法模块表（运行时按需懒加载，不阻塞守护进程启动） */
const LANG_MODULES: Readonly<Record<string, LanguageRegistration[]>> = {
  astro: langAstro,
  bat: langBat,
  c: langC,
  cpp: langCpp,
  csharp: langCsharp,
  css: langCss,
  dart: langDart,
  dockerfile: langDockerfile,
  dotenv: langDotenv,
  go: langGo,
  graphql: langGraphql,
  groovy: langGroovy,
  hcl: langHcl,
  html: langHtml,
  ini: langIni,
  java: langJava,
  javascript: langJs,
  json: langJson,
  jsonc: langJsonc,
  jsx: langJsx,
  kotlin: langKotlin,
  less: langLess,
  lua: langLua,
  makefile: langMakefile,
  markdown: langMarkdown,
  php: langPhp,
  powershell: langPowershell,
  prisma: langPrisma,
  protobuf: langProtobuf,
  python: langPython,
  ruby: langRuby,
  rust: langRust,
  scss: langScss,
  shellscript: langShell,
  sql: langSql,
  svelte: langSvelte,
  swift: langSwift,
  toml: langToml,
  tsx: langTsx,
  typescript: langTs,
  vue: langVue,
  xml: langXml,
  yaml: langYaml,
  zig: langZig,
};

/** 单例 Shiki 高亮引擎会话初始化 Promise */
let highlighterSessionPromise: Promise<HighlighterSession> | null = null;

/** 原文源 LRU 缓存 */
const sourceCache = new Map<string, HighlightSourceEntry>();

/** 全文分词结果 LRU 缓存（key = tokenKey:themeMode） */
const tokenizedCache = new Map<string, TokenizedFileEntry>();

/** 进行中的全文分词任务去重表（卸载中断时返回 null） */
const inFlightTokenize = new Map<string, Promise<TokenizedFileEntry | null>>();

/** 正在持有槽位执行分词的活跃任务集合（dispose 时必须等其全部收尾后再销毁实例） */
const activeTokenizePromises = new Set<Promise<unknown>>();

/** 当前 Shiki 生命周期代数（每次 dispose 递增，用于让旧请求立即中止且不污染新实例） */
let sessionEpoch = 0;

/** 是否正处于插件卸载/释放阶段（释放期间拒绝启动新的 Shiki 实例与分词任务） */
let isDisposing = false;

/** 分词有界并发队列状态 */
let activeTokenizeJobs = 0;
/** 等待槽位的队列回调：true=已获分配槽位，false=因卸载取消等待 */
const tokenizeWaiters: Array<(acquired: boolean) => void> = [];

/**
 * 维护 Map 的简单 LRU 插入与淘汰
 */
function setLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/**
 * 读取 LRU 缓存并刷新最近访问顺序
 */
function getLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

/**
 * 获取并发分词槽位；若期间发生卸载/释放返回 false，绝不在关闭过程中创建新 Shiki 实例
 */
async function acquireTokenizeSlot(expectedEpoch: number): Promise<boolean> {
  if (isDisposing || sessionEpoch !== expectedEpoch) {
    return false;
  }
  if (activeTokenizeJobs < MAX_TOKENIZE_CONCURRENCY) {
    activeTokenizeJobs += 1;
    return true;
  }
  const acquired = await new Promise<boolean>((resolve) => {
    tokenizeWaiters.push(resolve);
  });
  if (!acquired) {
    return false;
  }
  // 槽位由 releaseTokenizeSlot 直接交接；若此时已进入新代数，立即归还并中止
  if (isDisposing || sessionEpoch !== expectedEpoch) {
    releaseTokenizeSlot();
    return false;
  }
  return true;
}

/**
 * 释放并发分词槽位（非释放状态下优先直接将槽位交给队首等待者）
 */
function releaseTokenizeSlot(): void {
  if (!isDisposing && tokenizeWaiters.length > 0) {
    const next = tokenizeWaiters.shift();
    if (next) {
      next(true);
      return;
    }
  }
  activeTokenizeJobs = Math.max(0, activeTokenizeJobs - 1);
}

/**
 * 懒加载并复用基于 Oniguruma 内联 WASM 的 Shiki 高亮引擎会话（语言按需动态载入）
 */
async function getHighlighterSession(expectedEpoch: number): Promise<HighlighterSession | null> {
  if (isDisposing || sessionEpoch !== expectedEpoch) {
    return null;
  }
  if (!highlighterSessionPromise) {
    const creatingPromise = createHighlighterCore({
      themes: [
        themeOneDarkPro,
        themeOneLight,
        themeDarkPlus,
        themeLightPlus,
        themeGithubDark,
        themeGithubLight,
      ],
      langs: [],
      engine: createOnigurumaEngine(onigWasm),
    })
      .then((highlighter) => ({
        highlighter,
        loadedLangs: new Set<string>(),
        loadingLangs: new Map<string, Promise<void>>(),
      }))
      .catch((err) => {
        if (highlighterSessionPromise === creatingPromise) {
          highlighterSessionPromise = null;
        }
        throw err;
      });
    highlighterSessionPromise = creatingPromise;
  }
  const session = await highlighterSessionPromise;
  if (isDisposing || sessionEpoch !== expectedEpoch) {
    return null;
  }
  return session;
}

/**
 * 按需将指定语言语法加载到当前 Shiki 会话（并发去重，避免重复加载）
 */
async function ensureLanguageLoaded(session: HighlighterSession, lang: string): Promise<void> {
  if (session.loadedLangs.has(lang)) {
    return;
  }
  const pending = session.loadingLangs.get(lang);
  if (pending) {
    await pending;
    return;
  }
  const grammar = Object.prototype.hasOwnProperty.call(LANG_MODULES, lang) ? LANG_MODULES[lang] : undefined;
  if (!grammar) {
    return;
  }
  const task = session.highlighter
    .loadLanguage(grammar)
    .then(() => {
      session.loadedLangs.add(lang);
    })
    .finally(() => {
      session.loadingLangs.delete(lang);
    });
  session.loadingLangs.set(lang, task);
  await task;
}

/**
 * 校验文本是否符合高亮预算（过滤纯文本、大文件与超长压缩行）
 */
function canHighlight(text: string, lines: readonly string[], lang: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(LANG_MODULES, lang)) return false;
  if (lines.length === 0 || lines.length > MAX_HIGHLIGHT_LINES) return false;
  if (Buffer.byteLength(text, "utf8") > MAX_HIGHLIGHT_BYTES) return false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > MAX_HIGHLIGHT_LINE_LENGTH) {
      return false;
    }
  }
  return true;
}

/**
 * 将规范化后的全文登记到服务端高亮源缓存并返回内容寻址的 tokenKey
 * 超出预算或不支持的语言返回 null，由客户端按纯文本渲染。
 */
export function registerHighlightSource(
  text: string,
  lines: readonly string[],
  lineStarts: number[],
  lang: string,
): string | null {
  if (isDisposing || !canHighlight(text, lines, lang)) {
    return null;
  }
  const tokenKey = createHash("sha1").update(lang).update("\0").update(text).digest("hex");
  setLru(sourceCache, tokenKey, { text, lineStarts, lang }, MAX_SOURCE_CACHE_SIZE);
  return tokenKey;
}

/**
 * 对完整文件执行一次 Shiki 分词并转为调色板 + 逐行紧凑编码缓存；若期间触发卸载则返回 null
 */
async function tokenizeFullSource(
  source: HighlightSourceEntry,
  themeMode: ThemeMode,
  syntaxTheme: ResolvedSyntaxTheme,
  expectedEpoch: number,
): Promise<TokenizedFileEntry | null> {
  const session = await getHighlighterSession(expectedEpoch);
  if (!session) return null;
  await ensureLanguageLoaded(session, source.lang);
  if (isDisposing || sessionEpoch !== expectedEpoch) {
    return null;
  }
  const themeName = SHIKI_THEME_NAME_MAP[syntaxTheme][themeMode];
  const result = session.highlighter.codeToTokensBase(source.text, {
    lang: source.lang,
    theme: themeName,
  });

  const palette: string[] = [];
  const colorIndexMap = new Map<string, number>();
  const getColorIdx = (color: string | undefined): number => {
    const normalized = color ?? "";
    let idx = colorIndexMap.get(normalized);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(normalized);
      colorIndexMap.set(normalized, idx);
    }
    return idx;
  };

  const lineCount = source.lineStarts.length;
  const encodedLines: string[] = new Array(lineCount);

  for (let lineIdx = 0; lineIdx < lineCount; lineIdx++) {
    const tokens = result[lineIdx];
    if (!tokens || tokens.length === 0) {
      encodedLines[lineIdx] = "";
      continue;
    }
    const lineStart = source.lineStarts[lineIdx] ?? 0;
    const spans: SyntaxTokenSpan[] = [];
    let fallbackCursor = 0;
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t];
      const len = token.content.length;
      if (len === 0) continue;
      // Shiki token.offset 是全文偏移，减去行起点得到行内 0-based UTF-16 偏移
      const start = typeof token.offset === "number" ? Math.max(0, token.offset - lineStart) : fallbackCursor;
      const end = start + len;
      fallbackCursor = end;
      const colorIdx = getColorIdx(token.color);
      const fontStyle = token.fontStyle ?? 0;
      spans.push({ start, end, colorIdx, fontStyle });
    }
    encodedLines[lineIdx] = encodeTokenLine(spans);
  }

  return { palette, encodedLines };
}

/**
 * 获取或触发整文件分词（按 tokenKey:themeMode:syntaxTheme 去重，并受最大并发预算与卸载屏障约束）
 */
async function getOrTokenize(
  tokenKey: string,
  source: HighlightSourceEntry,
  themeMode: ThemeMode,
  syntaxTheme: ResolvedSyntaxTheme,
): Promise<TokenizedFileEntry | null> {
  const expectedEpoch = sessionEpoch;
  if (isDisposing) {
    return null;
  }
  const cacheKey = `${tokenKey}:${themeMode}:${syntaxTheme}`;
  const cached = getLru(tokenizedCache, cacheKey);
  if (cached) {
    return cached;
  }
  const existing = inFlightTokenize.get(cacheKey);
  if (existing) {
    return existing;
  }

  let task!: Promise<TokenizedFileEntry | null>;
  task = (async (): Promise<TokenizedFileEntry | null> => {
    const acquired = await acquireTokenizeSlot(expectedEpoch);
    if (!acquired) {
      return null;
    }
    if (isDisposing || sessionEpoch !== expectedEpoch) {
      releaseTokenizeSlot();
      return null;
    }
    const running = (async (): Promise<TokenizedFileEntry | null> => {
      try {
        const entry = await tokenizeFullSource(source, themeMode, syntaxTheme, expectedEpoch);
        if (entry && !isDisposing && sessionEpoch === expectedEpoch) {
          setLru(tokenizedCache, cacheKey, entry, MAX_TOKEN_CACHE_SIZE);
        }
        return entry;
      } finally {
        releaseTokenizeSlot();
      }
    })();
    activeTokenizePromises.add(running);
    try {
      return await running;
    } finally {
      activeTokenizePromises.delete(running);
      if (inFlightTokenize.get(cacheKey) === task) {
        inFlightTokenize.delete(cacheKey);
      }
    }
  })();

  inFlightTokenize.set(cacheKey, task);
  return task;
}

/**
 * 处理 highlight.chunk RPC：按行区间分块返回紧凑编码后的语法高亮 Token
 */
export async function handleHighlightChunk(
  input: RpcInput<typeof highlightChunkRpc>,
): Promise<RpcOutput<typeof highlightChunkRpc>> {
  if (isDisposing) {
    return {
      palette: [],
      startLine: input.startLine,
      lines: [],
      skipped: true,
      expired: true,
    };
  }
  const source = getLru(sourceCache, input.tokenKey);
  if (!source) {
    return {
      palette: [],
      startLine: input.startLine,
      lines: [],
      skipped: false,
      expired: true,
    };
  }

  const syntaxTheme = input.syntaxTheme ?? "one-dark-pro";
  const tokenized = await getOrTokenize(input.tokenKey, source, input.themeMode, syntaxTheme);
  if (!tokenized) {
    return {
      palette: [],
      startLine: input.startLine,
      lines: [],
      skipped: true,
      expired: true,
    };
  }
  const start = Math.max(0, Math.min(input.startLine, tokenized.encodedLines.length));
  const end = Math.max(start, Math.min(input.endLine, tokenized.encodedLines.length));

  return {
    palette: tokenized.palette,
    startLine: start,
    lines: tokenized.encodedLines.slice(start, end),
    skipped: false,
    expired: false,
  };
}

/**
 * 释放 Shiki 引擎与高亮缓存（插件卸载时调用：先停接单并清空等待队列，等在途分词全部结束再销毁实例）
 */
export async function disposeHighlighter(): Promise<void> {
  isDisposing = true;
  sessionEpoch += 1;
  const disposeEpoch = sessionEpoch;

  // 立即取消所有排队中但尚未拿到槽位的任务，防止其在关闭期间新建 Shiki 实例
  while (tokenizeWaiters.length > 0) {
    const waiter = tokenizeWaiters.shift();
    if (waiter) waiter(false);
  }

  sourceCache.clear();
  tokenizedCache.clear();
  inFlightTokenize.clear();

  const pending = highlighterSessionPromise;
  highlighterSessionPromise = null;

  // 等待已持有槽位的在途分词/语法加载完成，杜绝 "Shiki instance has been disposed" 竞态报错
  if (activeTokenizePromises.size > 0) {
    await Promise.allSettled([...activeTokenizePromises]);
  }

  if (pending) {
    try {
      const session = await pending;
      session.highlighter.dispose();
    } catch {
      // 忽略释放阶段的初始化失败异常
    }
  }

  if (sessionEpoch === disposeEpoch) {
    isDisposing = false;
  }
}
