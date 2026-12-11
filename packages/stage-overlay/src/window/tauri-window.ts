/**
 * tauri-window.ts — 窗口层唯一的 Tauri Window glue（允许 import `@tauri-apps/api`）。
 *
 * 职责（ROUND2-CONTRACT §5.1/§5.3/§5.4）：
 * 1. 透明置顶窗口：启动按主显示器工作区铺一条底部舞台条，alwaysOnTop 由守卫定时补；
 * 2. 点击穿透：30ms 轮询 `cursorPosition()-innerPosition()` 再除 `scaleFactor()` 得 CSS 坐标，
 *    `document.elementFromPoint()` + 纯逻辑 hit-test 判定是否命中角色/气泡/按钮，
 *    仅在 ignore 状态翻转时调 `setIgnoreCursorEvents`（避免高频 IPC）；
 * 3. 多屏/缩放：所有物理↔CSS 换算走 coords.ts，显示器选择走 pickMonitorFor*，
 *    监听 onScaleChanged/onMoved/onResized 刷新；
 * 4. 置顶守卫：GUARD_TICK_MS 读 isAlwaysOnTop，被降级立即补、周期兜底补；
 * 5. 贴边自动隐藏：几何用 snap.ts、状态机用 edge-hide.ts，隐藏=滑出屏外留 peek 条，**不 hide()**；
 * 6. 可见性：空态/清场用根节点 opacity=0 + 穿透，**绝不 win.hide()/show()**。
 *
 * 本文件所有 Tauri/DOM 调用都 try/catch，任何一步失败都不能让轮询链崩掉。
 * 注意：本机无 Rust/cargo，本文件**未编译、未运行**，仅通过 tsc 类型检查与纯逻辑单测。
 */

import {
  availableMonitors,
  cursorPosition,
  getCurrentWindow,
  PhysicalPosition,
  PhysicalSize,
  primaryMonitor,
} from '@tauri-apps/api/window';
import type { Monitor, Window as TauriWindow } from '@tauri-apps/api/window';
import { DEFAULT_STAGE_SETTINGS, type StageSettings } from '@dsh-stage/protocol';

import {
  pickMonitorForPoint,
  pickMonitorForWindow,
  physicalRectToCss,
  physicalToCss,
  physicalToWindowCss,
  safeScaleFactor,
} from './coords';
import { pointInRect, resolveHit } from './hit-test';
import {
  initTopmostGuard,
  reduceTopmostGuard,
  shouldReassert,
  GUARD_TICK_MS,
  type TopmostGuardState,
} from './topmost-guard';
import {
  initEdgeHide,
  reduceEdgeHide,
  shouldSlideHidden,
  shouldSlideVisible,
  type EdgeHideState,
} from './edge-hide';
import {
  computeEdgeLayout,
  DEFAULT_SNAP_CONFIG,
  type EdgeLayout,
  type WorkArea,
} from './snap';
import { initVisibility, reduceVisibility, type VisibilityState } from './visibility';
import type {
  HitKind,
  HitNodeLike,
  HitResult,
  HitTarget,
  MonitorInfo,
  PhysicalRect,
} from './types';
import * as dom from './dom';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const HIT_POLL_INTERVAL_MS = 30;
/** 底部舞台条默认高度（CSS px）。角色渲染尺寸冻结 110px，条高留出气泡空间。 */
export const DEFAULT_STRIP_HEIGHT_CSS_PX = 240;

export interface TauriStageWindowOptions {
  /** 播放器注册的命中矩形（CSS 视口坐标）；每轮读取最新引用。 */
  getHitTargets?: () => readonly HitTarget[];
  /** 命中类型变化回调（main 可用于日志/联动）。 */
  onHitChange?: (hit: HitResult) => void;
  /** 点击带 data-stage-hit 的元素（main 据此发 ACTOR_CLICKED）。 */
  onStageClick?: (node: HitNodeLike, rawEvent: unknown) => void;
  /** 轮询间隔，默认 30ms。 */
  pollIntervalMs?: number;
  /** 底部舞台条高度 CSS px，默认 240。 */
  stripHeightCss?: number;
  /** 启动时贴合主显示器工作区底部，默认 true。 */
  fitBottomStrip?: boolean;
}

export interface TauriStageWindow {
  readonly isTauri: boolean;
  start(): Promise<void>;
  stop(): void;
  setSettings(settings: StageSettings): Promise<void>;
  setStageVisible(active: boolean): Promise<void>;
  triggerPanicClearLocal(): Promise<void>;
  setHitTargets(targets: readonly HitTarget[]): void;
  getHitTargets(): readonly HitTarget[];
  fitBottomStrip(): Promise<void>;
  snapToEdge(): Promise<void>;
  /** 关闭窗口（托盘「退出舞台」）。 */
  close(): Promise<void>;
}

