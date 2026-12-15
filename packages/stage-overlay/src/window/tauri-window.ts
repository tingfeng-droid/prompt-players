/**
 * tauri-window.ts — 窗口层唯一的 Tauri Window glue（允许 import `@tauri-apps/api`）。
 *
 * 这一版把窗口从"铺满屏宽的底部舞台条"改成**贴合内容的小窗**。原因很直接：
 * 全屏条模型下，拖拽等于拖整条（无意义）、贴边自动隐藏也没有边界可用，
 * 一个单人常驻的角色还会因为套用 6 等分槽位飘到屏幕中间。
 *
 * 现在的模型：
 * 1. **窗口跟着内容缩放**：solo 280×340，多人按人数放宽（最大约 900），
 *    缩放时**右边缘保持不动**，常驻角色视觉上不会跳；
 * 2. **拖拽**：按住角色移动超过 5px 就调 `startDragging()` 交给系统拖窗口，
 *    松手后吸附最近的边并触发贴边隐藏；
 * 3. **位置记忆**：拖完写 localStorage，下次启动恢复；恢复时会夹回当前显示器可见区
 *    （显示器拔掉/分辨率变了也不会跑到屏幕外）；
 * 4. **点击穿透**：轮询降到 50ms，且**光标不在窗口内时完全跳过 DOM 命中**，
 *    只做一次坐标比较；光标压到角色上时再用 alpha 采样判断是不是实心像素；
 * 5. 置顶守卫、清场、透明度可见性沿用原有纯逻辑模块，未改语义。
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
import {
  ACTOR_SIZE_PX,
  BUBBLE_MAX_WIDTH_CSS_PX,
  BUBBLE_SIDE_PAD_PX,
  GROUP_SIDE_MARGIN_PX,
  requiredStageWidth,
} from '../player/layout';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** 命中轮询间隔。上一版 30ms 且每轮都做 elementFromPoint，空闲时纯烧 CPU。 */
export const HIT_POLL_INTERVAL_MS = 50;
/**
 * 光标位置事件（调研项 1 · 头部跟随光标）。
 *
 * 载荷：`{ x, y }`，**光标在窗口内的 CSS 坐标**（不是归一化方向）。
 *
 * 为什么传坐标不传方向：归一化需要知道"相对谁"，而角色站在窗口哪一侧
 * 是播放器的事（窗口层不知道角色位置）。按窗口中心归一化会让
 * "光标正好落在角色身上"也算成偏离 ⇒ 角色反而歪头看自己。
 * 播放器那边知道每个角色的中心，自己换算。
 *
 * 窗口层每 50ms 轮询一次，只在**量化后的坐标真的变了**时才派发。
 */
export const STAGE_CURSOR_EVENT = 'dsh-stage:cursor';
/** 舞台窗高度（CSS px）。角色 110 + 气泡最多 6 行，340 够用。 */
export const STAGE_HEIGHT_CSS_PX = 400;

/** 按角色尺寸算窗口高度：角色 + 气泡最多 6 行 + 上下留白。 */
export function stageHeightForSize(actorSize: number): number {
  const size = Number.isFinite(actorSize) ? actorSize : 140;
  return Math.round(Math.min(560, Math.max(300, size + 260)));
}
/** solo 常驻窗宽。要留出气泡展开的空间，不能只等于立绘宽。 */
export const SOLO_WIDTH_CSS_PX = 460;
/**
 * 气泡最大宽度与呼吸边距——**唯一真源在 `player/layout.ts`**，本文件已 import。
 * 这里再转出口一次，保持旧名字不破坏既有引用（测试与文档里还在用这两个名字）。
 *
 * ⚠️ 不要在这里重新定义数值：2026-12-12 出过真实的不一致
 * （气泡按 240 排版、窗口按 300 留宽 ⇒ 窗口白多 60px）。
 *
 * 📌 统一到 240 之后**窗口宽度并没有变**（实测 n=1..6 仍是 460/460/528/668/808/948）：
 * 因为 `stageWidthForCount` 取 `max(SOLO_WIDTH_CSS_PX, bubbleFloor)`，
 * bubbleFloor = 240 + 70 + 32 = 342 < 460，被 SOLO 常量兜住了。
 * 要真的收窄窗口得改 `SOLO_WIDTH_CSS_PX`，那是历史约定值，没你拍板我不动。
 */
export { BUBBLE_MAX_WIDTH_CSS_PX, BUBBLE_SIDE_PAD_PX };
/** 多人时窗口最大宽度。 */
export const MAX_STAGE_WIDTH_CSS_PX = 960;
/** 窗口离工作区边缘的默认留白。 */
export const STAGE_MARGIN_PX = 24;
/** 拖拽判定阈值（CSS px）。 */
export const DRAG_THRESHOLD_PX = 5;
/** 位置持久化的 localStorage key。 */
export const POSITION_STORAGE_KEY = 'dsh-stage:window-position';
/** 保留旧名字，避免外部引用断掉。 */
export const DEFAULT_STRIP_HEIGHT_CSS_PX = STAGE_HEIGHT_CSS_PX;

