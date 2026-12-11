import { useCallback, useEffect, useRef } from "react";
import { AppState, Platform, type TextStyle, type ViewStyle } from "react-native";

// 本插件在不引入 DOM lib 的情况下进行类型检查，仅在此文件内按需声明极少量浏览器全局对象。
interface WebDomRect {
  /** 左边缘距视口左侧距离 */
  left: number;
  /** 上边缘距视口顶部距离 */
  top: number;
  /** 右边缘距视口左侧距离 */
  right: number;
  /** 下边缘距视口顶部距离 */
  bottom: number;
  /** 元素宽度 */
  width: number;
  /** 元素高度 */
  height: number;
}

interface WebDomElement {
  /** 返回元素在视口中的矩形坐标 */
  getBoundingClientRect(): WebDomRect;
  /** 元素是否仍挂载在文档树中 */
  isConnected?: boolean;
  /** 读取属性 */
  getAttribute?(name: string): string | null;
  /** 设置属性 */
  setAttribute?(name: string, value: string): void;
  /** 移除属性 */
  removeAttribute?(name: string): void;
  /** 文本内容 */
  textContent: string | null;
  /** 行内样式对象 */
  style: Record<string, string>;
  /** 从 DOM 移除自身 */
  remove?(): void;
}

declare const document:
  | {
      hidden?: boolean;
      visibilityState?: string;
      body?: {
        appendChild(node: WebDomElement): void;
      };
      createElement?(tag: string): WebDomElement;
      addEventListener(type: string, listener: () => void, options?: boolean): void;
      removeEventListener(type: string, listener: () => void, options?: boolean): void;
    }
  | undefined;

declare const window:
  | {
      innerWidth?: number;
      innerHeight?: number;
      matchMedia?(query: string): { matches: boolean };
      addEventListener(type: string, listener: () => void, options?: boolean): void;
      removeEventListener(type: string, listener: () => void, options?: boolean): void;
    }
  | undefined;

declare const navigator:
  | {
      platform?: string;
      userAgent?: string;
    }
  | undefined;

declare const localStorage:
  | {
      getItem(key: string): string | null;
      setItem(key: string, value: string): void;
      removeItem(key: string): void;
    }
  | undefined;

/**
 * 读取当前桌面端的提交快捷键提示文案（macOS Web 显示 ⌘Enter，Windows/Linux Web 显示 Ctrl+Enter，原生端返回 null）
 */
export function getSubmitShortcutHint(): string | null {
  if (Platform.OS !== "web" || typeof navigator === "undefined") {
    return null;
  }
  const source = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /mac|iphone|ipad|ipod/i.test(source) ? "⌘Enter" : "Ctrl+Enter";
}

/**
 * 读取点击事件中是否按下了 Shift 键（桌面/Web 用于区间选行，原生端安全返回 false）
 */
export function isShiftClickEvent(event: unknown): boolean {
  if (Platform.OS !== "web" || !event || typeof event !== "object") {
    return false;
  }
  const ev = event as { shiftKey?: boolean; nativeEvent?: { shiftKey?: boolean } };
  return Boolean(ev.shiftKey || ev.nativeEvent?.shiftKey);
}

/**
 * 读取按键事件是否为提交快捷键（Cmd+Enter 或 Ctrl+Enter，原生端安全返回 false）
 */
export function isSubmitShortcutEvent(event: unknown): boolean {
  if (Platform.OS !== "web" || !event || typeof event !== "object") {
    return false;
  }
  const ev = event as {
    key?: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    preventDefault?: () => void;
    nativeEvent?: { key?: string; metaKey?: boolean; ctrlKey?: boolean };
  };
  const key = ev.key ?? ev.nativeEvent?.key;
  const mod = Boolean(ev.metaKey || ev.ctrlKey || ev.nativeEvent?.metaKey || ev.nativeEvent?.ctrlKey);
  if (key === "Enter" && mod) {
    ev.preventDefault?.();
    return true;
  }
  return false;
}

/**
 * 桌面/Web 端悬浮提示气泡的配色配置
 */
export interface WebTooltipColors {
  /** 背景色 */
  bg: string;
  /** 边框色 */
  border: string;
  /** 文字前景色 */
  fg: string;
}