function globalAny(): any {
  return globalThis as any;
}

function toMonitorInfo(m: Monitor): MonitorInfo {
  return {
    name: m.name ?? null,
    scaleFactor: safeScaleFactor(m.scaleFactor),
    position: { x: m.position.x, y: m.position.y },
    size: { width: m.size.width, height: m.size.height },
    workArea: {
      position: { x: m.workArea.position.x, y: m.workArea.position.y },
      size: { width: m.workArea.size.width, height: m.workArea.size.height },
    },
  };
}

export function createTauriStageWindow(
  options: TauriStageWindowOptions = {},
): TauriStageWindow {
  const isTauri =
    typeof globalAny().__TAURI_INTERNALS__ !== 'undefined' ||
    typeof globalAny().__TAURI__ !== 'undefined';

  let win: TauriWindow | null = null;
  let started = false;
  let monitors: MonitorInfo[] = [];
  let scale = 1;
  let hitTargets: readonly HitTarget[] = [];

  let settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };
  let visibility: VisibilityState = initVisibility();
  let guard: TopmostGuardState = initTopmostGuard(settings.alwaysOnTop);
  let edge: EdgeHideState = initEdgeHide();
  let edgeLayout: EdgeLayout | null = null;
  let edgeMonitorScale = 1;

  let lastIgnore: boolean | null = null;
  let lastHitKind: HitKind | null = null;

  let pollTimer: any = null;
  let guardTimer: any = null;
  const unlisteners: Array<() => void> = [];
  let clickUnsubscribe: (() => void) | null = null;

  async function refreshMonitors(): Promise<void> {
    try {
      const list = await availableMonitors();
      monitors = (list ?? []).map(toMonitorInfo);
    } catch {
      /* 保留旧 monitors */
    }
  }

  async function refreshScale(): Promise<void> {
    if (!win) return;
    try {
      scale = safeScaleFactor(await win.scaleFactor());
    } catch {
      /* 保留旧 scale */
    }
  }

  async function getOuterPhysicalRect(): Promise<PhysicalRect | null> {
    if (!win) return null;
    try {
      const [p, s] = await Promise.all([win.outerPosition(), win.outerSize()]);
      return { x: p.x, y: p.y, width: s.width, height: s.height };
    } catch {
      return null;
    }
  }

  /** 把 CSS 全局矩形回写为物理位置（用目标显示器缩放，避免混 DPI 歧义）。 */
  async function applyCssRectPhysical(cssRect: { x: number; y: number }, monitorScale: number): Promise<void> {
    if (!win) return;
    const s = safeScaleFactor(monitorScale);
    try {
      await win.setPosition(new PhysicalPosition(Math.round(cssRect.x * s), Math.round(cssRect.y * s)));
    } catch {
      /* 滑动失败不致命，下一轮状态机会再尝试 */
    }
  }

  async function fitBottomStrip(): Promise<void> {
    if (!win) return;
    await refreshMonitors();
    const outer = await getOuterPhysicalRect();
    const primary = await primaryMonitor().catch(() => null);
    const mon: MonitorInfo | null = primary
      ? toMonitorInfo(primary)
      : outer
        ? pickMonitorForWindow(monitors, outer)
        : (monitors[0] ?? null);
    if (!mon) return;

    const stripH = Math.round((options.stripHeightCss ?? DEFAULT_STRIP_HEIGHT_CSS_PX) * mon.scaleFactor);
    const wa = mon.workArea;
    const x = wa.position.x;
    const y = wa.position.y + wa.size.height - stripH;
    const w = wa.size.width;

    try {
      await win.setPosition(new PhysicalPosition(x, y));
      await win.setSize(new PhysicalSize(w, stripH));
    } catch {
      /* 几何设置失败不致命 */
    }

    // 记录贴边布局（底部条天然贴下边缘），供自动隐藏使用。
    const areaCss: WorkArea = {
      x: wa.position.x / mon.scaleFactor,
      y: wa.position.y / mon.scaleFactor,
      width: wa.size.width / mon.scaleFactor,
      height: wa.size.height / mon.scaleFactor,
    };
    const rectCss = physicalRectToCss({ x, y, width: w, height: stripH }, mon.scaleFactor);
    edgeLayout = computeEdgeLayout(rectCss, areaCss, DEFAULT_SNAP_CONFIG, settings.edgeAutoHide);
    edgeMonitorScale = mon.scaleFactor;
    if (edgeLayout.edge !== 'none') {
      edge = reduceEdgeHide(edge, { type: 'drag-end', edge: edgeLayout.edge });
    }
  }

  async function snapToEdge(): Promise<void> {
    if (!win) return;
    await refreshMonitors();
    const outer = await getOuterPhysicalRect();
    if (!outer) return;
    const mon = pickMonitorForWindow(monitors, outer) ?? monitors[0];
    if (!mon) return;

    const areaCss: WorkArea = {
      x: mon.workArea.position.x / mon.scaleFactor,
      y: mon.workArea.position.y / mon.scaleFactor,
      width: mon.workArea.size.width / mon.scaleFactor,
      height: mon.workArea.size.height / mon.scaleFactor,
    };
    const rectCss = physicalRectToCss(outer, mon.scaleFactor);
    edgeLayout = computeEdgeLayout(rectCss, areaCss, DEFAULT_SNAP_CONFIG, settings.edgeAutoHide);
    edgeMonitorScale = mon.scaleFactor;
    if (edgeLayout.edge === 'none') return;

    edge = reduceEdgeHide(edge, { type: 'drag-end', edge: edgeLayout.edge });
    await applyCssRectPhysical(edgeLayout.visibleRect, mon.scaleFactor);
  }

  /** 贴边自动隐藏驱动：hidden 时光标进 peek/窗口则唤回；visible 时光标离开则滑出。 */
  async function driveEdgeHide(cursorPhys: { x: number; y: number }): Promise<void> {
    if (!settings.edgeAutoHide || edge.edge === 'none' || !edgeLayout || !win) return;
    const cursorMon = pickMonitorForPoint(monitors, cursorPhys) ?? monitors[0];
    if (!cursorMon) return;
    const cursorGlobalCss = physicalToCss(cursorPhys, cursorMon.scaleFactor);

    const outer = await getOuterPhysicalRect();
    if (!outer) return;
    const winMon = pickMonitorForWindow(monitors, outer) ?? cursorMon;
    const winGlobalCss = physicalRectToCss(outer, winMon.scaleFactor);

    if (edge.phase === 'hidden') {
      const onPeek = edgeLayout.peekRect ? pointInRect(cursorGlobalCss, edgeLayout.peekRect) : false;
      const inWindow = pointInRect(cursorGlobalCss, winGlobalCss);
      if (onPeek || inWindow) {
        edge = reduceEdgeHide(edge, { type: 'cursor-enter-peek' });
        if (shouldSlideVisible(edge)) {
          await applyCssRectPhysical(edgeLayout.visibleRect, winMon.scaleFactor);
        }
      }
    } else if (edge.phase === 'visible') {
      const inWindow = pointInRect(cursorGlobalCss, winGlobalCss);
      if (!inWindow) {
        edge = reduceEdgeHide(edge, { type: 'cursor-leave-window' });
        if (shouldSlideHidden(edge)) {
          await applyCssRectPhysical(edgeLayout.hiddenRect, winMon.scaleFactor);
        }
      }
    }
  }

  async function applyVisibility(): Promise<void> {
    dom.setStageOpacity(visibility.opacity);
    if (!win) return;
    const ignore = visibility.ignoreCursorEvents;
    if (ignore !== lastIgnore) {
      try {
        await win.setIgnoreCursorEvents(ignore);
        lastIgnore = ignore;
      } catch {
        /* 权限缺失/运行时异常时保持上次状态，不刷屏 */
      }
    }
  }

  async function pollOnce(): Promise<void> {
    if (!win) return;
    try {
      const [cursor, inner, sf] = await Promise.all([
        cursorPosition(),
        win.innerPosition(),
        win.scaleFactor(),
      ]);
      const s = safeScaleFactor(sf);
      const css = physicalToWindowCss(
        { x: cursor.x, y: cursor.y },
        { x: inner.x, y: inner.y },
        s,
      );

      const element = dom.elementFromPoint(css);
      const targets = options.getHitTargets?.() ?? hitTargets;
      const hit = resolveHit(css, element, targets);

      // 可见性状态机：active 时按是否命中交互元素放开/恢复穿透；empty 恒穿透。
      visibility = reduceVisibility(visibility, { type: 'hover', interactive: hit.hit });

      await driveEdgeHide({ x: cursor.x, y: cursor.y });

      // chrome 控件（热键降级清场按钮）即使在空态也必须可点：强制放开穿透。
      const ignore = hit.kind === 'chrome' ? false : visibility.ignoreCursorEvents;
      if (ignore !== lastIgnore) {
        try {
          await win.setIgnoreCursorEvents(ignore);
          lastIgnore = ignore;
        } catch {
          /* ignore */
        }
      }
      dom.setStageOpacity(visibility.opacity);

      if (hit.kind !== lastHitKind) {
        lastHitKind = hit.kind;
        try {
          options.onHitChange?.(hit);
        } catch {
          /* 回调异常不影响轮询 */
        }
      }
    } catch {
      /* 轮询永不抛出，避免定时器链中断 */
    }
  }

  async function guardTick(): Promise<void> {
    if (!win) return;
    try {
      const onTop = await win.isAlwaysOnTop();
      guard = reduceTopmostGuard(guard, { type: 'observed', isOnTop: onTop, now: Date.now() });
      if (shouldReassert(guard, Date.now())) {
        try {
          await win.setAlwaysOnTop(true);
          guard = reduceTopmostGuard(guard, { type: 'asserted', ok: true, now: Date.now() });
        } catch {
          guard = reduceTopmostGuard(guard, { type: 'asserted', ok: false, now: Date.now() });
        }
      }
    } catch {
      /* getter 失败不致命，下一轮再试 */
    }
  }

  async function start(): Promise<void> {
    if (started) return;
    started = true;
    if (!isTauri) {
      // 非 Tauri 环境（普通浏览器/测试导入）：只挂 DOM，不调 Tauri。
      dom.ensureStageDom();
      return;
    }

    try {
      win = getCurrentWindow();
      await refreshMonitors();
      await refreshScale();

      const onScale = await win.onScaleChanged(() => {
        void refreshScale();
        void refreshMonitors();
      });
      unlisteners.push(onScale);
      const onMoved = await win.onMoved(() => {
        // 仅刷新缓存；不自动 re-snap，避免与我们自己的 setPosition 形成反馈环。
        void refreshMonitors();
      });
      unlisteners.push(onMoved);
      const onResized = await win.onResized(() => {
        void refreshScale();
        void refreshMonitors();
      });
      unlisteners.push(onResized);

      if (options.fitBottomStrip !== false) {
        await fitBottomStrip();
      }

      clickUnsubscribe = dom.onStageClick((node, rawEvent) => {
        try {
          options.onStageClick?.(node, rawEvent);
        } catch {
          /* ignore */
        }
      });

      await applyVisibility();

      const interval = options.pollIntervalMs ?? HIT_POLL_INTERVAL_MS;
      pollTimer = globalAny().setInterval(() => void pollOnce(), interval);
      guardTimer = globalAny().setInterval(() => void guardTick(), GUARD_TICK_MS);
      await guardTick();
    } catch (err) {
      // 启动失败不抛出到 main 的自动启动链；记录到控制台，窗口层降级为仅 DOM。
      // eslint-disable-next-line no-console
      console.error('[stage-window] start failed:', err);
    }
  }

  function stop(): void {
    if (pollTimer !== null) {
      globalAny().clearInterval(pollTimer);
      pollTimer = null;
    }
    if (guardTimer !== null) {
      globalAny().clearInterval(guardTimer);
      guardTimer = null;
    }
    for (const unlisten of unlisteners) {
      try {
        unlisten();
      } catch {
        /* ignore */
      }
    }
    unlisteners.length = 0;
    clickUnsubscribe?.();
    clickUnsubscribe = null;
    started = false;
  }

  async function setSettings(next: StageSettings): Promise<void> {
    settings = { ...next };
    guard = reduceTopmostGuard(guard, {
      type: 'settings',
      alwaysOnTop: next.alwaysOnTop,
      now: Date.now(),
    });
    if (win) {
      try {
        await win.setAlwaysOnTop(next.alwaysOnTop);
      } catch {
        /* 权限缺失时由守卫继续尝试/降级 */
      }
    }
    if (!next.edgeAutoHide) {
      edge = reduceEdgeHide(edge, { type: 'disable' });
      if (edgeLayout) await applyCssRectPhysical(edgeLayout.visibleRect, edgeMonitorScale);
    } else {
      edge = reduceEdgeHide(edge, { type: 'enable' });
    }
  }

  async function setStageVisible(active: boolean): Promise<void> {
    visibility = reduceVisibility(visibility, active ? { type: 'script-presented' } : { type: 'panic-clear' });
    if (!active) edge = reduceEdgeHide(edge, { type: 'disable' });
    await applyVisibility();
  }

  async function triggerPanicClearLocal(): Promise<void> {
    visibility = reduceVisibility(visibility, { type: 'panic-clear' });
    edge = reduceEdgeHide(edge, { type: 'disable' });
    await applyVisibility();
    dom.setStageOpacity(0);
  }

  async function close(): Promise<void> {
    if (!win) return;
    try {
      await win.close();
    } catch {
      /* 关闭失败不抛 */
    }
  }

  function setHitTargets(targets: readonly HitTarget[]): void {
    hitTargets = targets;
  }

  function getHitTargets(): readonly HitTarget[] {
    return hitTargets;
  }

  return {
    isTauri,
    start,
    stop,
    setSettings,
    setStageVisible,
    triggerPanicClearLocal,
    setHitTargets,
    getHitTargets,
    fitBottomStrip,
    snapToEdge,
    close,
  };
}
