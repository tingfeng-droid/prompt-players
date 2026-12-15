/**
 * player/layout.ts — 舞台布局的**纯几何**（不碰 DOM、不 import Tauri，可单测）。
 *
 * 两种布局：
 * - `solo`：只有常驻角色，贴着窗口右下角站（窗口本身就是为它裁的，所以这里只需留一个边距）；
 * - `group`：多人上台，在窗口宽度内均分（两端留边距），等距排列。
 *
 * 关键约束：**站位不再使用协议槽位 1..6 的均分列**。
 * 槽位只在 group 布局里决定"谁站第几个"，由调用方按 slot 排序后传进来；
 * solo 布局不看槽位——常驻就是常驻，不应该因为它是 DeepSeek（slot 2）
 * 就飘在屏幕 41.7% 的位置上。
 */

/**
 * 气泡最大宽度（CSS px）——**唯一真源**。
 *
 * 为什么放这儿：`positionBubble`（player/index.ts）与窗口宽度计算（window/tauri-window.ts）
 * 都要用它，但 `tauri-window.ts` 顶部 import 了 `@tauri-apps/api/window`，
 * 播放器反过来 import 它会把 Tauri API 拉进浏览器/测试环境。
 * 本文件是纯几何、零依赖，两边都能安全引。
 *
 * ⚠️ 两边口径必须一致。2026-12-12 出过真实的不一致：
 * `positionBubble` 写 240、窗口按 300 留宽 ⇒ 窗口白多 60px。
 *
 * 📌 统一到 240 之后**窗口宽度并没有变**（实测 n=1..6 仍是 460/460/528/668/808/948）：
 * `stageWidthForCount` 取 `max(SOLO_WIDTH_CSS_PX, bubbleFloor)`，
 * 而 bubbleFloor = 240 + 70 + 32 = 342 < 460，被 SOLO 常量兜住了。
 * 好处是气泡再也不会"按 300 排版"，坏处是窗口没省下那 60px——
 * 要真收窄得改 `SOLO_WIDTH_CSS_PX`（历史约定值，未拍板不动）。
 *
 * 现值的来历：240px 约等于 16 个汉字一行（13px 字号），配合 6 行上限够说完整段话；
 * 再宽会横着压住角色（hermes-agent 的上限是 220）。
 */
export const BUBBLE_MAX_WIDTH_CSS_PX = 240;

/** 气泡左右各留的呼吸边距。 */
export const BUBBLE_SIDE_PAD_PX = 16;

/** 角色渲染尺寸，契约冻结值。 */
export const ACTOR_SIZE_PX = 140;

/** solo 布局：常驻角色离窗口右边距。 */
export const SOLO_RIGHT_MARGIN_PX = 26;

/** group 布局：两端边距。 */
export const GROUP_SIDE_MARGIN_PX = 26;

/** solo 布局：常驻角色贴窗口哪一侧。窗口贴左屏边时角色贴左，贴右边时贴右。 */
export type SoloSide = 'left' | 'right';

/**
 * 计算每个可见角色的 `left`（CSS px，相对舞台层左上角），按传入顺序返回。
 *
 * - count<=1 走 solo：按 `side` 贴左或贴右；
 * - count>=2 走 group：均分；若总宽不够，退化为紧凑等距（允许小幅重叠，
 *   也绝不越出窗口——越出会被窗口边缘裁掉，比重叠更难排查）。
 *
 * 任何非法输入返回空数组，永不抛。
 */
export function computeActorLefts(
  count: number,
  viewportWidth: number,
  options: {
    actorSize?: number;
    soloMargin?: number;
    groupMargin?: number;
    side?: SoloSide;
  } = {},
): number[] {
  const n = Number.isFinite(count) ? Math.floor(count) : 0;
  const w = Number.isFinite(viewportWidth) ? viewportWidth : 0;
  if (n <= 0 || w <= 0) return [];

  const size = positive(options.actorSize, ACTOR_SIZE_PX);
  const soloMargin = Math.max(0, numberOr(options.soloMargin, SOLO_RIGHT_MARGIN_PX));
  const groupMargin = Math.max(0, numberOr(options.groupMargin, GROUP_SIDE_MARGIN_PX));

  if (n === 1) {
    if (options.side === 'left') return [soloMargin];
    return [Math.max(0, w - size - soloMargin)];
  }

  const usable = Math.max(0, w - groupMargin * 2 - size);
  // 均分间距：第一个贴左边距，最后一个贴右边距。
  const step = usable / (n - 1);
  const lefts: number[] = [];
  for (let i = 0; i < n; i += 1) {
    lefts.push(groupMargin + step * i);
  }
  return lefts;
}