/** 悬浮提示单例 DOM 节点 */
let tooltipEl: WebDomElement | null = null;
/** 延迟显示定时器 */
let tooltipShowTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前悬停锚点 DOM 元素 */
let activeTooltipAnchor: WebDomElement | null = null;
/** 上次隐藏时间戳（用于相邻按钮间快速切换提示） */
let lastTooltipHiddenAt = 0;
/** 是否已绑定全局自动隐藏监听 */
let tooltipGlobalListenersBound = false;

/** 悬浮提示首次出现延迟（毫秒） */
const TOOLTIP_OPEN_DELAY_MS = 260;
/** 相邻按钮连续滑动时的热身延迟（毫秒） */
const TOOLTIP_WARM_DELAY_MS = 60;
/** 热身窗口时长（毫秒） */
const TOOLTIP_WARM_WINDOW_MS = 450;

/**
 * 判断指针事件是否来自触摸屏（触摸点击不触发悬浮提示）
 */
function isTouchPointerEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const ev = event as { pointerType?: string; nativeEvent?: { pointerType?: string } };
  return (ev.pointerType ?? ev.nativeEvent?.pointerType) === "touch";
}

/**
 * 从 React Native Web 指针事件中提取底层 DOM 元素
 */
function extractEventElement(event: unknown): WebDomElement | null {
  if (!event || typeof event !== "object") return null;
  const ev = event as {
    currentTarget?: unknown;
    target?: unknown;
    nativeEvent?: { currentTarget?: unknown; target?: unknown };
  };
  const candidates = [ev.currentTarget, ev.nativeEvent?.currentTarget, ev.target, ev.nativeEvent?.target];
  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof (candidate as WebDomElement).getBoundingClientRect === "function"
    ) {
      return candidate as WebDomElement;
    }
  }
  return null;
}

/**
 * 立即隐藏当前悬浮提示气泡（传入 anchor 时仅在匹配当前锚点时隐藏，避免旧离开事件误关新提示）
 */
export function hideWebTooltip(anchor?: WebDomElement | null): void {
  if (anchor && activeTooltipAnchor && activeTooltipAnchor !== anchor) {
    return;
  }
  if (tooltipShowTimer) {
    clearTimeout(tooltipShowTimer);
    tooltipShowTimer = null;
  }
  activeTooltipAnchor = null;
  if (tooltipEl && tooltipEl.style.visibility === "visible") {
    tooltipEl.style.opacity = "0";
    tooltipEl.style.visibility = "hidden";
    lastTooltipHiddenAt = Date.now();
  }
}

/** 全局事件触发的隐藏回调 */
const handleGlobalTooltipHide = () => {
  hideWebTooltip();
};

/**
 * 绑定全局滚动/点击/失焦/按键监听，防止气泡残留
 */
function bindTooltipGlobalListeners(): void {
  if (tooltipGlobalListenersBound) return;
  tooltipGlobalListenersBound = true;
  if (typeof window !== "undefined") {
    window.addEventListener("scroll", handleGlobalTooltipHide, true);
    window.addEventListener("blur", handleGlobalTooltipHide);
    window.addEventListener("resize", handleGlobalTooltipHide);
    window.addEventListener("keydown", handleGlobalTooltipHide, true);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", handleGlobalTooltipHide, true);
  }
}

/**
 * 获取或创建挂在 document.body 下的单例悬浮提示节点（规避 ScrollView 与 overflow 裁切）
 */
function ensureTooltipElement(): WebDomElement | null {
  if (Platform.OS !== "web" || typeof document === "undefined" || !document.body || !document.createElement) {
    return null;
  }
  if (tooltipEl && tooltipEl.isConnected !== false) {
    return tooltipEl;
  }
  const el = document.createElement("div");
  el.setAttribute?.("data-git-panel-tooltip", "1");
  el.style.position = "fixed";
  el.style.left = "0px";
  el.style.top = "0px";
  el.style.zIndex = "2147483647";
  el.style.pointerEvents = "none";
  el.style.padding = "4px 8px";
  el.style.borderRadius = "5px";
  el.style.borderStyle = "solid";
  el.style.borderWidth = "1px";
  el.style.fontSize = "12px";
  el.style.lineHeight = "1.4";
  el.style.fontWeight = "500";
  el.style.fontFamily = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  el.style.maxWidth = "320px";
  el.style.whiteSpace = "pre-wrap";
  el.style.wordBreak = "break-word";
  el.style.boxShadow = "0 4px 12px rgba(0, 0, 0, 0.3)";
  el.style.opacity = "0";
  el.style.visibility = "hidden";
  el.style.transition = "opacity 80ms ease";
  document.body.appendChild(el);
  tooltipEl = el;
  bindTooltipGlobalListeners();
  return el;
}