export interface TauriStageWindowOptions {
  getHitTargets?: () => readonly HitTarget[];
  onHitChange?: (hit: HitResult) => void;
  onStageClick?: (node: HitNodeLike, rawEvent: unknown) => void;
  /** alpha 采样：这个 CSS 视口点是否压在角色实心像素上。缺省认为都算命中。 */
  isPointOpaque?: (x: number, y: number) => boolean;
  pollIntervalMs?: number;
  /** 启动时是否自动摆放窗口，默认 true。 */
  autoPlace?: boolean;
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
  /** 按需要显示的角色数量调整窗口宽度（右边缘固定）。 */
  prepareLayout(count: number, actorSize?: number): Promise<void>;
  /** 兼容旧名：重新摆放窗口到默认位置。 */
  fitBottomStrip(): Promise<void>;
  snapToEdge(): Promise<void>;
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

/**
 * 按人数算出窗口应有的 CSS 宽度。
 *
 * ⚠️ 两条硬约束，缺一条就会出显示缺陷：
 *
 * 1. **必须容得下气泡**。早期这个函数只按角色数算宽度，
 *    气泡上限 300px，而 solo 窗口 460 − 角色 140 − 边距 26×2 = 只剩 268，
 *    长句气泡右边被窗口裁掉（截图实测：460 宽窗口里 20 个汉字被切成三行、右缘缺字）。
 *
 * 2. **人数增加不能让窗口变窄**。只按角色数算的话，n=1 是 460、n=2 是 402——
 *    人多了窗口反而缩了，气泡更挤。这条是单测抓出来的（`window-width-bubble.test.ts`
 *    「人数越多窗口越宽」），不是想出来的。
 *
 * ⇒ 两条一起取 max：既 ≥ 气泡所需，又 ≥ SOLO 宽，再随人数单调增长。
 */
export function stageWidthForCount(count: number, actorSize: number = ACTOR_SIZE_PX): number {
  const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
  const size = Number.isFinite(actorSize) && actorSize > 0 ? actorSize : ACTOR_SIZE_PX;
  // 气泡要完整显示的最小窗口宽：气泡占满一侧 + 角色本身 + 两侧留白。
  const bubbleFloor = BUBBLE_MAX_WIDTH_CSS_PX + Math.round(size / 2) + BUBBLE_SIDE_PAD_PX * 2;
  // 无论几人，窗口都不该比 solo 约定值更窄（否则单人时反而更挤）。
  const floor = Math.max(SOLO_WIDTH_CSS_PX, bubbleFloor);
  if (n <= 1) return floor;
  const needed = requiredStageWidth(n, { actorSize: size, groupMargin: GROUP_SIDE_MARGIN_PX });
  return Math.min(MAX_STAGE_WIDTH_CSS_PX, Math.max(floor, needed + 56));
}

interface Geometry {
  /** 窗口左上角，物理像素。 */
  x: number;
  y: number;
  /** 窗口尺寸，物理像素。 */
  width: number;
  height: number;
  scale: number;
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
  let geo: Geometry = { x: 0, y: 0, width: 0, height: 0, scale: 1 };

  let settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };
  let visibility: VisibilityState = initVisibility();
  let guard: TopmostGuardState = initTopmostGuard(settings.alwaysOnTop);
  let edge: EdgeHideState = initEdgeHide();
  let edgeLayout: EdgeLayout | null = null;
  let edgeMonitorScale = 1;

  let lastIgnore: boolean | null = null;
  let lastHitKind: HitKind | null = null;
  /** 上一次上报的光标位置（窗口内 CSS px，量化到 1px），用于"变了才派发"。 */
  let lastCursorX = Number.NaN;
  let lastCursorY = Number.NaN;
  let hitTargets: readonly HitTarget[] = [];

  let pollTimer: any = null;
  let guardTimer: any = null;
  let moveTimer: any = null;
  let peekTimer: any = null;
  let peekBusy = false;
  let roamTimer: any = null;
  let roamBusy = false;
  let dragHold = false;
  let draggingNow = false;
  let lastLayoutCount = 1;
  /** 右键菜单开着：这时窗口必须整块可点，否则点空白区域关不掉菜单。 */
  let menuOpen = false;
  /** 显示后的一段保护期：这期间不自动隐藏，避免"刚出来就又被收回去"。 */
  let showGraceUntil = 0;
  /** 光标连续在窗口外多久了；超过 HIDE_DELAY 才真的藏。 */
  let outsideSince = 0;
  let lastGeoRefresh = 0;
  let suppressMovedUntil = 0;
  let pendingSnap = false;
  const unlisteners: Array<() => void> = [];
  let clickUnsubscribe: (() => void) | null = null;
  let dragUnsubscribe: (() => void) | null = null;

  async function refreshMonitors(): Promise<void> {
    try {
      const list = await availableMonitors();
      monitors = (list ?? []).map(toMonitorInfo);
    } catch {
      /* 保留旧 monitors */
    }
  }

