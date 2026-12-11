/**
 * coords.ts — 光标/窗口/多屏坐标换算（纯逻辑，不 import Tauri、不碰 DOM）。
 *
 * 契约 §5.3 / §5.4 硬性要求：
 * - 忽略鼠标事件后 webview 收不到 mousemove，必须轮询 cursorPosition()；
 * - CSS 坐标 = (cursorPosition() - innerPosition()) / scaleFactor()；
 * - 所有换算显式处理 scaleFactor 与多显示器（混 DPI）。
 *
 * 本模块只做数学与显示器选择，Tauri 取值在 tauri-window.ts。
 */

import type {
  CssPoint,
  CssRect,
  MonitorInfo,
  PhysicalPoint,
  PhysicalRect,
} from './types';

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 非法/非正缩放兜底为 1，避免除 0 或 NaN 污染整条轮询链。 */
export function safeScaleFactor(scaleFactor: number): number {
  return isFiniteNumber(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
}

export function clamp(value: number, min: number, max: number): number {
  if (min > max) return value;
  return Math.min(max, Math.max(min, value));
}

/** 物理像素点 → CSS 逻辑像素点（除以该显示器缩放）。 */
export function physicalToCss(point: PhysicalPoint, scaleFactor: number): CssPoint {
  const s = safeScaleFactor(scaleFactor);
  return { x: point.x / s, y: point.y / s };
}

/** CSS 逻辑像素点 → 物理像素点（乘以缩放）。 */
export function cssToPhysical(point: CssPoint, scaleFactor: number): PhysicalPoint {
  const s = safeScaleFactor(scaleFactor);
  return { x: point.x * s, y: point.y * s };
}

/**
 * 核心换算：全局物理光标 → 窗口视口 CSS 坐标。
 *
 * @param cursor     Tauri `cursorPosition()`（全局物理坐标）
 * @param inner      Tauri `window.innerPosition()`（窗口客户区左上角，全局物理坐标）
 * @param scaleFactor Tauri `window.scaleFactor()`（窗口当前所在显示器缩放）
 */
export function physicalToWindowCss(
  cursor: PhysicalPoint,
  inner: PhysicalPoint,
  scaleFactor: number,
): CssPoint {
  const s = safeScaleFactor(scaleFactor);
  return {
    x: (cursor.x - inner.x) / s,
    y: (cursor.y - inner.y) / s,
  };
}

/** 逆换算：视口 CSS 坐标 → 全局物理坐标（用于把 CSS 矩形/位置回写 Tauri）。 */
export function cssToWindowPhysical(
  css: CssPoint,
  inner: PhysicalPoint,
  scaleFactor: number,
): PhysicalPoint {
  const s = safeScaleFactor(scaleFactor);
  return {
    x: inner.x + css.x * s,
    y: inner.y + css.y * s,
  };
}

export function physicalRectToCss(rect: PhysicalRect, scaleFactor: number): CssRect {
  const s = safeScaleFactor(scaleFactor);
  return {
    x: rect.x / s,
    y: rect.y / s,
    width: rect.width / s,
    height: rect.height / s,
  };
}

export function cssRectToPhysical(rect: CssRect, scaleFactor: number): PhysicalRect {
  const s = safeScaleFactor(scaleFactor);
  return {
    x: rect.x * s,
    y: rect.y * s,
    width: rect.width * s,
    height: rect.height * s,
  };
}

/** 物理点是否落在显示器物理矩形内（含左/上边界，不含右/下边界）。 */
export function monitorContains(monitor: MonitorInfo, point: PhysicalPoint): boolean {
  const { x, y } = monitor.position;
  const { width, height } = monitor.size;
  return (
    point.x >= x &&
    point.y >= y &&
    point.x < x + width &&
    point.y < y + height
  );
}

/** 找到包含该物理点的显示器；没有则 null。 */
export function monitorAtPoint(
  monitors: readonly MonitorInfo[],
  point: PhysicalPoint,
): MonitorInfo | null {
  for (const monitor of monitors) {
    if (monitorContains(monitor, point)) return monitor;
  }
  return null;
}

/** 点到显示器矩形的最短距离（点在矩形内时为 0）。 */
export function distanceToMonitor(monitor: MonitorInfo, point: PhysicalPoint): number {
  const left = monitor.position.x;
  const top = monitor.position.y;
  const right = left + monitor.size.width;
  const bottom = top + monitor.size.height;
  const clampedX = clamp(point.x, left, right);
  const clampedY = clamp(point.y, top, bottom);
  return Math.hypot(point.x - clampedX, point.y - clampedY);
}

/** 离该物理点最近的显示器（多屏混 DPI、点落在所有屏外时的兜底）。 */
export function nearestMonitor(
  monitors: readonly MonitorInfo[],
  point: PhysicalPoint,
): MonitorInfo | null {
  if (monitors.length === 0) return null;
  let best = monitors[0];
  let bestDistance = distanceToMonitor(best, point);
  for (let i = 1; i < monitors.length; i += 1) {
    const candidate = monitors[i];
    const distance = distanceToMonitor(candidate, point);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** 多屏选择：优先包含点的屏，否则最近屏；都没有返回 null。 */
export function pickMonitorForPoint(
  monitors: readonly MonitorInfo[],
  point: PhysicalPoint,
): MonitorInfo | null {
  return monitorAtPoint(monitors, point) ?? nearestMonitor(monitors, point);
}

/**
 * 选择窗口当前应使用的显示器：优先窗口左上角所在屏，否则取包含窗口中心的屏，
 * 再否则最近屏。供贴边吸附/跨屏移动时取正确的 workArea 与 scaleFactor。
 */
export function pickMonitorForWindow(
  monitors: readonly MonitorInfo[],
  windowOuter: PhysicalRect,
): MonitorInfo | null {
  if (monitors.length === 0) return null;
  const topLeft: PhysicalPoint = { x: windowOuter.x, y: windowOuter.y };
  const center: PhysicalPoint = {
    x: windowOuter.x + windowOuter.width / 2,
    y: windowOuter.y + windowOuter.height / 2,
  };
  return (
    monitorAtPoint(monitors, topLeft) ??
    monitorAtPoint(monitors, center) ??
    nearestMonitor(monitors, center) ??
    monitors[0]
  );
}