/**
 * 计算悬浮提示在视口内的防溢出坐标并展示
 */
function showTooltipAtAnchor(anchor: WebDomElement, text: string, colors?: WebTooltipColors): void {
  if (anchor.isConnected === false) return;
  const el = ensureTooltipElement();
  if (!el) {
    // 若宿主环境无 document.body，兜底回退到原生 title 属性
    anchor.setAttribute?.("title", text);
    return;
  }

  el.textContent = text;
  el.style.backgroundColor = colors?.bg ?? "#252526";
  el.style.borderColor = colors?.border ?? "#454545";
  el.style.color = colors?.fg ?? "#f0f0f0";
  // 测量前先归零定位，避免上一次贴近右边界的 left 导致新文案被错误折行
  el.style.left = "0px";
  el.style.top = "0px";
  el.style.visibility = "hidden";
  el.style.opacity = "0";

  const anchorRect = anchor.getBoundingClientRect();
  const tipRect = el.getBoundingClientRect();
  const viewportWidth = (typeof window !== "undefined" && window.innerWidth) || 1280;
  const viewportHeight = (typeof window !== "undefined" && window.innerHeight) || 800;
  const edgeMargin = 8;
  const gapOffset = 6;

  // 水平居中对齐锚点，并钳制在视口安全边距内
  let left = anchorRect.left + anchorRect.width / 2 - tipRect.width / 2;
  const maxLeft = Math.max(edgeMargin, viewportWidth - tipRect.width - edgeMargin);
  if (left < edgeMargin) left = edgeMargin;
  if (left > maxLeft) left = maxLeft;

  // 优先展示在按钮下方；若下方空间不足且上方更宽裕则自动翻转到上方
  const belowTop = anchorRect.bottom + gapOffset;
  const aboveTop = anchorRect.top - tipRect.height - gapOffset;
  let top = belowTop;
  if (belowTop + tipRect.height > viewportHeight - edgeMargin && aboveTop >= edgeMargin) {
    top = aboveTop;
  } else if (top + tipRect.height > viewportHeight - edgeMargin) {
    top = Math.max(edgeMargin, viewportHeight - tipRect.height - edgeMargin);
  }

  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  el.style.visibility = "visible";
  el.style.opacity = "1";
}

/**
 * 预约展示悬浮提示气泡（支持首次延迟与相邻按钮间快速切换）
 */
function scheduleShowTooltip(anchor: WebDomElement, text: string, colors?: WebTooltipColors): void {
  // 在预约定时器前立即绑定全局取消监听，避免首次悬停 260ms 内点击按钮后气泡仍延迟弹出
  bindTooltipGlobalListeners();
  if (tooltipShowTimer) {
    clearTimeout(tooltipShowTimer);
    tooltipShowTimer = null;
  }
  activeTooltipAnchor = anchor;
  const isWarm = Date.now() - lastTooltipHiddenAt < TOOLTIP_WARM_WINDOW_MS;
  const delay = isWarm ? TOOLTIP_WARM_DELAY_MS : TOOLTIP_OPEN_DELAY_MS;

  tooltipShowTimer = setTimeout(() => {
    tooltipShowTimer = null;
    if (activeTooltipAnchor !== anchor) return;
    showTooltipAtAnchor(anchor, text, colors);
  }, delay);
}

/**
 * 清理悬浮提示 DOM 节点与全局事件监听（在插件卸载或热重载时调用）
 */
