/**
 * preempt-priority.test.ts — 状态优先级仲裁（调研项 5）。
 *
 * ## 为什么需要这条
 *
 * 旧实现一律 `replace`：一条普通的闲聊能把"高危错误"这类重要提示顶掉。
 *
 * 调研口径（clawd-on-desk 的 `STATE_PRIORITY`）：
 * `error 8 > notification 7 > sweeping 6 > attention 5 > carrying/juggling 4
 *  > working 3 > thinking 2 > idle 1 > sleeping 0`，
 * **新状态优先级低于 pending 状态时直接丢弃**。
 *
 * 我们协议里 `priority` 只有三档（low / normal / high），按同样口径实现。
 */

import { describe, expect, it } from 'vitest';
import { decidePreempt } from '../src/player/preempt';

const base = {
  hasActive: true,
  lockedUntil: 0,
  now: 1000,
  incomingPreempt: 'replace' as const,
};

describe('优先级仲裁', () => {
  it('同优先级仍按 replace 顶掉旧的（不改变原有语义）', () => {
    expect(decidePreempt({ ...base, currentPriority: 'normal', incomingPriority: 'normal' })).toBe('start-now');
  });

  it('新剧本优先级更低 ⇒ 丢弃（不打断正在演的）', () => {
    expect(decidePreempt({ ...base, currentPriority: 'high', incomingPriority: 'normal' })).toBe('drop');
    expect(decidePreempt({ ...base, currentPriority: 'high', incomingPriority: 'low' })).toBe('drop');
    expect(decidePreempt({ ...base, currentPriority: 'normal', incomingPriority: 'low' })).toBe('drop');
  });

  it('新剧本优先级更高 ⇒ 顶掉正在演的', () => {
    expect(decidePreempt({ ...base, currentPriority: 'normal', incomingPriority: 'high' })).toBe('start-now');
    expect(decidePreempt({ ...base, currentPriority: 'low', incomingPriority: 'normal' })).toBe('start-now');
  });

  it('没有正在演的剧本时一律立即开播（优先级不适用）', () => {
    expect(
      decidePreempt({ ...base, hasActive: false, currentPriority: 'high', incomingPriority: 'low' }),
    ).toBe('start-now');
  });

  it('显式 queue 仍然优先于优先级（排队是调用方的明确要求）', () => {
    expect(
      decidePreempt({
        ...base,
        incomingPreempt: 'queue',
        currentPriority: 'high',
        incomingPriority: 'low',
      }),
    ).toBe('queue');
  });

  it('缺省优先级按 normal 处理（不改变旧剧本的行为）', () => {
    expect(decidePreempt({ ...base })).toBe('start-now');
    expect(decidePreempt({ ...base, currentPriority: 'high' })).toBe('drop');
    expect(decidePreempt({ ...base, incomingPriority: 'low' })).toBe('drop');
  });

  it('当前拍不可打断时仍然等它播完（优先级仲裁不绕过锁）', () => {
    expect(
      decidePreempt({
        ...base,
        lockedUntil: 5000,
        now: 1000,
        currentPriority: 'low',
        incomingPriority: 'high',
      }),
    ).toBe('wait-current');
  });
});
