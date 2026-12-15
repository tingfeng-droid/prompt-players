/**
 * player-layout.test.ts — 舞台布局纯几何的回归测试。
 *
 * 这几个用例锁的是上一版最直观的毛病：单人常驻被塞进 6 等分槽位、
 * 飘在屏幕 41.7% 的位置。solo 必须贴右，group 才均分。
 */
import { describe, expect, it } from 'vitest';

import {
  ACTOR_SIZE_PX,
  computeActorLefts,
  orderBySlot,
  requiredStageWidth,
} from '../src/player/layout';

describe('computeActorLefts', () => {
  it('单人是常驻：贴窗口右侧，不套槽位', () => {
    const [left] = computeActorLefts(1, 460);
    expect(left).toBe(460 - ACTOR_SIZE_PX - 26);
    // 关键回归：绝不能是"6 等分里的第 2 列"
    expect(left).toBeGreaterThan(200);
  });

  it('多人均分：第一个贴左边距，最后一个贴右边距', () => {
    const width = 772;
    const lefts = computeActorLefts(6, width);
    expect(lefts).toHaveLength(6);
    expect(lefts[0]).toBe(26);
    expect(lefts[5]).toBeCloseTo(width - 26 - ACTOR_SIZE_PX, 5);
    // 相邻间距一致
    const gaps = lefts.slice(1).map((v, i) => v - lefts[i]);
    for (const gap of gaps) expect(gap).toBeCloseTo(gaps[0], 5);
  });

  it('两人也不会挤在一起', () => {
    const lefts = computeActorLefts(2, 460);
    expect(lefts[1] - lefts[0]).toBeGreaterThan(ACTOR_SIZE_PX);
  });

  it('非法输入返回空数组，不抛', () => {
    expect(computeActorLefts(0, 280)).toEqual([]);
    expect(computeActorLefts(-3, 280)).toEqual([]);
    expect(computeActorLefts(3, 0)).toEqual([]);
    expect(computeActorLefts(Number.NaN, Number.NaN)).toEqual([]);
  });

  it('宽度不够时允许挤压但不越界', () => {
    const lefts = computeActorLefts(6, 300);
    expect(lefts[0]).toBeGreaterThanOrEqual(0);
    for (const left of lefts) expect(left + ACTOR_SIZE_PX).toBeLessThanOrEqual(300 + 1);
  });
});

describe('requiredStageWidth', () => {
  it('单人给一个够放立绘加右边距的宽度', () => {
    expect(requiredStageWidth(1)).toBe(ACTOR_SIZE_PX + 26 + 26);
  });

  it('随人数线性增长', () => {
    const w2 = requiredStageWidth(2);
    const w4 = requiredStageWidth(4);
    expect(w4 - w2).toBe(ACTOR_SIZE_PX * 2);
  });
});

describe('orderBySlot', () => {
  it('按槽位升序，槽位相同保持原顺序', () => {
    const items = [
      { id: 'grok', slot: 6 },
      { id: 'claude', slot: 1 },
      { id: 'x', slot: null },
      { id: 'deepseek', slot: 2 },
    ];
    expect(orderBySlot(items).map((i) => i.id)).toEqual(['claude', 'deepseek', 'grok', 'x']);
  });

  it('空数组不抛', () => {
    expect(orderBySlot([])).toEqual([]);
  });
});
