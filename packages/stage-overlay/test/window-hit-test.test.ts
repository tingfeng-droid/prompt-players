/**
 * window-hit-test.test.ts — 命中矩形判定、elementFromPoint 分类、穿透决策。
 */

import { describe, expect, it } from 'vitest';
import {
  classifyElement,
  decideIgnoreCursorEvents,
  hitTestRects,
  isInteractiveKind,
  pointInRect,
  resolveHit,
} from '../src/window/hit-test';
import type { HitNodeLike, HitTarget } from '../src/window/types';

function nodeWithDataset(dataset: Record<string, string>, closestResult?: HitNodeLike | null): HitNodeLike {
  const self: HitNodeLike = {
    dataset,
    closest: () => closestResult ?? self,
  };
  return self;
}

describe('hit-test 矩形', () => {
  const rect = { x: 10, y: 20, width: 100, height: 80 };

  it('边界包含（含右下角）', () => {
    expect(pointInRect({ x: 10, y: 20 }, rect)).toBe(true);
    expect(pointInRect({ x: 110, y: 100 }, rect)).toBe(true);
    expect(pointInRect({ x: 111, y: 100 }, rect)).toBe(false);
    expect(pointInRect({ x: 10, y: 19 }, rect)).toBe(false);
  });

  it('多目标重叠时取优先级高者；同优先级后者胜', () => {
    const targets: HitTarget[] = [
      { id: 'a', kind: 'actor', rect, priority: 1 },
      { id: 'b', kind: 'bubble', rect, priority: 2 },
      { id: 'c', kind: 'panel', rect, priority: 2 },
    ];
    expect(hitTestRects({ x: 50, y: 50 }, targets)?.id).toBe('c');
    expect(hitTestRects({ x: 999, y: 999 }, targets)).toBeNull();
  });
});

describe('hit-test DOM 分类', () => {
  it('从 data-stage-hit 读取 actor/slot（slot 非法值被丢弃）', () => {
    const node = nodeWithDataset({
      stageHit: 'actor',
      actor: 'grok',
      slot: '6',
      targetId: 'grok-1',
    });
    const classified = classifyElement(node);
    expect(classified).toEqual({ kind: 'actor', id: 'grok-1', actor: 'grok', slot: 6 });
  });

  it('slot 越界（7）不采用，actor 非法不采用', () => {
    const node = nodeWithDataset({ stageHit: 'actor', actor: 'nobody', slot: '9' });
    const classified = classifyElement(node);
    expect(classified?.actor).toBeNull();
    expect(classified?.slot).toBeNull();
  });

  it('closest 祖先上的标记也能识别（子元素 img 命中）', () => {
    const ancestor: HitNodeLike = {
      dataset: { stageHit: 'bubble', targetId: 'b1' },
      closest: () => ancestor,
    };
    const child: HitNodeLike = {
      dataset: {},
      closest: () => ancestor,
    };
    expect(classifyElement(child)?.kind).toBe('bubble');
  });

  it('无标记/未知标记返回 null（按透明处理，不误挡点击）', () => {
    expect(classifyElement(nodeWithDataset({}))).toBeNull();
    expect(classifyElement(nodeWithDataset({ stageHit: 'weird' }))).toBeNull();
    expect(classifyElement(null)).toBeNull();
  });
});

describe('hit-test resolveHit 与穿透决策', () => {
  it('DOM 标记优先于矩形', () => {
    const node = nodeWithDataset({ stageHit: 'actor', actor: 'claude', slot: '1' });
    const rects: HitTarget[] = [
      { id: 'rect', kind: 'actor', actor: 'deepseek', slot: 2, rect: { x: 0, y: 0, width: 999, height: 999 } },
    ];
    const hit = resolveHit({ x: 5, y: 5 }, node, rects);
    expect(hit.kind).toBe('actor');
    expect(hit.target?.actor).toBe('claude');
    expect(hit.target?.slot).toBe(1);
  });

  it('无 DOM 标记时回退到注册矩形', () => {
    const rects: HitTarget[] = [
      { id: 'btn', kind: 'quick-action', rect: { x: 0, y: 0, width: 40, height: 20 } },
    ];
    const hit = resolveHit({ x: 10, y: 10 }, null, rects);
    expect(hit.hit).toBe(true);
    expect(hit.kind).toBe('quick-action');
  });

  it('空白区域 hit=false 且应穿透', () => {
    const hit = resolveHit({ x: 500, y: 500 }, null, []);
    expect(hit.hit).toBe(false);
    expect(decideIgnoreCursorEvents(hit)).toBe(true);
    expect(decideIgnoreCursorEvents(null)).toBe(true);
  });

  it('角色/气泡/按钮/面板/控件不穿透，empty 穿透', () => {
    expect(isInteractiveKind('actor')).toBe(true);
    expect(isInteractiveKind('bubble')).toBe(true);
    expect(isInteractiveKind('quick-action')).toBe(true);
    expect(isInteractiveKind('panel')).toBe(true);
    expect(isInteractiveKind('chrome')).toBe(true);
    expect(isInteractiveKind('empty')).toBe(false);
    expect(decideIgnoreCursorEvents({ point: { x: 0, y: 0 }, hit: true, kind: 'actor', target: null, element: null })).toBe(false);
  });
});
