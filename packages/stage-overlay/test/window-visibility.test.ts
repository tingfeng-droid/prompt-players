/**
 * window-visibility.test.ts — 透明度 0 + 穿透状态机（不 Hide/Show）。
 */

import { describe, expect, it } from 'vitest';
import { initVisibility, isCleared, reduceVisibility } from '../src/window/visibility';

describe('visibility', () => {
  it('初始空态：透明度 0 且整窗穿透', () => {
    const s = initVisibility();
    expect(s.phase).toBe('empty');
    expect(s.opacity).toBe(0);
    expect(s.ignoreCursorEvents).toBe(true);
    expect(isCleared(s)).toBe(true);
  });

  it('panic-clear 回到透明+穿透（不调用 hide）', () => {
    let s = reduceVisibility(initVisibility(), { type: 'script-presented' });
    expect(s.phase).toBe('active');
    expect(s.opacity).toBe(1);
    s = reduceVisibility(s, { type: 'panic-clear' });
    expect(s.phase).toBe('empty');
    expect(s.opacity).toBe(0);
    expect(s.ignoreCursorEvents).toBe(true);
  });

  it('active 态：悬停可交互元素放开穿透，离开恢复穿透', () => {
    let s = reduceVisibility(initVisibility(), { type: 'script-presented' });
    s = reduceVisibility(s, { type: 'hover', interactive: true });
    expect(s.ignoreCursorEvents).toBe(false);
    s = reduceVisibility(s, { type: 'hover', interactive: false });
    expect(s.ignoreCursorEvents).toBe(true);
  });

  it('empty 态即使悬停也保持穿透（清场后不挡下层）', () => {
    let s = reduceVisibility(initVisibility(), { type: 'panic-clear' });
    s = reduceVisibility(s, { type: 'hover', interactive: true });
    expect(s.ignoreCursorEvents).toBe(true);
  });

  it('set-opacity 被夹在 0..1', () => {
    expect(reduceVisibility(initVisibility(), { type: 'set-opacity', opacity: 2 }).opacity).toBe(1);
    expect(reduceVisibility(initVisibility(), { type: 'set-opacity', opacity: -1 }).opacity).toBe(0);
  });
});
