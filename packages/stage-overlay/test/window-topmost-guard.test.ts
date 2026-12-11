/**
 * window-topmost-guard.test.ts — 置顶守卫状态机与补置顶决策。
 */

import { describe, expect, it } from 'vitest';
import {
  GUARD_REASSERT_MS,
  initTopmostGuard,
  reduceTopmostGuard,
  shouldReassert,
} from '../src/window/topmost-guard';

describe('topmost-guard', () => {
  it('alwaysOnTop=false 初始即 disabled，永不补置顶', () => {
    const s = initTopmostGuard(false);
    expect(s.mode).toBe('disabled');
    expect(shouldReassert(s, 1000)).toBe(false);
    const after = reduceTopmostGuard(s, { type: 'observed', isOnTop: false, now: 1000 });
    expect(after.mode).toBe('disabled');
    expect(shouldReassert(after, 2000)).toBe(false);
  });

  it('开启后初始 desired，尚未 assert 时应立即补', () => {
    const s = initTopmostGuard(true);
    expect(s.mode).toBe('desired');
    expect(shouldReassert(s, 1000)).toBe(true);
  });

  it('观测到置顶 → confirmed，周期内不重复补', () => {
    let s = initTopmostGuard(true);
    s = reduceTopmostGuard(s, { type: 'observed', isOnTop: true, now: 1000 });
    expect(s.mode).toBe('confirmed');
    expect(shouldReassert(s, 1500)).toBe(false);
  });

  it('观测到被降级 → demoted，立即补并累计次数', () => {
    let s = initTopmostGuard(true);
    s = reduceTopmostGuard(s, { type: 'observed', isOnTop: true, now: 1000 });
    s = reduceTopmostGuard(s, { type: 'observed', isOnTop: false, now: 2000 });
    expect(s.mode).toBe('demoted');
    expect(s.consecutiveDemotions).toBe(1);
    expect(shouldReassert(s, 2000)).toBe(true);
  });

  it('asserted 成功记录时间戳；超过周期兜底再补', () => {
    let s = initTopmostGuard(true);
    s = reduceTopmostGuard(s, { type: 'asserted', ok: true, now: 5000 });
    expect(s.lastAssertAt).toBe(5000);
    expect(shouldReassert(s, 5000 + GUARD_REASSERT_MS - 1)).toBe(false);
    expect(shouldReassert(s, 5000 + GUARD_REASSERT_MS)).toBe(true);
  });

  it('运行中关闭 alwaysOnTop 立即停止守卫', () => {
    let s = initTopmostGuard(true);
    s = reduceTopmostGuard(s, { type: 'observed', isOnTop: false, now: 1000 });
    expect(shouldReassert(s, 1000)).toBe(true);
    s = reduceTopmostGuard(s, { type: 'settings', alwaysOnTop: false, now: 1100 });
    expect(s.mode).toBe('disabled');
    expect(shouldReassert(s, 9999)).toBe(false);
  });

  it('重新打开 alwaysOnTop 回到 desired', () => {
    let s = initTopmostGuard(false);
    s = reduceTopmostGuard(s, { type: 'settings', alwaysOnTop: true, now: 100 });
    expect(s.mode).toBe('desired');
    expect(shouldReassert(s, 100)).toBe(true);
  });
});
