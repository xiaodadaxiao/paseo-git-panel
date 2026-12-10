import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { highlightChunkRpc, type ResolvedSyntaxTheme, type ThemeMode } from "../../shared/contracts";
import { decodeTokenLine, type SyntaxTokenSpan } from "../../shared/highlightCodec";

/** 每次向服务端拉取语法高亮的行块大小 */
const HIGHLIGHT_CHUNK_SIZE = 256;

/**
 * 阶段二渐进式分块 Shiki 高亮 Hook
 * 首帧先由调用方立刻渲染纯文本/词级 Diff，本 Hook 按可视行范围分块向 Daemon 拉取紧凑编码后的语法 Token。
 * 支持缓存键淘汰恢复后通过 refreshEpoch 释放去重标记并重试分块拉取。
 */
export function useProgressiveHighlight(
  tokenKey: string | null,
  totalLines: number,
  themeMode: ThemeMode,
  syntaxTheme: ResolvedSyntaxTheme,
  onExpired?: () => void,
  refreshEpoch = 0,
): {
  /** 当前主题调色板 */
  palette: string[];
  /** 按 0-based 行索引存储的解码后语法 Token 映射表 */
  tokensByLine: ReadonlyMap<number, SyntaxTokenSpan[]>;
  /** 请求加载覆盖指定 [startLine, endLine) 范围的高亮分块 */
  ensureRange: (startLine: number, endLine: number) => void;
} {
  const fetchChunk = useRpc(highlightChunkRpc);
  const [palette, setPalette] = useState<string[]>([]);
  const [tokensByLine, setTokensByLine] = useState<Map<number, SyntaxTokenSpan[]>>(() => new Map());

  const activeSessionRef = useRef(0);
  const requestedChunksRef = useRef<Set<number>>(new Set());
  const expiredNotifiedRef = useRef(false);
  // 记住当前视图最近请求的可视行区间：仅在切换文件(tokenKey)时清空，切换主题时用于立刻重拉当前视口行
  const lastRangeRef = useRef<{ start: number; end: number } | null>(null);
  const prevTokenKeyRef = useRef<string | null>(tokenKey);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  // tokenKey、明暗模式或语法高亮主题变化时完全重置高亮状态，实现设置切换实时生效
  useEffect(() => {
    activeSessionRef.current += 1;
    requestedChunksRef.current = new Set();
    expiredNotifiedRef.current = false;
    if (prevTokenKeyRef.current !== tokenKey) {
      prevTokenKeyRef.current = tokenKey;
      lastRangeRef.current = null;
    }
    setPalette([]);
    setTokensByLine(new Map());
  }, [tokenKey, themeMode, syntaxTheme]);

  // 服务端重建源缓存（即使同一文件内容返回相同 tokenKey）时清空去重集，允许重新拉取之前过期的分块
  useEffect(() => {
    if (refreshEpoch > 0) {
      requestedChunksRef.current = new Set();
      expiredNotifiedRef.current = false;
    }
  }, [refreshEpoch]);

  const loadChunkIndex = useCallback(
    (chunkIndex: number) => {
      if (!tokenKey || totalLines <= 0) return;
      const startLine = chunkIndex * HIGHLIGHT_CHUNK_SIZE;
      if (startLine >= totalLines) return;
      if (requestedChunksRef.current.has(chunkIndex)) return;

      requestedChunksRef.current.add(chunkIndex);
      const sessionId = activeSessionRef.current;
      const endLine = Math.min(totalLines, startLine + HIGHLIGHT_CHUNK_SIZE);

      void fetchChunk({ tokenKey, themeMode, syntaxTheme, startLine, endLine })
        .then((res) => {
          if (activeSessionRef.current !== sessionId) return;
          if (res.expired) {
            // 释放去重标记，待父级重新注册源码缓存后可再次拉取同一分块
            requestedChunksRef.current.delete(chunkIndex);
            if (!expiredNotifiedRef.current) {
              expiredNotifiedRef.current = true;
              onExpiredRef.current?.();
            }
            return;
          }
          if (res.skipped) return;
          if (res.palette.length > 0) {
            setPalette((prev) => (prev.length === res.palette.length ? prev : res.palette));
          }
          setTokensByLine((prev) => {
            const next = new Map(prev);
            for (let i = 0; i < res.lines.length; i++) {
              const lineIdx = res.startLine + i;
              const encoded = res.lines[i];
              next.set(lineIdx, encoded ? decodeTokenLine(encoded) : []);
            }
            return next;
          });
        })
        .catch(() => {
          if (activeSessionRef.current === sessionId) {
            requestedChunksRef.current.delete(chunkIndex);
          }
        });
    },
    [fetchChunk, syntaxTheme, themeMode, tokenKey, totalLines],
  );

  const ensureRange = useCallback(
    (startLine: number, endLine: number) => {
      if (!tokenKey || totalLines <= 0) return;
      const clampedStart = Math.max(0, Math.min(startLine, totalLines - 1));
      const clampedEnd = Math.max(clampedStart + 1, Math.min(endLine, totalLines));
      lastRangeRef.current = { start: clampedStart, end: clampedEnd };
      const firstChunk = Math.floor(clampedStart / HIGHLIGHT_CHUNK_SIZE);
      const lastChunk = Math.floor((clampedEnd - 1) / HIGHLIGHT_CHUNK_SIZE);
      for (let c = firstChunk; c <= lastChunk; c++) {
        loadChunkIndex(c);
      }
    },
    [loadChunkIndex, tokenKey, totalLines],
  );

  // 初始化、主题切换或源缓存恢复后预加载首屏块，并重拉当前可视区所在分块（避免停留在深处行号时失色）
  useEffect(() => {
    if (tokenKey && totalLines > 0) {
      loadChunkIndex(0);
      const savedRange = lastRangeRef.current;
      if (savedRange) {
        ensureRange(savedRange.start, savedRange.end);
      }
    }
  }, [tokenKey, themeMode, syntaxTheme, totalLines, refreshEpoch, loadChunkIndex, ensureRange]);

  return { palette, tokensByLine, ensureRange };
}
