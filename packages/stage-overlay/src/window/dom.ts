/**
 * dom.ts — 窗口层唯一直接触碰 DOM 的薄适配（**不 import `@tauri-apps/api`**）。
 *
 * 为什么经 `globalThis as any`：overlay 的 tsconfig 只继承根 base 的 `lib: ["ES2022"]`
 * 与 `types: ["node"]`，**没有 DOM lib**（且不许改 tsconfig）。纯逻辑模块不碰 DOM；
 * 本文件把真实 `Element` 适配成 hit-test 用的 `HitNodeLike`，并负责舞台根节点、
 * 提示条、降级清场按钮的自包含挂载（内联样式，不依赖额外 CSS 文件）。
 *
 * 分层：tauri-window.ts 负责轮询与 Tauri 调用，本文件只做「读 DOM / 改 DOM 样式」。
 */

import type { CssPoint, HitNodeLike } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */
function global(): any {
  return globalThis as any;
}

export function getDocument(): any {
  return global().document ?? null;
}

export function getWindow(): any {
  return global().window ?? null;
}

/**
 * 确保舞台根节点与播放器挂载点存在。
 * - `#dsh-stage-root`：全屏固定容器，默认 `pointer-events:none`、透明，由窗口层控制 opacity；
 * - `#dsh-stage-player`：播放器（MainAgent 实现）挂载角色/气泡/按钮的容器。
 * 返回的节点在非浏览器环境（如 vitest node）下为 null，调用方需判空。
 */
export function ensureStageDom(): { root: any; player: any } {
  const doc = getDocument();
  if (!doc || !doc.createElement) return { root: null, player: null };

  let root = doc.getElementById('dsh-stage-root');
  if (!root) {
    root = doc.createElement('div');
    root.id = 'dsh-stage-root';
    Object.assign(root.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '100vw',
      height: '100vh',
      zIndex: '2147483647',
      pointerEvents: 'none',
      overflow: 'hidden',
      background: 'transparent',
      opacity: '0',
      // 不拦截任何系统级手势；真正的穿透由 setIgnoreCursorEvents 控制。
      userSelect: 'none',
    });
    (doc.body ?? doc.documentElement).appendChild(root);
  }

  let player = doc.getElementById('dsh-stage-player');
  if (!player) {
    player = doc.createElement('div');
    player.id = 'dsh-stage-player';
    Object.assign(player.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '100%',
      height: '100%',
      pointerEvents: 'none',
    });
    root.appendChild(player);
  }

  return { root, player };
}

/** 播放器挂载容器（供 main.ts 传给 StagePlayer.mount）。 */
export function getPlayerContainer(): any {
  return ensureStageDom().player;
}

/** 把真实 Element 适配成纯逻辑用的 HitNodeLike（dataset/closest 透传，不依赖 DOM 类型）。 */
export function toHitNodeLike(el: any): HitNodeLike | null {
  if (!el || typeof el !== 'object') return null;
  const dataset = (el.dataset ?? {}) as Record<string, string | undefined>;
  return {
    dataset,
    getAttribute: (name: string) =>
      typeof el.getAttribute === 'function' ? el.getAttribute(name) : null,
    closest: (selector: string) => {
      if (typeof el.closest !== 'function') return null;
      try {
        const found = el.closest(selector);
        return found ? toHitNodeLike(found) : null;
      } catch {
        return null;
      }
    },
  };
}

/** 视口 CSS 坐标处的最上层元素（经 HitNodeLike 适配）；异常/无 DOM 返回 null。 */
export function elementFromPoint(point: CssPoint): HitNodeLike | null {
  const doc = getDocument();
  if (!doc || typeof doc.elementFromPoint !== 'function') return null;
  try {
    return toHitNodeLike(doc.elementFromPoint(point.x, point.y));
  } catch {
    return null;
  }
}

/** 设置舞台根节点透明度（0=看不见但窗口存活，绝不 hide）。 */
export function setStageOpacity(opacity: number): void {
  const { root } = ensureStageDom();
  if (root) root.style.opacity = String(Math.min(1, Math.max(0, opacity)));
}

let noticeEl: any = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 底部居中轻提示（清场反馈 / 热键降级提示）。`ttlMs>0` 时自动消失；传 null 清除。
 * 提示条自身 pointer-events:none，不挡点击。
 *
 * 必须挂在 body 上、**不能挂进 `#dsh-stage-root`**：清场时窗口层把舞台根节点
 * opacity 设为 0（不 hide 窗口），若提示是它的子节点会被一起隐藏，
 * 用户按了清场热键就完全看不到任何反馈（PROTOCOL §9.2 要求有轻量反馈）。
 */
