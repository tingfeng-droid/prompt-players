/**
 * snap.ts — 贴边吸附几何（纯逻辑，不 import Tauri）。
 *
 * 只负责 CSS 逻辑像素下的矩形计算；真正调用 Tauri setPosition/setSize 在 tauri-window.ts。
 * 多屏时 glue 必须先按 coords.pickMonitorForWindow 选对显示器，再用该屏 workArea。
 */

import type { CssRect } from './types';
import { clamp } from './coords';

export type SnapEdge = 'left' | 'right' | 'top' | 'bottom' | 'none';

export interface SnapConfig {
  /** 距边缘多少 CSS px 内触发吸附。 */
  thresholdPx: number;
  /** 自动隐藏后留在屏幕上的 peek 条宽度（CSS px）。 */
  peekPx: number;
}

export const DEFAULT_SNAP_CONFIG: SnapConfig = Object.freeze({
  thresholdPx: 24,
  peekPx: 8,
});

/** 显示器工作区（CSS 逻辑像素，已排除任务栏）。 */
export interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EdgeLayout {
  edge: SnapEdge;
  snapped: boolean;
  /** 吸附后完全可见的窗口矩形（CSS px）。 */
  visibleRect: CssRect;
  /** 贴边自动隐藏（滑出屏幕只留 peek 条）后的窗口矩形；不隐藏时与 visibleRect 相同。 */
  hiddenRect: CssRect;
  /** 留在屏幕上的 peek 热区矩形；不隐藏时为 null。 */
  peekRect: CssRect | null;
}

/** 检测窗口当前贴近哪条边（阈值内）。优先左右边（桌宠主流），再上下。 */
export function detectEdge(windowRect: CssRect, area: WorkArea, threshold: number): SnapEdge {
  const nearLeft = Math.abs(windowRect.x - area.x) <= threshold;
  const nearRight = Math.abs(windowRect.x + windowRect.width - (area.x + area.width)) <= threshold;
  const nearTop = Math.abs(windowRect.y - area.y) <= threshold;
  const nearBottom = Math.abs(windowRect.y + windowRect.height - (area.y + area.height)) <= threshold;
  if (nearLeft) return 'left';
  if (nearRight) return 'right';
  if (nearTop) return 'top';
  if (nearBottom) return 'bottom';
  return 'none';
}

/** 把窗口矩形限制在工作区内（不越界），尺寸不变。 */
export function clampRectToWorkArea(windowRect: CssRect, area: WorkArea): CssRect {
  const maxX = Math.max(area.x, area.x + area.width - windowRect.width);
  const maxY = Math.max(area.y, area.y + area.height - windowRect.height);
  return {
    ...windowRect,
    x: clamp(windowRect.x, area.x, maxX),
    y: clamp(windowRect.y, area.y, maxY),
  };
}

/** 吸附到指定边：主轴贴齐，交叉轴夹在工作区内。 */
export function snapRectToEdge(windowRect: CssRect, area: WorkArea, edge: SnapEdge): CssRect {
  const w = windowRect.width;
  const h = windowRect.height;
  switch (edge) {
    case 'left':
      return {
        x: area.x,
        y: clamp(windowRect.y, area.y, Math.max(area.y, area.y + area.height - h)),
        width: w,
        height: h,
      };
    case 'right':
      return {
        x: area.x + area.width - w,
        y: clamp(windowRect.y, area.y, Math.max(area.y, area.y + area.height - h)),
        width: w,
        height: h,
      };
    case 'top':
      return {
        x: clamp(windowRect.x, area.x, Math.max(area.x, area.x + area.width - w)),
        y: area.y,
        width: w,
        height: h,
      };
    case 'bottom':
      return {
        x: clamp(windowRect.x, area.x, Math.max(area.x, area.x + area.width - w)),
        y: area.y + area.height - h,
        width: w,
        height: h,
      };
    case 'none':
    default:
      return clampRectToWorkArea(windowRect, area);
  }
}

/** 自动隐藏：窗口滑出屏幕，只留 peekPx 宽/高的一条在边缘。 */
export function hiddenRectForEdge(
  visible: CssRect,
  area: WorkArea,
  edge: SnapEdge,
  peekPx: number,
): CssRect {
  const peek = Math.max(0, peekPx);
  switch (edge) {
    case 'left':
      return { ...visible, x: area.x - visible.width + peek };
    case 'right':
      return { ...visible, x: area.x + area.width - peek };
    case 'top':
      return { ...visible, y: area.y - visible.height + peek };
    case 'bottom':
      return { ...visible, y: area.y + area.height - peek };
    case 'none':
    default:
      return visible;
  }
}

/** 留在屏幕内的 peek 热区（用于轮询光标进入时唤回）。 */
export function peekRectForEdge(
  area: WorkArea,
  edge: SnapEdge,
  peekPx: number,
  visible: CssRect,
): CssRect | null {
  const peek = Math.max(0, peekPx);
  switch (edge) {
    case 'left':
      return { x: area.x, y: visible.y, width: peek, height: visible.height };
    case 'right':
      return { x: area.x + area.width - peek, y: visible.y, width: peek, height: visible.height };
    case 'top':
      return { x: visible.x, y: area.y, width: visible.width, height: peek };
    case 'bottom':
      return { x: visible.x, y: area.y + area.height - peek, width: visible.width, height: peek };
    case 'none':
    default:
      return null;
  }
}

/**
 * 计算一次贴边布局。
 * @param edgeAutoHide 设置项 edgeAutoHide；false 时只吸附不滑出。
 */
export function computeEdgeLayout(
  windowRect: CssRect,
  area: WorkArea,
  config: SnapConfig,
  edgeAutoHide: boolean,
): EdgeLayout {
  const edge = detectEdge(windowRect, area, config.thresholdPx);
  if (edge === 'none') {
    return { edge, snapped: false, visibleRect: windowRect, hiddenRect: windowRect, peekRect: null };
  }
  const visibleRect = snapRectToEdge(windowRect, area, edge);
  if (!edgeAutoHide) {
    return { edge, snapped: true, visibleRect, hiddenRect: visibleRect, peekRect: null };
  }
  const hiddenRect = hiddenRectForEdge(visibleRect, area, edge, config.peekPx);
  const peekRect = peekRectForEdge(area, edge, config.peekPx, visibleRect);
  return { edge, snapped: true, visibleRect, hiddenRect, peekRect };
}
