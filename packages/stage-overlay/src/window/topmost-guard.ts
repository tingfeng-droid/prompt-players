/**
 * topmost-guard.ts — 置顶守卫状态机（纯逻辑，不 import Tauri）。
 *
 * 契约 §5.4：置顶被系统降级（全屏应用、其他置顶窗、系统策略）后要有定时补置顶的守卫。
 * glue 每 GUARD_TICK_MS 读一次 isAlwaysOnTop()，把观测结果喂进来，再按 shouldReassert
 * 决定是否调用 setAlwaysOnTop(true)。用户在托盘关掉 alwaysOnTop 后必须彻底停止补置顶。
 */

export type TopmostMode =
  | 'disabled' // 设置 alwaysOnTop=false，永不补置顶
  | 'desired' // 期望置顶，尚未确认
  | 'confirmed' // 最近一次观测到系统确实置顶
  | 'demoted'; // 期望置顶但观测到未置顶（被降级）

export interface TopmostGuardState {
  mode: TopmostMode;
  desired: boolean;
  /** 最近一次成功调用 setAlwaysOnTop(true) 的时间戳（ms）。 */
  lastAssertAt: number | null;
  /** 最近一次「确认系统确实置顶」的时间戳（观测为 true 或主动 assert 成功）。 */
  lastConfirmedAt: number | null;
  /** 最近一次 isAlwaysOnTop() 观测值。 */
  lastObservedOnTop: boolean | null;
  /** 连续被降级次数（用于日志/退避，不改变行为）。 */
  consecutiveDemotions: number;
}

export type TopmostGuardEvent =
  | { type: 'settings'; alwaysOnTop: boolean; now: number }
  | { type: 'observed'; isOnTop: boolean; now: number }
  | { type: 'asserted'; ok: boolean; now: number }
  | { type: 'tick'; now: number };

export const GUARD_TICK_MS = 2_000;
/** 即使观测为 true，也每隔这么久主动补一次，兜底「getter 没反映出来的降级」。 */
export const GUARD_REASSERT_MS = 10_000;

export function initTopmostGuard(alwaysOnTop: boolean): TopmostGuardState {
  return {
    mode: alwaysOnTop ? 'desired' : 'disabled',
    desired: alwaysOnTop,
    lastAssertAt: null,
    lastConfirmedAt: null,
    lastObservedOnTop: null,
    consecutiveDemotions: 0,
  };
}

export function reduceTopmostGuard(
  state: TopmostGuardState,
  event: TopmostGuardEvent,
): TopmostGuardState {
  switch (event.type) {
    case 'settings': {
      if (!event.alwaysOnTop) {
        return { ...state, mode: 'disabled', desired: false, consecutiveDemotions: 0 };
      }
      // 重新打开：回到 desired，等待下一次 tick 立即补。
      return { ...state, mode: 'desired', desired: true, consecutiveDemotions: 0 };
    }

    case 'observed': {
      if (!state.desired) return { ...state, mode: 'disabled' };
      if (event.isOnTop) {
        return {
          ...state,
          mode: 'confirmed',
          lastObservedOnTop: true,
          // 观测到系统已置顶，也算一次「最近确认」，避免刚确认就重复 IPC。
          lastConfirmedAt: event.now,
          consecutiveDemotions: 0,
        };
      }
      return {
        ...state,
        mode: 'demoted',
        lastObservedOnTop: false,
        consecutiveDemotions: state.consecutiveDemotions + 1,
      };
    }

    case 'asserted': {
      if (!state.desired) return state;
      if (event.ok) {
        return {
          ...state,
          mode: 'confirmed',
          lastAssertAt: event.now,
          lastConfirmedAt: event.now,
          lastObservedOnTop: true,
          consecutiveDemotions: 0,
        };
      }
      return { ...state, mode: 'demoted' };
    }

    case 'tick':
    default:
      return state;
  }
}

/**
 * 是否应当现在补置顶。
 * - alwaysOnTop=false：永不；
 * - 观测到被降级（demoted / lastObservedOnTop=false）：立即补；
 * - 从未确认也从未 assert（无任何时间锚点）：立即补；
 * - 距「上次主动 assert 或上次观测确认」超过 GUARD_REASSERT_MS：周期兜底补；
 * - 其余（已确认且未到周期）：不补，避免无意义 IPC。
 *
 * 时间锚点优先用主动 assert 时间；若只观测到 getter=true（没发过 set），
 * 则用观测确认时间，避免刚确认就重复 IPC，同时保留周期兜底。
 */
export function shouldReassert(
  state: TopmostGuardState,
  now: number,
  reassertIntervalMs: number = GUARD_REASSERT_MS,
): boolean {
  if (!state.desired || state.mode === 'disabled') return false;
  if (state.mode === 'demoted' || state.lastObservedOnTop === false) return true;
  const anchor = state.lastAssertAt ?? state.lastConfirmedAt;
  if (anchor === null) return true;
  return now - anchor >= reassertIntervalMs;
}
