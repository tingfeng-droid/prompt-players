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
  /** 已经吸附时，离边缘多远才脱离（必须 > thresholdPx，否则会在边界上反复跳）。 */
  unsnapThresholdPx: number;
  /** 自动隐藏后留在屏幕上的 peek 条宽度（CSS px）。 */
  peekPx: number;
}

export const DEFAULT_SNAP_CONFIG: SnapConfig = Object.freeze({
  // ── 阈值从 40 降到 12 ────────────────────────────────────────
  // 40 的含义是"离屏幕边还有 40px 就吸过去"，用户实测反馈"离得很远就靠边了"。
  // 对照：VPet 要求窗口**越过**屏幕边 ≥50 逻辑 px 才进侧挂；
  //       MateEngine snapThresholdPx = 12、unsnapThresholdPx = 24（滞回 2 倍关系）；
  //       clawd-on-desk SNAP_TOLERANCE = 30，且要求窗口越过工作区边界 25% 宽才触发。
  // 12px 是"基本贴上了"的距离，手感接近 MateEngine。
  thresholdPx: 12,
  // 滞回：吸上之后要离开 24px 才算脱离（MateEngine 12/24）。
  // 没有滞回的话，吸附把窗口挪到贴边、下一帧又判定"在阈值内/外"来回横跳。
  unsnapThresholdPx: 24,
  // peek 条从 8 加到 28：8px 肉眼几乎看不见，用户不知道"这里藏着个东西"，
  // 只能靠碰运气去蹭。clawd-on-desk 露出约半个窗口（offsetRatio 0.486），
  // MateEngine 靠姿态动画。28px 能看到头发/肩膀的边，够当"把手"。
  peekPx: 28,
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

/**
 * 检测窗口当前贴近哪条边（阈值内）。优先左右边（桌宠主流），再上下。
 *
 * @param threshold 触发吸附的阈值（CSS px）
 * @param wasSnapped 上一轮是否已经吸附在 `previous` 那条边上。
 *   传了的话就用**滞回阈值**（`unsnapThresholdPx`）判这条边，
 *   没传就是第一次判定，用 `threshold`。
 *   这样"吸上之后要离开更远才脱离"，不会在边界上来回跳。
 */
export function detectEdge(
  windowRect: CssRect,
  area: WorkArea,
  threshold: number,
  options: { wasSnapped?: SnapEdge | null; unsnapThreshold?: number } = {},
): SnapEdge {
  const hit = (distance: number, edge: SnapEdge): boolean => {
    const useUnsnap = options.wasSnapped === edge;
    const limit = useUnsnap
      ? Math.max(threshold, options.unsnapThreshold ?? threshold)
      : threshold;
    return Math.abs(distance) <= limit;
  };
  const nearLeft = hit(windowRect.x - area.x, 'left');
  const nearRight = hit(windowRect.x + windowRect.width - (area.x + area.width), 'right');
  const nearTop = hit(windowRect.y - area.y, 'top');
  const nearBottom = hit(windowRect.y + windowRect.height - (area.y + area.height), 'bottom');
  // 已经吸附的那条边优先判（滞回只对它生效），避免"吸在左边却判成贴右边"。
  if (options.wasSnapped === 'left' && nearLeft) return 'left';
  if (options.wasSnapped === 'right' && nearRight) return 'right';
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
 * @param wasSnapped 上一轮吸附在哪条边（用于滞回，见 `detectEdge`）。
 */
export function computeEdgeLayout(
  windowRect: CssRect,
  area: WorkArea,
  config: SnapConfig,
  edgeAutoHide: boolean,
  wasSnapped: SnapEdge | null = null,
): EdgeLayout {
  const edge = detectEdge(windowRect, area, config.thresholdPx, {
    wasSnapped,
    unsnapThreshold: config.unsnapThresholdPx,
  });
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
