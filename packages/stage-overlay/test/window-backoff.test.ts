/**
 * window-backoff.test.ts — 重连指数退避 + ±20% 抖动（确定性随机注入）。
 */

import { describe, expect, it } from 'vitest';
import { nextBackoffMs, ReconnectBackoff } from '../src/window/backoff';

describe('backoff', () => {
  it('随机=0.5（抖动系数 1.0）时按 500→1000→2000 指数增长', () => {
    const random = () => 0.5;
    expect(nextBackoffMs(0, { random })).toBe(500);
    expect(nextBackoffMs(1, { random })).toBe(1000);
    expect(nextBackoffMs(2, { random })).toBe(2000);
  });

  it('抖动边界：random=0 → ×0.8；random=1 → ×1.2', () => {
    expect(nextBackoffMs(0, { random: () => 0 })).toBe(400);
    expect(nextBackoffMs(0, { random: () => 1 })).toBe(600);
  });

  it('封顶 15000ms', () => {
    expect(nextBackoffMs(10, { random: () => 0.5 })).toBe(15000);
  });

  it('非法 attempt 按 0 处理，不产生负数', () => {
    expect(nextBackoffMs(-3, { random: () => 0.5 })).toBe(500);
    expect(nextBackoffMs(Number.NaN, { random: () => 0.5 })).toBe(500);
  });

  it('ReconnectBackoff 连续 fail 递增，reset 清零', () => {
    const b = new ReconnectBackoff({ random: () => 0.5 });
    expect(b.fail()).toBe(500);
    expect(b.fail()).toBe(1000);
    expect(b.currentAttempts).toBe(2);
    b.reset();
    expect(b.currentAttempts).toBe(0);
    expect(b.fail()).toBe(500);
  });
});
