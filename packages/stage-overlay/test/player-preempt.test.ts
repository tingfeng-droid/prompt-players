/**
 * player-preempt.test.ts — 剧本抢占/排队/退场时序的回归测试。
 *
 * 这一层之前**一条测试都没有**，而它决定了"事件密集时会不会互相打断、
 * 高危红线拍能不能被打断、超时退场算多久"，属于最容易悄悄坏掉的地方。
 */
import { describe, expect, it } from 'vitest';

import type { PlayScriptMessage, TimelineBeat } from '@dsh-stage/protocol';

import {
  autoDismissDelayMs,
  beatLockUntil,
  decidePreempt,
  enqueueCapped,
  MAX_QUEUE,
  normalizePreempt,
  scriptEndMs,
  sortTimelineIndices,
} from '../src/player/preempt';

function beat(patch: Partial<TimelineBeat> = {}): TimelineBeat {
  return {
    atMs: 0,
    actor: 'claude',
    slot: 1,
    action: 'idle_saint',
    durationMs: 2000,
    ...patch,
  };
}

function script(patch: Partial<PlayScriptMessage> = {}): PlayScriptMessage {
  return {
    type: 'PLAY_SCRIPT',
    scriptId: 's1',
    mode: 'solo_idle',
    priority: 'normal',
    autoDismissMs: 5500,
    cast: ['claude'],
    timeline: [beat()],
    ...patch,
  };
}

describe('decidePreempt', () => {
  it('空闲时直接开播', () => {
    expect(
      decidePreempt({ hasActive: false, lockedUntil: 0, now: 1000, incomingPreempt: 'replace' }),
    ).toBe('start-now');
  });

  it('queue 一律排队', () => {
    expect(
      decidePreempt({ hasActive: true, lockedUntil: 9999, now: 1000, incomingPreempt: 'queue' }),
    ).toBe('queue');
  });

  it('replace 撞上不可打断的拍 → 等这一拍播完', () => {
    expect(
      decidePreempt({ hasActive: true, lockedUntil: 3000, now: 1000, incomingPreempt: 'replace' }),
    ).toBe('wait-current');
  });

  it('replace 撞上可打断的拍 → 立刻顶掉', () => {
    expect(
      decidePreempt({ hasActive: true, lockedUntil: 0, now: 1000, incomingPreempt: 'replace' }),
    ).toBe('start-now');
  });

  it('锁定时间已过 → 立刻顶掉', () => {
    expect(
      decidePreempt({ hasActive: true, lockedUntil: 900, now: 1000, incomingPreempt: 'replace' }),
    ).toBe('start-now');
  });
});

describe('enqueueCapped', () => {
  it('超过上限丢最旧的一条', () => {
    let queue: number[] = [];
    for (let i = 0; i < MAX_QUEUE + 2; i += 1) queue = enqueueCapped(queue, i);
    expect(queue).toHaveLength(MAX_QUEUE);
    expect(queue[queue.length - 1]).toBe(MAX_QUEUE + 1);
    // 最旧的 0、1 被丢掉了
    expect(queue).not.toContain(0);
    expect(queue).not.toContain(1);
  });

  it('不改原数组', () => {
    const origin: number[] = [1];
    const next = enqueueCapped(origin, 2);
    expect(origin).toEqual([1]);
    expect(next).toEqual([1, 2]);
  });
});

describe('normalizePreempt', () => {
  it('非法值按 replace', () => {
    expect(normalizePreempt(undefined)).toBe('replace');
    expect(normalizePreempt('whatever')).toBe('replace');
    expect(normalizePreempt('queue')).toBe('queue');
  });
});

describe('时间计算', () => {
  it('scriptEndMs 取 atMs+durationMs 的最大值', () => {
    expect(
      scriptEndMs(script({ timeline: [beat({ atMs: 0, durationMs: 1000 }), beat({ atMs: 800, durationMs: 900 })] })),
    ).toBe(1700);
  });

  it('空/畸形时间轴返回 0', () => {
    expect(scriptEndMs(script({ timeline: [] }))).toBe(0);
    expect(scriptEndMs(null)).toBe(0);
  });

  it('autoDismissDelayMs = 最后一拍结束 + 退场等待', () => {
    expect(autoDismissDelayMs(script({ timeline: [beat({ atMs: 1000, durationMs: 500 })] }), 5500)).toBe(7000);
  });

  it('autoDismissMs 非法时用默认值', () => {
    expect(autoDismissDelayMs(script({ autoDismissMs: 0, timeline: [beat({ atMs: 0, durationMs: 100 })] }), 5500)).toBe(5600);
  });

  it('不可打断的拍锁定到本拍结束', () => {
    expect(beatLockUntil(beat({ atMs: 200, durationMs: 800, interruptible: false }), 1000)).toBe(2000);
  });

  it('可打断的拍不锁', () => {
    expect(beatLockUntil(beat({ interruptible: true }), 1000)).toBe(0);
    expect(beatLockUntil(beat(), 1000)).toBe(0); // 缺省视为可打断
  });
});

describe('sortTimelineIndices', () => {
  it('按 atMs 升序返回下标', () => {
    const timeline = [beat({ atMs: 500 }), beat({ atMs: 0 }), beat({ atMs: 200 })];
    expect(sortTimelineIndices(timeline)).toEqual([1, 2, 0]);
  });

  it('atMs 相同保持原顺序（稳定）', () => {
    const timeline = [beat({ atMs: 100 }), beat({ atMs: 100 })];
    expect(sortTimelineIndices(timeline)).toEqual([0, 1]);
  });

  it('空数组不抛', () => {
    expect(sortTimelineIndices([])).toEqual([]);
    expect(sortTimelineIndices(undefined)).toEqual([]);
  });
});
