/**
 * window-edge-hide.test.ts — 贴边自动隐藏状态机。
 */

import { describe, expect, it } from 'vitest';
import {
  initEdgeHide,
  reduceEdgeHide,
  shouldSlideHidden,
  shouldSlideVisible,
} from '../src/window/edge-hide';

describe('edge-hide 状态机', () => {
  it('初始 idle；drag-end 贴边进入 visible', () => {
    let s = initEdgeHide();
    expect(s.phase).toBe('idle');
    s = reduceEdgeHide(s, { type: 'drag-end', edge: 'left' });
    expect(s.phase).toBe('visible');
    expect(s.edge).toBe('left');
    expect(shouldSlideVisible(s)).toBe(true);
  });

  it('visible 后光标离开窗口 → hidden；光标进入 peek → 唤回 visible', () => {
    let s = reduceEdgeHide(initEdgeHide(), { type: 'drag-end', edge: 'right' });
    s = reduceEdgeHide(s, { type: 'cursor-leave-window' });
    expect(s.phase).toBe('hidden');
    expect(shouldSlideHidden(s)).toBe(true);

    s = reduceEdgeHide(s, { type: 'cursor-enter-peek' });
    expect(s.phase).toBe('visible');
    expect(shouldSlideHidden(s)).toBe(false);
  });

  it('hidden 态光标进入窗口也唤回', () => {
    let s = reduceEdgeHide(initEdgeHide(), { type: 'drag-end', edge: 'left' });
    s = reduceEdgeHide(s, { type: 'cursor-leave-window' });
    s = reduceEdgeHide(s, { type: 'cursor-enter-window' });
    expect(s.phase).toBe('visible');
  });

  it('拖动开始取消隐藏，避免拖动中被滑走', () => {
    let s = reduceEdgeHide(initEdgeHide(), { type: 'drag-end', edge: 'left' });
    s = reduceEdgeHide(s, { type: 'cursor-leave-window' });
    s = reduceEdgeHide(s, { type: 'drag-start' });
    expect(s.phase).toBe('idle');
    expect(s.edge).toBe('none');
  });

  it('disable 后回到 idle，不再自动隐藏', () => {
    let s = reduceEdgeHide(initEdgeHide(), { type: 'drag-end', edge: 'left' });
    s = reduceEdgeHide(s, { type: 'disable' });
    expect(s.phase).toBe('idle');
    expect(shouldSlideHidden(s)).toBe(false);
  });

  it('未贴边（edge=none）光标离开不进入 hidden', () => {
    const s = reduceEdgeHide(initEdgeHide(), { type: 'cursor-leave-window' });
    expect(s.phase).toBe('idle');
  });
});
