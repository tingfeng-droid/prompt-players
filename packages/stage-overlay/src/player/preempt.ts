/**
 * player/preempt.ts — 剧本抢占/排队/打断的**纯逻辑**（不碰 DOM、不碰 Tauri）。
 *
 * 依据：PROTOCOL §6.5、ROUND2-CONTRACT §5.1、player/contract.ts 第 6 条。
 *
 * 语义要点：
 * - `preempt` 缺省按 'replace'：新剧本顶掉当前剧本，未播的拍子丢弃；
 * - 当前拍 `interruptible === false` 时，必须等它播完（最长到 durationMs）才能切走；
 * - `preempt: 'queue'`：排队，最多 MAX_QUEUE 条，超出丢**最旧**的一条（后端不做队列）；
 * - 任何输入都不能抛异常（畸形时间轴按空处理）。
 */

import type { PlayScriptMessage, TimelineBeat } from '@dsh-stage/protocol';

/** 前端队列上限（契约建议值：3 条，超出丢最旧）。 */
export const MAX_QUEUE = 3;

export type PreemptDecision =
  /** 当前空闲，立即开播 */
  | 'start-now'
  /** 追加到队列尾部 */
  | 'queue'
  /** 当前拍不可打断：记下待播剧本，等当前拍结束再开播 */
  | 'wait-current'
  /**
   * 新剧本优先级**低于**正在演的剧本 ⇒ 直接丢弃（调研项 5）。
   *
   * 为什么要这条：旧实现一律 `replace`，于是**一条普通的闲聊能把
   * "高危错误"这类重要提示顶掉**。clawd-on-desk 的做法是状态优先级
   * （`error 8 > notification 7 > … > idle 1`），新状态优先级低于 pending 就丢弃。
   */
  | 'drop';

export interface PreemptInput {
  /** 当前是否有剧本在演 */
  hasActive: boolean;
  /** 当前拍的「最早可切走时刻」（毫秒时间戳）；0 表示不锁 */
  lockedUntil: number;
  /** 当前时间（毫秒时间戳） */
  now: number;
  /** 新剧本的 preempt，缺省已归一为 'replace' */
  incomingPreempt: 'replace' | 'queue';
  /** 正在演的剧本的优先级（没有正在演的剧本时忽略）。 */
  currentPriority?: 'low' | 'normal' | 'high';
  /** 新剧本的优先级。 */
  incomingPriority?: 'low' | 'normal' | 'high';
}

/** 优先级排序（数值越大越重要）。 */
const PRIORITY_RANK: Record<'low' | 'normal' | 'high', number> = { low: 1, normal: 2, high: 3 };

/**
 * 决定新剧本怎么处理。
 * 注意：'queue' 只表示「去排队」，队列溢出（丢最旧）由调用方按 `enqueueCapped` 处理。
 */
export function decidePreempt(input: PreemptInput): PreemptDecision {
  const hasActive = Boolean(input?.hasActive);
  if (!hasActive) return 'start-now';

  if (input.incomingPreempt === 'queue') return 'queue';

  /**
   * 优先级仲裁（调研项 5）。
   *
   * 口径：同优先级 ⇒ 按原来的 replace 语义（新的顶掉旧的）；
   * 新剧本优先级**更低** ⇒ 丢弃，不打断正在演的。
   * ⚠️ 只在"确实有正在演的剧本"时比较（hasActive 已保证）。
   */
  const currentRank = PRIORITY_RANK[input.currentPriority ?? 'normal'];
  const incomingRank = PRIORITY_RANK[input.incomingPriority ?? 'normal'];
  if (incomingRank < currentRank) return 'drop';

  // replace：当前拍不可打断就先等它播完
  const lockedUntil = Number.isFinite(input.lockedUntil) ? input.lockedUntil : 0;
  const now = Number.isFinite(input.now) ? input.now : 0;
  if (lockedUntil > now) return 'wait-current';

  return 'start-now';
}

/**
 * 有上限的入队：超出 MAX_QUEUE 时丢最旧（队首），返回新数组。
 * 不改原数组，永不抛。
 */
export function enqueueCapped<T>(queue: readonly T[], item: T, max: number = MAX_QUEUE): T[] {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_QUEUE;
  const next = Array.isArray(queue) ? queue.slice() : [];
  next.push(item);
  while (next.length > limit) next.shift();
  return next;
}

/** 归一化 preempt 字段：非法值一律按 'replace'。 */
export function normalizePreempt(value: unknown): 'replace' | 'queue' {
  return value === 'queue' ? 'queue' : 'replace';
}

/**
 * 剧本总时长（毫秒）= max(atMs + durationMs)。
 * 空/畸形时间轴返回 0。
 */
export function scriptEndMs(script: PlayScriptMessage | null | undefined): number {
  const timeline = script?.timeline;
  if (!Array.isArray(timeline) || timeline.length === 0) return 0;
  let end = 0;
  for (const beat of timeline) {
    const at = Number(beat?.atMs);
    const dur = Number(beat?.durationMs);
    if (!Number.isFinite(at) || !Number.isFinite(dur)) continue;
    const stop = Math.max(0, at) + Math.max(0, dur);
    if (stop > end) end = stop;
  }
  return end;
}

/**
 * 当前拍的「最早可切走时刻」。
 * - `interruptible === false` → atMs + durationMs（必须播完这一拍）；
 * - 其余（缺省 true）→ 0（随时可切）。
 */
export function beatLockUntil(beat: TimelineBeat | null | undefined, startAt: number): number {
  if (!beat) return 0;
  if (beat.interruptible !== false) return 0;
  const at = Number(beat.atMs);
  const dur = Number(beat.durationMs);
  if (!Number.isFinite(at) || !Number.isFinite(dur)) return 0;
  const base = Number.isFinite(startAt) ? startAt : 0;
  return base + Math.max(0, at) + Math.max(0, dur);
}

/**
 * 自动退场延时：最后一拍结束后再等 autoDismissMs（缺省 5500ms）。
 * autoDismissMs 非正数时按默认值处理。
 *
 * 上限钳到 10 秒：后端经常把 autoDismissMs 写成 60000/120000（当成"整条剧本的有效期"），
 * 结果就是"话说完了，人还在剧场模式杵着两分钟"——用户实测反馈过这个问题。
 * 退场等待只是留给用户看最后一句的尾巴，不该超过 10 秒。
 */
export function autoDismissDelayMs(
  script: PlayScriptMessage | null | undefined,
  defaultMs: number,
): number {
  const fallback = Number.isFinite(defaultMs) && defaultMs > 0 ? defaultMs : 5500;
  const raw = Number(script?.autoDismissMs);
  const wait = Number.isFinite(raw) && raw > 0 ? raw : fallback;
  const tail = Math.min(Math.max(wait, 1200), MAX_DISMISS_TAIL_MS);
  return scriptEndMs(script) + tail;
}

/** 退场尾巴的上限。超过这个时长就不再等了，直接回常驻。 */
export const MAX_DISMISS_TAIL_MS = 10000;

/**
 * 按 atMs 升序返回时间轴的下标顺序（后端正常是已排序的，这里防御性重排）。
 * 畸形 atMs 统一按 0 处理并保持相对顺序（稳定排序）。永不抛。
 */
export function sortTimelineIndices(timeline: readonly TimelineBeat[] | undefined): number[] {
  if (!Array.isArray(timeline) || timeline.length === 0) return [];
  return timeline
    .map((beat, index) => ({
      index,
      at: Number.isFinite(Number(beat?.atMs)) ? Math.max(0, Number(beat.atMs)) : 0,
    }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at - b.at))
    .map((item) => item.index);
}