export function setNotice(text: string | null, ttlMs = 6000): void {
  const doc = getDocument();
  if (!doc || !doc.body) return;

  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (text === null || text.length === 0) {
    if (noticeEl && noticeEl.parentNode) noticeEl.parentNode.removeChild(noticeEl);
    noticeEl = null;
    return;
  }

  if (!noticeEl) {
    noticeEl = doc.createElement('div');
    noticeEl.id = 'dsh-stage-notice';
    Object.assign(noticeEl.style, {
      position: 'fixed',
      left: '50%',
      bottom: '12px',
      transform: 'translateX(-50%)',
      maxWidth: '80vw',
      padding: '8px 14px',
      borderRadius: '10px',
      background: 'rgba(20,20,28,0.82)',
      color: '#fff',
      font: '13px/1.5 "Microsoft YaHei", system-ui, sans-serif',
      whiteSpace: 'normal',
      textAlign: 'center',
      pointerEvents: 'none',
      zIndex: '2147483647',
      boxShadow: '0 4px 18px rgba(0,0,0,0.35)',
    });
    doc.body.appendChild(noticeEl);
  }
  noticeEl.textContent = text;

  if (ttlMs > 0) {
    noticeTimer = setTimeout(() => setNotice(null), ttlMs);
  }
}

/**
 * 热键注册失败时的窗口内降级清场按钮（固定右上角，自包含内联样式）。
 * 带 `data-stage-hit="chrome"`，轮询命中 chrome 时会强制放开穿透，保证空态也能点。
 * 返回卸载函数。
 */
export function mountPanicButton(onPanic: () => void): () => void {
  const doc = getDocument();
  const { root } = ensureStageDom();
  if (!doc || !root) return () => {};

  const btn = doc.createElement('button');
  btn.id = 'dsh-stage-panic-btn';
  btn.type = 'button';
  btn.setAttribute('data-stage-hit', 'chrome');
  btn.setAttribute('data-target-id', 'panic-button');
  btn.textContent = '立即清场（热键不可用）';
  Object.assign(btn.style, {
    position: 'absolute',
    top: '10px',
    right: '10px',
    padding: '8px 12px',
    borderRadius: '8px',
    border: '1px solid rgba(255,120,120,0.6)',
    background: 'rgba(120,20,20,0.85)',
    color: '#fff',
    font: '13px/1.2 "Microsoft YaHei", system-ui, sans-serif',
    cursor: 'pointer',
    pointerEvents: 'auto',
    zIndex: '2147483647',
  });
  btn.addEventListener('click', (event: any) => {
    event?.stopPropagation?.();
    try {
      onPanic();
    } catch {
      /* 清场回调异常不能冒泡成未捕获错误 */
    }
  });
  root.appendChild(btn);

  // ⚠️ 自动隐藏（2026-12-14 用户要求："这个按钮不能隐藏吗？"）。
  //
  // 这个按钮只是热键彻底不可用时的救命入口，不该长期钉在屏幕右上角：
  // 常驻会一直占着一块可点区域（穿透会被它顶掉），也挡视野。
  // 挂 14 秒后淡出移除；期间用户点一次就立刻清场，按钮随之消失。
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  const removeSelf = () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (btn.parentNode) btn.parentNode.removeChild(btn);
  };
  btn.addEventListener('click', () => {
    // 点过就完成任务了，别再赖在屏幕上。
    setTimeout(removeSelf, 400);
  });
  hideTimer = setTimeout(() => {
    btn.style.transition = 'opacity 600ms ease';
    btn.style.opacity = '0';
    setTimeout(removeSelf, 700);
  }, 14000);

  return removeSelf;
}

/**
 * 在舞台根节点上做事件委托：点击带 `data-stage-hit` 的元素时回调适配后的节点。
 * 播放器渲染的角色/气泡/按钮只要打了约定标记，就无需窗口层知道具体 DOM 结构。
 * 返回取消监听函数。
 */
export function onStageClick(handler: (node: HitNodeLike, rawEvent: any) => void): () => void {
  const { root } = ensureStageDom();
  if (!root || typeof root.addEventListener !== 'function') return () => {};

  const listener = (event: any) => {
    try {
      const target = toHitNodeLike(event?.target);
      const marked = target?.closest?.('[data-stage-hit]') ?? target;
      if (marked?.dataset?.stageHit) handler(marked, event);
    } catch {
      /* 点击委托永不抛 */
    }
  };
  root.addEventListener('click', listener);
  return () => root.removeEventListener('click', listener);
}