/**
 * 气泡锚定（纯几何）。
 *
 * ── 为什么不能用"居中 + 夹进窗口" ──────────────────────────
 * 旧写法是 `left = center - width/2`，再夹进 `[6, vw - width - 6]`。
 * 实测（460 宽窗口、角色贴右、中心 364、气泡 300 宽）：
 * 居中要 214..514，右边超界 54px，被夹到 154..454 ⇒ **气泡中心偏离角色中心 60px**。
 * 更糟的是这个偏移量**随窗口宽度变**：窗口一变宽，同一个气泡就跳到另一个位置，
 * 肉眼看到的就是"气泡左右互博 / 时好时坏"。
 *
 * ── 现在的口径：朝窗口内侧生长 ────────────────────────────
 * 参考 hermes-agent 的做法（气泡按角色在窗口左半/右半决定 `left:0` / `right:0`，
 * 朝窗口中间生长，贴边时天然不越界）。这里用同一原则，但算成具体 left：
 *
 * - 角色中心在窗口**左半** ⇒ 气泡在角色**右**侧，向右展开；
 * - 角色中心在窗口**右半** ⇒ 气泡在角色**左**侧，向左展开；
 * - 气泡贴近角色那一侧**越过角色中心 overlap px**，尾巴才落在角色身上而不是悬空；
 * - 尾巴 `tail` 永远是"角色中心 − 气泡左边缘"，所以**永远指着角色**。
 *
 * ⇒ 结果：气泡相对角色的偏移是**设计值**（只取决于 overlap 与宽度），
 * 窗口变宽变窄时两者一起平移，相对关系不变 —— 互博从根上消失。
 * 只有真的放不下（多人挤在窄窗）才夹，且夹完尾巴仍指向角色。
 */
export interface BubbleAnchor {
  /** 气泡左边缘（CSS px，相对舞台层）。 */
  left: number;
  /** 气泡宽度（CSS px，已含 padding/border，box-sizing:border-box）。 */
  width: number;
  /** 尾巴在气泡内的 x（CSS px）。 */
  tail: number;
  /** 气泡在角色的哪一侧。 */
  facing: 'left' | 'right';
}

/** 气泡越过角色中心的量（CSS px）：让尾巴落在角色身上而不是悬在气泡边角。 */
export const BUBBLE_OVERLAP_PX = 25;
/** 气泡离窗口左右边缘的最小留白。 */
export const BUBBLE_EDGE_PAD_PX = 6;
/** 尾巴离气泡左右圆角的最小距离（圆角 14px）。 */
export const BUBBLE_TAIL_MIN_PX = 14;

export function computeBubbleAnchor(options: {
  actorCenterX: number;
  viewportWidth: number;
  bubbleWidth: number;
  overlap?: number;
  pad?: number;
}): BubbleAnchor {
  const center = Number.isFinite(options.actorCenterX) ? options.actorCenterX : 0;
  const vw = Number.isFinite(options.viewportWidth) ? options.viewportWidth : 0;
  const pad = Math.max(0, numberOr(options.pad, BUBBLE_EDGE_PAD_PX));
  const overlap = Math.max(0, numberOr(options.overlap, BUBBLE_OVERLAP_PX));

  // 宽度兜底：窗口再窄也不能比窗口还宽，否则算出来的 left 没有意义。
  const maxWidth = Math.max(40, vw - pad * 2);
  const width = Math.max(40, Math.min(numberOr(options.bubbleWidth, maxWidth), maxWidth));

  // 朝向：角色在左半 → 气泡在右侧向右展开；反之向左展开。
  const facing: 'left' | 'right' = center < vw / 2 ? 'right' : 'left';

  const rawLeft = facing === 'right' ? center - overlap : center + overlap - width;
  const maxLeft = Math.max(pad, vw - width - pad);
  const left = Math.min(Math.max(pad, rawLeft), maxLeft);

  // 尾巴永远指着角色中心；只夹在气泡自己的宽度内（别贴到圆角上）。
  const tailMax = Math.max(BUBBLE_TAIL_MIN_PX, width - BUBBLE_TAIL_MIN_PX);
  const tail = Math.min(Math.max(BUBBLE_TAIL_MIN_PX, center - left), tailMax);

  return { left, width, tail, facing };
}

/** 给定 cast 数量，窗口需要多宽才能在 group 布局下不重叠。 */
export function requiredStageWidth(
  count: number,
  options: { actorSize?: number; groupMargin?: number } = {},
): number {
  const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
  const size = positive(options.actorSize, ACTOR_SIZE_PX);
  const margin = Math.max(0, numberOr(options.groupMargin, GROUP_SIDE_MARGIN_PX));
  if (n === 1) return size + SOLO_RIGHT_MARGIN_PX + margin;
  return margin * 2 + size * n;
}

function positive(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 按协议槽位给角色排序（group 布局用）。
 * slot 缺失/重复时保持原相对顺序，保证稳定。
 */
export function orderBySlot<T extends { slot: number | null }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index, slot: Number.isFinite(item.slot as number) ? (item.slot as number) : 99 }))
    .sort((a, b) => (a.slot === b.slot ? a.index - b.index : a.slot - b.slot))
    .map((entry) => entry.item);
}
