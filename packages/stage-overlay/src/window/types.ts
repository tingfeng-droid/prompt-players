/**
 * window/types.ts — 窗口层共享的纯类型。
 *
 * 分层约定（ROUND2-CONTRACT §5.2）：
 * - 本文件以及 coords/hit-test/snap/edge-hide/topmost-guard/tray-model/hotkey 等纯逻辑模块
 *   一律不得 import `@tauri-apps/api`，也不碰 DOM，可在 vitest(node) 下直接单测；
 * - 只有 `tauri-*.ts` 薄 glue 与 `main.ts` 允许 import Tauri API。
 *
 * 坐标口径：
 * - 对外/对 Tauri 的物理像素用 `PhysicalPoint`（全局屏幕坐标，原点在主显示器左上角，
 *   多屏时左/上显示器可能为负）；
 * - webview 视口内的 CSS 逻辑像素用 `CssPoint`（原点在窗口客户区左上角）。
 * 换算统一走 coords.ts，禁止在 glue 里手写除法。
 */

import type { ActorId } from '@dsh-stage/protocol';

export interface Vec2 {
  x: number;
  y: number;
}

/** 物理像素点（Tauri cursorPosition / innerPosition / Monitor.position 同口径）。 */
export interface PhysicalPoint extends Vec2 {}

/** CSS 逻辑像素点（webview viewport 坐标，elementFromPoint 同口径）。 */
export interface CssPoint extends Vec2 {}

export interface Size2 {
  width: number;
  height: number;
}

export interface CssRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 多显示器信息的纯数据镜像（由 glue 从 Tauri Monitor 映射而来）。 */
export interface MonitorInfo {
  name: string | null;
  /** 该显示器的 DPI 缩放（1 / 1.25 / 1.5 / 2 …）。 */
  scaleFactor: number;
  /** 显示器左上角，全局物理像素。 */
  position: PhysicalPoint;
  /** 显示器物理分辨率。 */
  size: Size2;
  /** 工作区（排除任务栏/停靠栏），物理像素。 */
  workArea: { position: PhysicalPoint; size: Size2 };
}

/** 可交互命中类型。 */
export type HitKind =
  | 'actor' // 角色立绘
  | 'bubble' // 气泡
  | 'quick-action' // 快捷按钮
  | 'panel' // 舞台面板/状态条
  | 'chrome' // 窗口自身控件（清场按钮等）
  | 'empty'; // 透明区域（应穿透）

/**
 * 一个可命中目标。播放器层渲染角色/气泡/按钮时可注册其 CSS 矩形；
 * 也可以只在 DOM 上打 `data-stage-hit` 标记，由 hit-test 分类器读取。
 */
export interface HitTarget {
  id: string;
  kind: Exclude<HitKind, 'empty'>;
  actor?: ActorId;
  /** 必须来自 beat.slot（协议 DEFAULT_SLOT_OF），不要用 cast 下标。 */
  slot?: 1 | 2 | 3 | 4 | 5 | 6;
  /** 视口 CSS 像素矩形。 */
  rect: CssRect;
  /** 重叠时越大越优先（后注册/更上层可给更大值）。 */
  priority?: number;
}

/**
 * 命中节点的最小结构接口（不依赖 DOM lib）。
 * glue 层把真实 Element 适配成这个结构；纯逻辑只依赖它。
 */
export interface HitNodeLike {
  dataset?: Record<string, string | undefined>;
  getAttribute?(name: string): string | null;
  closest?(selector: string): HitNodeLike | null;
}

export interface HitResult {
  point: CssPoint;
  hit: boolean;
  kind: HitKind;
  target: HitTarget | null;
  element: HitNodeLike | null;
}