export function cleanupWebTooltip(): void {
  hideWebTooltip();
  if (tooltipGlobalListenersBound) {
    tooltipGlobalListenersBound = false;
    if (typeof window !== "undefined") {
      window.removeEventListener("scroll", handleGlobalTooltipHide, true);
      window.removeEventListener("blur", handleGlobalTooltipHide);
      window.removeEventListener("resize", handleGlobalTooltipHide);
      window.removeEventListener("keydown", handleGlobalTooltipHide, true);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("pointerdown", handleGlobalTooltipHide, true);
    }
  }
  if (tooltipEl) {
    tooltipEl.remove?.();
    tooltipEl = null;
  }
}

/**
 * 返回桌面/Web 端可直接展开到 View 上的悬浮提示事件属性（原生端返回空对象；点击隐藏由全局捕获监听统一处理，避免干扰 Pressable 事件）
 */
export function webTooltipProps(title?: string, colors?: WebTooltipColors): Record<string, unknown> {
  if (Platform.OS !== "web" || !title) {
    return {};
  }
  return {
    onPointerEnter: (ev: unknown) => {
      if (isTouchPointerEvent(ev)) return;
      const anchor = extractEventElement(ev);
      if (!anchor) return;
      scheduleShowTooltip(anchor, title, colors);
    },
    onPointerLeave: (ev: unknown) => {
      hideWebTooltip(extractEventElement(ev));
    },
  };
}

/**
 * 组件级悬浮提示 Hook：在组件卸载或提示文本清空时自动收起对应气泡（用于图标按钮与胶囊按钮）
 */
export function useWebTooltipProps(title?: string, colors?: WebTooltipColors): Record<string, unknown> {
  const anchorRef = useRef<WebDomElement | null>(null);
  const bg = colors?.bg;
  const border = colors?.border;
  const fg = colors?.fg;

  useEffect(() => {
    if (!title && anchorRef.current) {
      hideWebTooltip(anchorRef.current);
    }
  }, [title]);

  useEffect(() => {
    return () => {
      if (anchorRef.current) {
        hideWebTooltip(anchorRef.current);
      }
    };
  }, []);

  const handlePointerEnter = useCallback(
    (ev: unknown) => {
      if (!title || isTouchPointerEvent(ev)) return;
      const anchor = extractEventElement(ev);
      if (!anchor) return;
      anchorRef.current = anchor;
      scheduleShowTooltip(anchor, title, bg && border && fg ? { bg, border, fg } : undefined);
    },
    [bg, border, fg, title],
  );

  const handlePointerLeave = useCallback((ev: unknown) => {
    hideWebTooltip(extractEventElement(ev) ?? anchorRef.current);
  }, []);

  if (Platform.OS !== "web" || !title) {
    return {};
  }

  return {
    onPointerEnter: handlePointerEnter,
    onPointerLeave: handlePointerLeave,
  };
}

/**
 * 判断当前运行环境是否具备精细指针悬停能力（仅桌面非紧凑且支持 (hover: hover) and (pointer: fine) 时启用悬停显隐，
 * 宽屏纯触屏 Web 平板与移动端原生端均保持按钮常显，避免无法触达行操作）
 */
export function supportsWebHover(compact: boolean): boolean {
  if (Platform.OS !== "web" || compact) {
    return false;
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia("(hover: hover) and (pointer: fine)").matches);
}

/**
 * 返回桌面/Web 端用于监听整行鼠标悬停态的事件属性（自动忽略触摸事件，原生端返回空对象）
 */
export function webHoverProps(onHoverChange: (hovered: boolean) => void): Record<string, unknown> {
  if (Platform.OS !== "web") {
    return {};
  }
  return {
    onPointerEnter: (ev: unknown) => {
      if (isTouchPointerEvent(ev)) return;
      onHoverChange(true);
    },
    onPointerLeave: () => {
      onHoverChange(false);
    },
  };
}

/**
 * 返回桌面/Web 端的光标样式对象（原生端返回空对象）
 */
export function webCursor(cursor: "pointer" | "text" | "default"): ViewStyle {
  if (Platform.OS !== "web") {
    return {};
  }
  return { cursor } as unknown as ViewStyle;
}

/**
 * 返回桌面/Web 端禁止双击选中文字的样式（用于文件树文件名、标签顶栏、行号槽与按钮，避免双击触发浏览器文字高亮）
 */
