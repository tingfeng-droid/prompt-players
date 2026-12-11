/**
 * edge-hide.ts — 贴边自动隐藏的状态机（纯逻辑，不 import Tauri）。
 *
 * 几何在 snap.ts；本模块只决定「现在该完全显示 / 滑出隐藏 / 等待唤回」。
 * glue 用 30ms 光标轮询的结果喂 cursor-enter/leave 事件，并据返回状态调用 setPosition。
 * 不做 Hide/Show：隐藏 = 滑到屏外只留 peek 条（契约 §5.3）。
 */

import type { SnapEdge } from './snap';

export type EdgeHidePhase = 'idle' | 'visible' | 'hidden';

export interface EdgeHideState {
  phase: EdgeHidePhase;
  edge: SnapEdge;
  /** 光标是否在 peek 热区上（hidden 态下用于唤回）。 */
  cursorOnPeek: boolean;
}

export type EdgeHideEvent =
  | { type: 'drag-start' }
  | { type: 'drag-end'; edge: SnapEdge }
  | { type: 'cursor-enter-window' }
  | { type: 'cursor-leave-window' }
  | { type: 'cursor-enter-peek' }
  | { type: 'cursor-leave-peek' }
  | { type: 'disable' }
  | { type: 'enable' };

export function initEdgeHide(): EdgeHideState {
  return { phase: 'idle', edge: 'none', cursorOnPeek: false };
}

export function reduceEdgeHide(state: EdgeHideState, event: EdgeHideEvent): EdgeHideState {
  switch (event.type) {
    case 'drag-start':
      // 用户正在拖，取消自动隐藏，避免拖动中被滑走。
      return { phase: 'idle', edge: 'none', cursorOnPeek: false };

    case 'drag-end':
      if (event.edge === 'none') return { ...state, phase: 'idle', edge: 'none' };
      return { phase: 'visible', edge: event.edge, cursorOnPeek: false };

    case 'enable':
      return { ...state, phase: 'idle' };

    case 'disable':
      return { phase: 'idle', edge: 'none', cursorOnPeek: false };

    case 'cursor-enter-window':
      // 光标进入窗口：若处于隐藏态则唤回；可见态保持。
      if (state.phase === 'hidden') return { ...state, phase: 'visible', cursorOnPeek: false };
      return { ...state, phase: 'visible' };

    case 'cursor-leave-window':
      // 光标离开窗口：贴边且开启自动隐藏时滑出。
      if (state.edge !== 'none') return { ...state, phase: 'hidden', cursorOnPeek: false };
      return state;

    case 'cursor-enter-peek':
      if (state.phase === 'hidden') return { ...state, phase: 'visible', cursorOnPeek: true };
      return { ...state, cursorOnPeek: true };

    case 'cursor-leave-peek':
      if (state.phase === 'hidden') return { ...state, cursorOnPeek: false };
      // 离开 peek 且窗口已不可见 → 继续隐藏。
      return { ...state, cursorOnPeek: false };

    default:
      return state;
  }
}

/** 是否应把窗口滑到隐藏位（屏外 peek）。 */
export function shouldSlideHidden(state: EdgeHideState): boolean {
  return state.phase === 'hidden';
}

/** 是否应把窗口放回完全可见位。 */
export function shouldSlideVisible(state: EdgeHideState): boolean {
  return state.phase === 'visible';
}
