/**
 * visibility.ts — 舞台可见性/穿透状态机（纯逻辑，不 import Tauri）。
 *
 * 契约 §5.3：不要反复 Hide/Show。清场/空态用「透明度 0 + 整窗穿透」实现，
 * 窗口始终存活，新剧本到达时恢复透明度与交互。
 *
 * 两个正交维度：
 * - opacity：视觉透明度（0 = 看不见但窗口还在）；
 * - ignoreCursorEvents：是否整窗点击穿透（由 hit-test 轮询动态切换）。
 */

export type VisibilityPhase = 'empty' | 'active';

export interface VisibilityState {
  phase: VisibilityPhase;
  opacity: number;
  ignoreCursorEvents: boolean;
  /** 最近一次变更原因，便于日志/提示。 */
  reason: string;
}

export type VisibilityEvent =
  | { type: 'panic-clear' }
  | { type: 'script-presented' }
  | { type: 'hover'; interactive: boolean }
  | { type: 'set-opacity'; opacity: number };

export function initVisibility(): VisibilityState {
  // 启动即空态：透明 + 穿透，等第一条剧本。
  return { phase: 'empty', opacity: 0, ignoreCursorEvents: true, reason: 'init' };
}

export function reduceVisibility(state: VisibilityState, event: VisibilityEvent): VisibilityState {
  switch (event.type) {
    case 'panic-clear':
      // 本地清场：透明度 0 + 穿透；绝不调用 win.hide()。
      return { phase: 'empty', opacity: 0, ignoreCursorEvents: true, reason: 'panic-clear' };

    case 'script-presented':
      // 新剧本到达：恢复不透明；初始仍穿透，等光标轮询命中角色再放开。
      return { phase: 'active', opacity: 1, ignoreCursorEvents: true, reason: 'script-presented' };

    case 'hover': {
      if (state.phase === 'empty') {
        // 空态（已清场）即使光标在窗口上也保持穿透，避免挡住下层。
        return { ...state, ignoreCursorEvents: true };
      }
      return { ...state, ignoreCursorEvents: !event.interactive };
    }

    case 'set-opacity': {
      const opacity = Math.min(1, Math.max(0, event.opacity));
      return { ...state, opacity };
    }

    default:
      return state;
  }
}

/** 清场后是否应保持「透明 + 穿透」。 */
export function isCleared(state: VisibilityState): boolean {
  return state.phase === 'empty';
}