export function webNoSelect(): TextStyle {
  if (Platform.OS !== "web") {
    return {};
  }
  return { userSelect: "none", WebkitUserSelect: "none" } as unknown as TextStyle;
}

/**
 * 返回桌面/Web 端代码字体抗锯齿样式（对齐 VS Code 默认渲染效果，原生端返回空对象）
 */
export function webCodeFontSmoothing(): TextStyle {
  if (Platform.OS !== "web") {
    return {};
  }
  return { WebkitFontSmoothing: "auto" } as unknown as TextStyle;
}

/**
 * 返回桌面/Web 端 Diff 空缺行的斜纹填充背景样式（原生端退化为纯色背景）
 */
export function webDiagonalStripeStyle(color: string): ViewStyle {
  if (Platform.OS !== "web") {
    return { backgroundColor: color };
  }
  const stripes = `linear-gradient(-45deg, ${color} 12.5%, transparent 12.5%, transparent 50%, ${color} 50%, ${color} 62.5%, transparent 62.5%, transparent 100%)`;
  return {
    backgroundImage: stripes,
    backgroundSize: "8px 8px",
  } as unknown as ViewStyle;
}

/**
 * 判断当前应用页面是否处于前台可见状态（Web 读 document.visibilityState，原生端读 AppState）
 */
export function isPageVisible(): boolean {
  if (Platform.OS === "web") {
    if (typeof document === "undefined") return true;
    return document.visibilityState !== "hidden" && !document.hidden;
  }
  return AppState.currentState === "active" || AppState.currentState === "unknown";
}

/**
 * 订阅应用前后台可见性变化（后台自动暂停主动轮询）
 */
export function subscribePageVisibility(listener: (visible: boolean) => void): () => void {
  if (Platform.OS === "web") {
    if (typeof document === "undefined") return () => {};
    const handle = () => listener(isPageVisible());
    document.addEventListener("visibilitychange", handle);
    return () => {
      document.removeEventListener("visibilitychange", handle);
    };
  }
  const sub = AppState.addEventListener("change", (nextState) => {
    listener(nextState === "active");
  });
  return () => {
    sub.remove();
  };
}

/**
 * Web 端本地存储读取结果（显式区分“不支持/被禁止”与“键不存在”，便于在受限浏览器或移动端回退到宿主存储）
 */
export interface WebStorageReadResult<T> {
  /** 当前运行环境是否允许使用 localStorage */
  available: boolean;
  /** 解析出的 JSON 数据（不存在或解析失败时为 null） */
  value: T | null;
}

/**
 * 在桌面/Web 端安全读取 localStorage 中的 JSON 数据（将 localStorage 属性访问完全置于 try 内，避免浏览器禁用站点存储时抛出 SecurityError）
 */
export function readWebStorageJson<T>(key: string): WebStorageReadResult<T> {
  if (Platform.OS !== "web") {
    return { available: false, value: null };
  }
  try {
    if (typeof localStorage === "undefined") {
      return { available: false, value: null };
    }
    const raw = localStorage.getItem(key);
    if (!raw) {
      return { available: true, value: null };
    }
    return { available: true, value: JSON.parse(raw) as T };
  } catch {
    return { available: false, value: null };
  }
}

/**
 * 在桌面/Web 端安全写入 localStorage 的 JSON 数据（返回是否写入成功；原生端或禁止站点存储/配额不足时安全返回 false）
 */
export function writeWebStorageJson(key: string, value: unknown): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  try {
    if (typeof localStorage === "undefined") {
      return false;
    }
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/**
 * 在桌面/Web 端安全删除 localStorage 指定键（回退到宿主存储时清理残留旧键）
 */
export function removeWebStorageItem(key: string): void {
  if (Platform.OS !== "web") {
    return;
  }
  try {
    if (typeof localStorage === "undefined") {
      return;
    }
    localStorage.removeItem(key);
  } catch {
    // 忽略禁止站点存储时的安全异常
  }
}

/**
 * 获取当前客户端平台桶标识（用于回退到 Daemon 宿主存储时区分 ios / android / web-restricted）
 */
export function getAutoLayoutPlatformBucket(): string {
  return Platform.OS === "web" ? "web-restricted" : Platform.OS;
}