  /** 刷新几何缓存（物理像素），命中轮询直接用它算，不再每轮问 Tauri。 */
  async function refreshGeometry(): Promise<void> {
    if (!win) return;
    try {
      const [p, s, sf] = await Promise.all([win.innerPosition(), win.innerSize(), win.scaleFactor()]);
      geo = {
        x: p.x,
        y: p.y,
        width: s.width,
        height: s.height,
        scale: safeScaleFactor(sf),
      };
    } catch {
      /* 保留旧值 */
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

  function monitorForWindowSync(): MonitorInfo | null {
    const rect: PhysicalRect = { x: geo.x, y: geo.y, width: geo.width, height: geo.height };
    return pickMonitorForWindow(monitors, rect) ?? monitors[0] ?? null;
  }

  /** 把物理矩形夹进指定显示器的可见工作区。 */
  function clampRectToMonitor(
    rect: PhysicalRect,
    mon: MonitorInfo,
  ): PhysicalRect {
    const wa = mon.workArea;
    const minW = Math.min(rect.width, wa.size.width);
    const minH = Math.min(rect.height, wa.size.height);
    const maxX = wa.position.x + wa.size.width - minW;
    const maxY = wa.position.y + wa.size.height - minH;
    return {
      x: Math.min(Math.max(rect.x, wa.position.x), Math.max(wa.position.x, maxX)),
      y: Math.min(Math.max(rect.y, wa.position.y), Math.max(wa.position.y, maxY)),
      width: rect.width,
      height: rect.height,
    };
  }

  /**
   * 只保证"还有一小条留在屏内"，不把整窗拉回来。
   *
   * 为什么需要它：开 `edgeAutoHide` 时窗口必须被完整夹回工作区才能算贴边距离；
   * 但贴边自动隐藏**关掉**时，用户把角色拖到屏幕边上、留一半在屏外是很正常的摆法，
   * 这时如果照旧 `clampRectToMonitor`，鼠标一松窗口就**整体跳到屏幕最外侧**
   * ——用户实测反馈"拖动靠近侧边老是平移/突然瞬移到最侧边"，就是这一下。
   *
   * 所以：隐藏关闭时只保留 `keepVisiblePx` 宽窄的一条在屏内（拖丢了还能抓回来），
   * 其余位置尊重用户拖到哪儿就是哪儿。
   */
  function clampRectKeepVisible(
    rect: PhysicalRect,
    mon: MonitorInfo,
    keepVisiblePx: number,
  ): PhysicalRect {
    const wa = mon.workArea;
    const keep = Math.max(8, Math.min(keepVisiblePx, rect.width));
    const minX = wa.position.x - rect.width + keep;
    const maxX = wa.position.x + wa.size.width - keep;
    const minY = wa.position.y;
    const maxY = wa.position.y + wa.size.height - Math.max(8, Math.min(keepVisiblePx, rect.height));
    return {
      x: Math.min(Math.max(rect.x, minX), maxX),
      y: Math.min(Math.max(rect.y, minY), Math.max(minY, maxY)),
      width: rect.width,
      height: rect.height,
    };
  }

  async function applyPhysicalRect(rect: PhysicalRect): Promise<void> {
    if (!win) return;
    suppressMovedUntil = Date.now() + 700;
    try {
      await win.setSize(new PhysicalSize(rect.width, rect.height));
      await win.setPosition(new PhysicalPosition(rect.x, rect.y));
    } catch {
      /* 几何设置失败不致命 */
    }
    await refreshGeometry();
  }

  async function applyCssXY(cssX: number, cssY: number, monitorScale: number): Promise<void> {
    if (!win) return;
    const s = safeScaleFactor(monitorScale);
    suppressMovedUntil = Date.now() + 700;
    try {
      await win.setPosition(
        new PhysicalPosition(Math.round(cssX * s), Math.round(cssY * s)),
      );
    } catch {
      /* 滑动失败不致命，下一轮状态机会再尝试 */
    }
    await refreshGeometry();
  }

  /* ───────────────────────── 摆放 / 尺寸 ───────────────────────── */

  function readSavedPosition(): { x: number; y: number } | null {
    try {
      const raw = globalAny().localStorage?.getItem(POSITION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const x = Number(parsed?.x);
      const y = Number(parsed?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return { x, y };
    } catch {
      return null;
    }
  }

  function savePosition(): void {
    try {
      const s = safeScaleFactor(geo.scale);
      const x = geo.x / s;
      const y = geo.y / s;
      globalAny().localStorage?.setItem(POSITION_STORAGE_KEY, JSON.stringify({ x, y }));
    } catch {
      /* 存不了就下次回默认位置 */
    }
  }

  /** 首次摆放：优先恢复上次位置，否则贴主屏右下角。 */
  async function placeInitial(): Promise<void> {
    if (!win) return;
    await refreshMonitors();
    const primary = await primaryMonitor().catch(() => null);
    const mon: MonitorInfo | null = primary
      ? toMonitorInfo(primary)
      : (monitors[0] ?? null);
    if (!mon) return;

    const s = mon.scaleFactor;
    const wCss = stageWidthForCount(1);
    const hCss = STAGE_HEIGHT_CSS_PX;
    const saved = readSavedPosition();
    const wa = mon.workArea;

    let xCss: number;
    let yCss: number;
    if (saved) {
      xCss = saved.x;
      yCss = saved.y;
    } else {
      xCss = (wa.position.x + wa.size.width) / s - wCss - STAGE_MARGIN_PX;
      yCss = (wa.position.y + wa.size.height) / s - hCss - STAGE_MARGIN_PX;
    }

    let rect: PhysicalRect = {
      x: Math.round(xCss * s),
      y: Math.round(yCss * s),
      width: Math.round(wCss * s),
      height: Math.round(hCss * s),
    };
    rect = clampRectToMonitor(rect, mon);
    await applyPhysicalRect(rect);
  }

  /**
   * 按角色数量调整窗口宽度，**右边缘与底边保持不动**。
   * 常驻角色贴在窗口右侧，所以视觉上它不会因为上台人数变化而跳动。
   */
  async function prepareLayout(count: number, actorSize: number = ACTOR_SIZE_PX): Promise<void> {
    if (!win) return;
    lastLayoutCount = Math.max(1, Math.floor(Number.isFinite(count) ? count : 1));
    await refreshMonitors();
    const mon = monitorForWindowSync();
    if (!mon) return;

    const targetCss = stageWidthForCount(count, actorSize);
    const safeActor = Number.isFinite(actorSize) ? actorSize : ACTOR_SIZE_PX;
    const targetCssHeight = stageHeightForSize(safeActor);
    const s = mon.scaleFactor;
    const outer = await getOuterPhysicalRect();
    const current = outer ?? {
      x: geo.x,
      y: geo.y,
      width: geo.width,
      height: geo.height,
    };

    const newW = Math.round(targetCss * s);
    const newH = Math.round(targetCssHeight * s);
    if (current.width === newW && current.height === newH) {
      await refreshGeometry();
      return;
    }

    const right = current.x + current.width;
    const bottom = current.y + current.height;
    let rect: PhysicalRect = {
      x: right - newW,
      y: bottom - newH,
      width: newW,
      height: newH,
    };
    rect = clampRectToMonitor(rect, mon);
    await applyPhysicalRect(rect);

    // ⚠️ **改完尺寸必须重算 edgeLayout**。审查发现（2026-12-13）：
    // `edgeLayout` 只在拖拽结束（snapToEdge）时算一次，而 `hiddenRect` 是按
    // **当时的窗口宽**算出来的（贴左边时 `x = area.x - width + peek`）。
    // 于是：≥3 人同台（窗宽 528/948）拖到左边缘吸附 → 剧本结束窗宽缩回 460
    // → 光标离开 450ms 触发 slideHidden，用的还是**旧宽度**算的 hiddenRect
    // ⇒ 460 宽的窗口被挪到 [-500,-40]，**整体在屏外、28px peek 条也没了**，
    // 角色"凭空消失"，只能盲蹭屏幕最左 28px 才唤得回来（贴右边没这问题，
    // 因为右侧 hidden 位锚的是右边缘，与宽度无关）。
    if (edgeLayout && edgeLayout.edge !== 'none') {
      const areaCss: WorkArea = {
        x: mon.workArea.position.x / mon.scaleFactor,
        y: mon.workArea.position.y / mon.scaleFactor,
        width: mon.workArea.size.width / mon.scaleFactor,
        height: mon.workArea.size.height / mon.scaleFactor,
      };
      const rectCss = physicalRectToCss(rect, mon.scaleFactor);
      edgeLayout = computeEdgeLayout(
        rectCss,
        areaCss,
        DEFAULT_SNAP_CONFIG,
        settings.edgeAutoHide,
        currentStageSide,
      );
      edgeMonitorScale = mon.scaleFactor;
      // 已经藏起来了就换到新的隐藏位（否则它会卡在旧坐标上）
      if (edge.phase === 'hidden') {
        await animateWindowTo(edgeLayout.hiddenRect.x, edgeLayout.hiddenRect.y, edgeMonitorScale, 120);
      }
    }
  }

  async function snapToEdge(): Promise<void> {
    if (!win) return;
    await refreshMonitors();
    let outer = await getOuterPhysicalRect();
    if (!outer) return;
    const mon = pickMonitorForWindow(monitors, outer) ?? monitors[0];
    if (!mon) return;

    // 拖到屏幕外一点很常见（右边缘出去几十像素），先夹回工作区再判断贴边，
    // 否则"离边距离"是负数，边缘判定会直接失效——上一版拖到边上不隐藏就是这个原因。
    //
    // ⚠️ 只在"贴边自动隐藏"开启时才这么夹。关闭时如果照旧整窗夹回工作区，
    // 用户把角色半拖到屏幕外、一松手窗口就整体跳到屏幕最外侧（实测反馈：
    // "拖动靠近侧边老是平移 / 突然瞬移到最侧边"）。关闭隐藏时只保证留一条在屏内。
    const clamped = settings.edgeAutoHide
      ? clampRectToMonitor(outer, mon)
      : clampRectKeepVisible(outer, mon, Math.round(40 * mon.scaleFactor));
    if (clamped.x !== outer.x || clamped.y !== outer.y) {
      await applyPhysicalRect(clamped);
      outer = clamped;
    }

    const areaCss: WorkArea = {
      x: mon.workArea.position.x / mon.scaleFactor,
      y: mon.workArea.position.y / mon.scaleFactor,
      width: mon.workArea.size.width / mon.scaleFactor,
      height: mon.workArea.size.height / mon.scaleFactor,
    };
    const rectCss = physicalRectToCss(outer, mon.scaleFactor);
    // 滞回：只有"上一轮吸附的那条边"用 unsnapThreshold 判（见 snap.ts detectEdge）。
    edgeLayout = computeEdgeLayout(
      rectCss,
      areaCss,
      DEFAULT_SNAP_CONFIG,
      settings.edgeAutoHide,
      currentStageSide,
    );
    edgeMonitorScale = mon.scaleFactor;

    // 角色永远站在窗口底边，往上/下贴边藏起来只会剩一块空白，
    // 所以只对左/右生效；其它方向按"不隐藏"处理。
    //
    // ⚠️ 这里**不能**把 stageSide 清掉（原来写 applyStageSide(null)）。
    //
    // `onMoved` 在拖动、贴边对齐、滑出、弹回时**每一段移动都会跑一次**，
    // 而"贴左边 → 对齐"这一串事件里，edge 会在 'left' 与 null 之间来回跳。
    // 角色站位是照着 stageSide 算的（贴左就站窗口左侧、否则站右侧），
    // 于是每一帧都在左/右两个位置之间**大幅切换**——用户实测描述为
    // "角色会左右大幅度地闪，闪到左边时气泡是好的、闪到右边时气泡是坏的"。
    //
    // 正确口径：stageSide 表示"窗口吸附在哪一侧"，只在**吸附状态确认时**改；
    // 不贴边（中间悬浮）时**保留上一次的值**，不要清空。
    // 这样站位是稳定的，只有真正换了吸附侧才变。
    if (edgeLayout.edge !== 'left' && edgeLayout.edge !== 'right') {
      edge = reduceEdgeHide(edge, { type: 'enable' });
      // 故意不调 applyStageSide(null)：保留上一次吸附侧。
      return;
    }

    // 只在吸附侧**确实变化**时才写，避免同侧反复触发 DOM 写入引起重排。
    if (currentStageSide !== edgeLayout.edge) {
      applyStageSide(edgeLayout.edge);
    }
    edge = reduceEdgeHide(edge, { type: 'drag-end', edge: edgeLayout.edge });
    // 贴边先对齐到可见位，别一拖完就自己藏起来。
    if (edgeLayout.visibleRect) {
      await applyCssXY(edgeLayout.visibleRect.x, edgeLayout.visibleRect.y, mon.scaleFactor);
    }
  }

  /* ───────────────────────── 贴边隐藏 ───────────────────────── */

  /** 当前窗口矩形（物理），用缓存算，避免每轮 50ms 都去 IPC 问一次。 */
  function currentRect(): PhysicalRect {
    return { x: geo.x, y: geo.y, width: geo.width, height: geo.height };
  }

  /** 分段把窗口挪到目标 CSS 位置，做出"滑出去/滑回来"的动作而不是瞬移。 */
  async function animateWindowTo(
    cssX: number,
    cssY: number,
    monitorScale: number,
    durationMs = 200,
  ): Promise<void> {
    if (!win) return;
    const s = safeScaleFactor(monitorScale);
    const startX = geo.x;
    const startY = geo.y;
    const targetX = Math.round(cssX * s);
    const targetY = Math.round(cssY * s);
    const steps = Math.max(1, Math.round(durationMs / 16));
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const x = Math.round(startX + (targetX - startX) * t);
      const y = Math.round(startY + (targetY - startY) * t);
      suppressMovedUntil = Date.now() + 260;
      try {
        await win.setPosition(new PhysicalPosition(x, y));
      } catch {
        /* 单步失败就继续下一步 */
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 16));
    }
    await refreshGeometry();
  }

  /**
   * 当前吸附侧（'left' / 'right' / null=还没吸附过）。
   *
   * 存在的理由：`onMoved` 每段移动都会跑，若每次都无条件写 `dataset.stageSide`
   * 并 dispatch resize，播放器就会每次都重新算站位 —— 角色在左/右之间闪。
   * 有了这个状态，只有**吸附侧真的变了**才通知。
   */
  let currentStageSide: 'left' | 'right' | null = null;

  /**
   * 告诉播放器角色该贴哪一边（贴左屏边时角色贴左，气泡才有地方展开）。
   *
   * ⚠️ 用**专用事件** `dsh-stage:side`，不要 dispatch 通用的 `resize`。
   * 通用 resize 会被播放器当成"窗口尺寸变了"处理 → 重新 relayout +
   * 给所有气泡重算位置，而实际窗口尺寸根本没变。贴边对齐、滑出、弹回
   * 每段都会走这里，于是就成了"角色左右闪 + 气泡时好时坏"。
   */
  function applyStageSide(side: 'left' | 'right' | null): void {
    try {
      const d = dom.getDocument();
      const root = d?.documentElement;
      if (!root?.dataset) return;
      // 同值不重复写，也不重复通知。
      if (side === currentStageSide) return;
      currentStageSide = side;
      if (side) root.dataset.stageSide = side;
      else delete root.dataset.stageSide;
      globalAny().dispatchEvent?.(
        new (globalAny().CustomEvent)('dsh-stage:side', { detail: { side } }),
      );
    } catch {
      /* ignore */
    }
  }

  async function slideHidden(): Promise<void> {
    if (!edgeLayout) return;
    await animateWindowTo(edgeLayout.hiddenRect.x, edgeLayout.hiddenRect.y, edgeMonitorScale, 180);
  }

  async function slideVisible(): Promise<void> {
    if (!edgeLayout) return;
    await animateWindowTo(edgeLayout.visibleRect.x, edgeLayout.visibleRect.y, edgeMonitorScale, 180);
  }

  /** 藏起来之后，隔一段时间自己探个头说句话，再缩回去。 */
  function schedulePeek(): void {
    if (peekTimer) globalThis.clearTimeout(peekTimer);
    const wait = 45000 + Math.random() * 65000;
    peekTimer = globalThis.setTimeout(() => {
      peekTimer = null;
      void runPeek();
    }, wait);
  }

  async function runPeek(): Promise<void> {
    if (!settings.edgeAutoHide || edge.phase !== 'hidden' || !edgeLayout || peekBusy) return;
    peekBusy = true;
    try {
      const vis = edgeLayout.visibleRect;
      const hid = edgeLayout.hiddenRect;
      // 只探出 55%，看起来像"从边上冒出半个身子"。
      const outX = vis.x + (hid.x - vis.x) * 0.55;
      const outY = vis.y + (hid.y - vis.y) * 0.55;
      await animateWindowTo(outX, outY, edgeMonitorScale, 240);
      try {
        globalAny().dispatchEvent?.(new (globalAny().CustomEvent)('dsh-stage:peek-speak'));
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 4600));
      await animateWindowTo(hid.x, hid.y, edgeMonitorScale, 240);
    } finally {
      peekBusy = false;
      schedulePeek();
    }
  }

  function dispatchStage(name: string, detail?: unknown): void {
    try {
      globalAny().dispatchEvent?.(new (globalAny().CustomEvent)(name, { detail }));
    } catch {
      /* ignore */
    }
  }

  /**
 * 空闲自主走动总开关（默认 **关**）。
 *
 * 关闭原因（2026-12-14 实测）：舞台是"整窗平移"来假装走路，用户看到的不是角色在走，
 * 而是**整块舞台突然挪了一段**；贴边时 targetX 被夹到工作区边界，
 * 表现就是"移动后突然瞬移到最侧边/老是平移"。3D 资产线冻结后，角色原地待机观感更好。
 * 逻辑留着：以后有了走路动画、或只想让它在窗口内小幅挪动时，把这里改 true 即可。
 */
  const AUTO_ROAM_ENABLED = false;

/**
 * 空闲时让它自己在桌面上走一小段。
   * 现在没有走路帧素材，用"窗口平移 + 合成上下 bob"顶上（参考 clawd-on-desk 在缺 walk 素材时的兜底做法）。
   */
  function scheduleRoam(): void {
    if (!AUTO_ROAM_ENABLED) return;
    if (roamTimer) globalThis.clearTimeout(roamTimer);
    const wait = 26000 + Math.random() * 34000;
    roamTimer = globalThis.setTimeout(() => {
      roamTimer = null;
      void runRoam();
    }, wait);
  }

  async function runRoam(): Promise<void> {
    let walked = false;
    try {
      if (!win || roamBusy || peekBusy || dragHold || draggingNow) return;
      if (edge.phase !== 'visible') return;
      // 多角色同台时整窗平移会像"整个舞台在漂"，只在 solo 常驻时走。
      if (lastLayoutCount > 1) return;

      const cur = currentRect();
      const s = safeScaleFactor(geo.scale);
      const cursor = await cursorPosition();
      const cx = (cursor.x - cur.x) / s;
      const cy = (cursor.y - cur.y) / s;
      // 鼠标压在身上时不动，否则等于躲着鼠标跑。
      if (cx >= -8 && cy >= -8 && cx <= cur.width / s + 8 && cy <= cur.height / s + 8) return;

      const mon = pickMonitorForWindow(monitors, cur) ?? monitors[0];
      if (!mon) return;
      const wa = mon.workArea;
      const monScale = safeScaleFactor(mon.scaleFactor);
      const cssX = cur.x / monScale;
      const cssW = cur.width / monScale;
      const areaX = wa.position.x / monScale;
      const areaW = wa.size.width / monScale;
      const maxX = Math.max(areaX, areaX + areaW - cssW);

      const delta = (Math.random() < 0.5 ? -1 : 1) * (70 + Math.random() * 130);
      let targetX = Math.min(Math.max(cssX + delta, areaX), maxX);
      if (Math.abs(targetX - cssX) < 14) {
        targetX = Math.min(Math.max(cssX - delta, areaX), maxX);
      }
      if (Math.abs(targetX - cssX) < 14) return;

      roamBusy = true;
      walked = true;
      dispatchStage('dsh-stage:walk', { walking: true });
      const ms = Math.min(1800, 600 + Math.abs(targetX - cssX) * 4);
      await animateWindowTo(targetX, cur.y / monScale, monScale, ms);
      // 走完有一半概率自言自语一句
      if (Math.random() < 0.5) {
        await new Promise((resolve) => globalThis.setTimeout(resolve, 240));
        dispatchStage('dsh-stage:idle-speak');
      }
    } finally {
      if (walked) dispatchStage('dsh-stage:walk', { walking: false });
      roamBusy = false;
      scheduleRoam();
    }
  }

  async function driveEdgeHide(cursorPhys: { x: number; y: number }): Promise<void> {
    if (!settings.edgeAutoHide || edge.edge === 'none' || !edgeLayout || !win) return;
    if (peekBusy) return;

    const cursorMon = pickMonitorForPoint(monitors, cursorPhys) ?? monitors[0];
    if (!cursorMon) return;
    const cursorGlobalCss = physicalToCss(cursorPhys, cursorMon.scaleFactor);
    const winGlobalCss = physicalRectToCss(currentRect(), safeScaleFactor(geo.scale));

    if (edge.phase === 'hidden') {
      const onPeek = edgeLayout.peekRect ? pointInRect(cursorGlobalCss, edgeLayout.peekRect) : false;
      const inWindow = pointInRect(cursorGlobalCss, winGlobalCss);
      if (onPeek || inWindow) {
        edge = reduceEdgeHide(edge, { type: 'cursor-enter-peek' });
        if (shouldSlideVisible(edge)) {
          // 叫出来之后给 1.2 秒保护期：窗口是滑过去的，光标常常"擦边"落在框外，
          // 没有保护期就会刚露头又被收回去，手感就是"拖好几次都拖不出来"。
          showGraceUntil = Date.now() + 1200;
          outsideSince = 0;
          await slideVisible();
        }
      }
    } else if (edge.phase === 'visible') {
      const inWindow = pointInRect(cursorGlobalCss, winGlobalCss);
      if (inWindow) {
        outsideSince = 0;
      } else if (Date.now() > showGraceUntil) {
        if (outsideSince === 0) outsideSince = Date.now();
        // 光标要连续离开 450ms 才收，防止手抖一下就被藏。
        if (Date.now() - outsideSince > 450) {
          edge = reduceEdgeHide(edge, { type: 'cursor-leave-window' });
          if (shouldSlideHidden(edge)) {
            outsideSince = 0;
            await slideHidden();
            schedulePeek();
          }
        }
      }
    }
  }

  /* ───────────────────────── 穿透 / 轮询 ───────────────────────── */

  async function setIgnore(next: boolean): Promise<void> {
    if (!win || next === lastIgnore) return;
    try {
      await win.setIgnoreCursorEvents(next);
      lastIgnore = next;
    } catch {
      /* 运行时异常保持上次状态，不刷屏 */
    }
  }

  async function applyVisibility(): Promise<void> {
    dom.setStageOpacity(visibility.opacity);
    await setIgnore(visibility.ignoreCursorEvents);
  }

  async function pollOnce(): Promise<void> {
    if (!win) return;
    try {
      const cursor = await cursorPosition();
      const s = safeScaleFactor(geo.scale);
      const css = { x: (cursor.x - geo.x) / s, y: (cursor.y - geo.y) / s };
      const wCss = geo.width / s;
      const hCss = geo.height / s;

      let hit: HitResult;
      if (css.x < -2 || css.y < -2 || css.x > wCss + 2 || css.y > hCss + 2) {
        // 光标根本不在窗口上：完全不碰 DOM，也不问播放器要命中列表。
        hit = { point: css, hit: false, kind: 'empty', target: null, element: null };
      } else {
        const element = dom.elementFromPoint(css);
        const targets = options.getHitTargets?.() ?? hitTargets;
        hit = resolveHit(css, element, targets);
        // 命中角色后再做 alpha 采样：透明像素（立绘四周空白）算没压到，让点击穿过去。
        if (hit.kind === 'actor' && options.isPointOpaque) {
          let opaque = true;
          try {
            opaque = options.isPointOpaque(css.x, css.y);
          } catch {
            opaque = true; // fail-open：宁可多算一次命中，也别让角色抓不住
          }
          if (!opaque) {
            hit = { point: css, hit: false, kind: 'empty', target: null, element };
          }
        }
      }

      visibility = reduceVisibility(visibility, { type: 'hover', interactive: hit.hit });

      // chrome 控件（热键降级清场按钮）即使空态也必须可点：强制放开穿透。
      let ignore = hit.kind === 'chrome' ? false : visibility.ignoreCursorEvents;
      // 藏起来时窗口只剩屏幕边缘一条，这条必须能接住鼠标（点一下就能叫出来）。
      // 否则它是一块"看不见也点不到"的死区，只能靠碰运气拖，手感就是拖不出来。
      if (edge.phase === 'hidden') ignore = false;
      if (menuOpen) ignore = false;
      await setIgnore(ignore);
      dom.setStageOpacity(visibility.opacity);

      // 贴边隐藏必须每轮都驱动：藏起来之后窗口大部分在屏幕外，
      // 光标通常不会"命中"任何 DOM 元素，只按命中判断就永远唤不回来。
      await driveEdgeHide({ x: cursor.x, y: cursor.y });

      /**
       * 光标位置上报（调研项 1 · 头部跟随光标）。
       *
       * ⚠️ 传的是**光标在窗口内的 CSS 坐标**，不是"相对窗口中心的方向"。
       *
       * 为什么不传方向（这是我自己第一版写错的地方，验收也指出来了）：
       * "角色看向光标"要的是**相对角色中心**的方向，而角色站在窗口哪一侧
       * 是播放器的事（窗口层不知道角色位置）。如果窗口层按"窗口中心"归一化，
       * 角色贴右时（中心 364、窗口 460）光标正好落在角色身上也会算出 dirX=+0.58
       * ⇒ 角色反而歪头看自己。
       *
       * 所以这里只报**原始坐标**，归一化交给播放器（那边知道每个角色的中心）。
       *
       * ⚠️ 只在"值真的变了"时才派发事件：每 50ms 派一次会让播放器每帧重算姿态，
       * 而 3D 层每帧都要 `addPose`+合成四元数，白烧 CPU。
       */
      try {
        // 量化到 1px：比这更细的变化没人看得见，却会让每帧都在动。
        const qx = Math.round(css.x);
        const qy = Math.round(css.y);
        if (qx !== lastCursorX || qy !== lastCursorY) {
          lastCursorX = qx;
          lastCursorY = qy;
          const Ctor = globalAny().CustomEvent;
          if (typeof Ctor === 'function') {
            globalAny().dispatchEvent?.(
              new Ctor(STAGE_CURSOR_EVENT, { detail: { x: qx, y: qy } }),
            );
          }
        }
      } catch {
        /* 上报失败不影响轮询 */
      }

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

  /* ───────────────────────── 拖拽 ───────────────────────── */

  /**
   * 拖拽：按住角色、移动超过阈值就交给系统拖窗口。
   * 用阈值而不是"长按"，是因为用户直觉是"按住就拖"；
   * 而阈值能保证单击（触发 ACTOR_CLICKED）不会被误判成拖拽。
   */
  function attachDrag(): void {
    const d = dom.getDocument();
    if (!d || typeof d.addEventListener !== 'function') return;

    let start: { x: number; y: number } | null = null;
    let startPos: { x: number; y: number } | null = null;
    let scale = 1;
    let dragging = false;
    let lastMoveAt = 0;
    /** 上一帧的窗口位置（物理 px），用来算速度喂给 3D 惯性弹簧。 */
    let lastMoveX: number | null = null;
    let lastMoveY: number | null = null;

    const onDown = async (event: any) => {
      // 藏起来的时候点一下屏幕边缘就能把它叫出来，不用"抓"。
      if (edge.phase === 'hidden') {
        edge = reduceEdgeHide(edge, { type: 'cursor-enter-peek' });
        showGraceUntil = Date.now() + 1500;
        outsideSince = 0;
        void slideVisible();
        return;
      }
      const target = event?.target;
      const el = target?.closest?.('[data-stage-hit="actor"]');
      if (!el) return;
      start = { x: Number(event.screenX) || 0, y: Number(event.screenY) || 0 };
      startPos = null;
      dragging = false;
      dragHold = true;
      lastMoveX = null;
      lastMoveY = null;
      lastMoveAt = Date.now();
      try {
        (el as any).setPointerCapture?.(event.pointerId);
      } catch {
        /* 捕获失败也能拖，只是快速甩出窗口会断 */
      }
      try {
        const outer = await getOuterPhysicalRect();
        if (outer) {
          startPos = { x: outer.x, y: outer.y };
          scale = safeScaleFactor(geo.scale);
        }
      } catch {
        /* ignore */
      }
    };

    /**
     * 自己算位移来移动窗口，**不用** `win.startDragging()`。
     *
     * 系统拖拽走的是 Win32 的移动循环，Windows 会给"无标题栏窗口"画一个
     * 1px 的拖动轮廓矩形（就是截图里那圈白框，只在拖动时出现）。
     * 自己对 setPosition 就没有这个轮廓，代价是位移由我们算，得限一下频率。
     */
    const onMove = (event: any) => {
      if (!start) return;
      const dx = (Number(event.screenX) || 0) - start.x;
      const dy = (Number(event.screenY) || 0) - start.y;

      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        draggingNow = true;
        pendingSnap = true;
        // 抓起来了：让角色知道自己被拎着（悬空 + 蹬腿 + 喊一句）。
        dispatchStage('dsh-stage:drag', { dragging: true, vx: 0, vy: 0 });
      }
      if (!startPos || !win) return;

      const now = Date.now();
      if (now - lastMoveAt < 12) return; // 约 80Hz 上限，够跟手又不打爆 IPC
      // 窗口速度（CSS px/s）喂给 3D 层的惯性弹簧：手一快角色就往后仰。
      const dt = Math.max(1, now - lastMoveAt) / 1000;
      const prevX = lastMoveX;
      const prevY = lastMoveY;
      lastMoveAt = now;
      lastMoveX = startPos.x + dx * scale;
      lastMoveY = startPos.y + dy * scale;
      suppressMovedUntil = now + 200;
      try {
        void win.setPosition(
          new PhysicalPosition(
            Math.round(startPos.x + dx * scale),
            Math.round(startPos.y + dy * scale),
          ),
        );
      } catch {
        /* 单帧失败不影响下一次 */
      }
      if (prevX !== null && prevY !== null) {
        dispatchStage('dsh-stage:drag', {
          dragging: true,
          vx: (lastMoveX - prevX) / scale / dt,
          vy: (lastMoveY - prevY) / scale / dt,
        });
      }
    };

    const onUp = () => {
      const moved = dragging;
      start = null;
      startPos = null;
      dragging = false;
      dragHold = false;
      lastMoveX = null;
      lastMoveY = null;
      if (moved) {
        suppressMovedUntil = 0;
        // 松手：角色落地（膝盖一弯再弹回来），惯性弹簧自己回正。
        dispatchStage('dsh-stage:drag', { dragging: false, vx: 0, vy: 0, landed: true });
        void refreshGeometry();
        scheduleAfterMove();
      }
      // 松手后留一点余量再允许自主走动
      globalThis.setTimeout(() => {
        if (!dragHold) draggingNow = false;
      }, 350);
    };

    d.addEventListener('pointerdown', onDown, true);
    d.addEventListener('pointermove', onMove, true);
    d.addEventListener('pointerup', onUp, true);
    d.addEventListener('pointercancel', onUp, true);

    dragUnsubscribe = () => {
      d.removeEventListener?.('pointerdown', onDown, true);
      d.removeEventListener?.('pointermove', onMove, true);
      d.removeEventListener?.('pointerup', onUp, true);
      d.removeEventListener?.('pointercancel', onUp, true);
    };
  }

  function scheduleAfterMove(): void {
    if (Date.now() < suppressMovedUntil) return;
    if (moveTimer) globalThis.clearTimeout(moveTimer);
    moveTimer = globalThis.setTimeout(() => {
      moveTimer = null;
      void (async () => {
        await refreshGeometry();
        if (pendingSnap) {
          pendingSnap = false;
          await snapToEdge();
        }
        savePosition();
      })();
    }, 420);
  }

  /* ───────────────────────── 生命周期 ───────────────────────── */

  async function start(): Promise<void> {
    if (started) return;
    started = true;
    if (!isTauri) {
      dom.ensureStageDom();
      return;
    }

    try {
      win = getCurrentWindow();
      try {
        const gAny: any = globalThis as any;
        gAny.addEventListener?.('dsh-stage:menu', (ev: any) => {
          menuOpen = Boolean(ev?.detail?.open);
        });
      } catch {
        /* ignore */
      }
      // 实测：配置文件里的 decorations:false 在"透明窗口"上不一定真的落到 Win32 样式，
      // 窗口 style 仍带 WS_CAPTION|WS_BORDER|WS_DLGFRAME，拖动时 Windows 会画一圈白框。
      // 这里运行时再清一次，确保真的是无边框。
      try {
        await win.setDecorations(false);
      } catch {
        /* 权限没开就退回配置值 */
      }
      try {
        await win.setResizable(false);
      } catch {
        /* ignore */
      }
      await refreshMonitors();
      await refreshGeometry();

      const onScale = await win.onScaleChanged(() => {
        void refreshGeometry();
        void refreshMonitors();
      });
      unlisteners.push(onScale);

      const onMoved = await win.onMoved(() => {
        // 拖拽过程中会高频触发，几何刷新做节流，不然每帧 3 次 IPC 会把拖动拖卡。
        const now = Date.now();
        if (now - lastGeoRefresh > 150) {
          lastGeoRefresh = now;
          void refreshGeometry();
        }
        scheduleAfterMove();
      });
      unlisteners.push(onMoved);

      const onResized = await win.onResized(() => {
        void refreshGeometry();
      });
      unlisteners.push(onResized);

      if (options.autoPlace !== false) {
        await placeInitial();
      }
      // 起来之后就开始"自己溜达 + 自己嘟囔"的节奏
      scheduleRoam();

      clickUnsubscribe = dom.onStageClick((node, rawEvent) => {
        try {
          options.onStageClick?.(node, rawEvent);
        } catch {
          /* ignore */
        }
      });
      attachDrag();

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
    if (moveTimer) {
      globalThis.clearTimeout(moveTimer);
      moveTimer = null;
    }
    // ⚠️ peekTimer / roamTimer **必须一起清**。审查发现（2026-12-13）：
    // `runRoam`/`runPeek` 的 finally 里会**无条件**再调 `scheduleRoam()` / `schedulePeek()`
    // ——那是为了"跑完自己排下一轮"。所以只要不清掉这两个 timer 的源头，
    // stop() 之后它们仍会每 26~110 秒自我重排，继续 setPosition 并派发事件
    // （窗口明明已经停了，它还在自己溜达）；再 start() 就会变成两套节奏并行。
    if (peekTimer) {
      globalThis.clearTimeout(peekTimer);
      peekTimer = null;
    }
    if (roamTimer) {
      globalThis.clearTimeout(roamTimer);
      roamTimer = null;
    }
    // 兜底：已经排上的 moveTimer 链（scheduleAfterMove）也要断掉。
    if (lastGeoRefresh) lastGeoRefresh = 0;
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
    dragUnsubscribe?.();
    dragUnsubscribe = null;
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
      if (edgeLayout) await applyCssXY(edgeLayout.visibleRect.x, edgeLayout.visibleRect.y, edgeMonitorScale);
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
    prepareLayout,
    fitBottomStrip: placeInitial,
    snapToEdge,
    close,
  };
}
