/**
 * cooldown.ts 测试：全部用注入假时钟，禁止真实等待。
 * 覆盖：group_debate 90 分钟、probe 全局 20 / 同类 45、DND 60、chatter 倍率、快照/重置。
 */

import { describe, expect, it } from 'vitest';
import { CHATTER_MULTIPLIER, createCooldownGate } from '../src/cooldown';
import { HOUR, MIN } from './fixtures/clock';

describe('cooldown 冷却阀门', () => {
  it('group_debate：90 分钟内第 2 次被拦，90 分钟整放行', () => {
    const gate = createCooldownGate();
    const t0 = 1_000_000;

    expect(gate.check('group_debate', 'x', t0)).toEqual({ allowed: true });
    gate.commit('group_debate', 'x', t0);

    const blocked = gate.check('group_debate', 'x', t0 + 89 * MIN);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.reason).toBe('cooldown_group_debate');

    // 边界：恰好 90 分钟（< 才拦）放行
    expect(gate.check('group_debate', 'x', t0 + 90 * MIN)).toEqual({ allowed: true });
  });

  it('probe：全局 20 分钟内任意同类/异类都被全局冷却拦', () => {
    const gate = createCooldownGate();
    const t0 = 2_000_000;
    gate.commit('probe', 'A', t0);

    // 19 分钟：换一个 eventKey 也被全局拦
    const globalBlock = gate.check('probe', 'B', t0 + 19 * MIN);
    expect(globalBlock.allowed).toBe(false);
    if (!globalBlock.allowed) expect(globalBlock.reason).toBe('cooldown_probe_global');

    // 20 分钟整：全局放行；B 从未提交过，同类冷却也放行
    expect(gate.check('probe', 'B', t0 + 20 * MIN)).toEqual({ allowed: true });
  });

  it('probe：同类事件 45 分钟内被同类冷却拦（全局 20 分钟已过）', () => {
    const gate = createCooldownGate();
    const t0 = 3_000_000;
    gate.commit('probe', 'A', t0);

    // 20 分钟后全局已过，但同类 45 分钟未到
    const kindBlock = gate.check('probe', 'A', t0 + 44 * MIN);
    expect(kindBlock.allowed).toBe(false);
    if (!kindBlock.allowed) expect(kindBlock.reason).toBe('cooldown_probe_kind');

    // 45 分钟整放行
    expect(gate.check('probe', 'A', t0 + 45 * MIN)).toEqual({ allowed: true });
  });

  it('probe：不同 eventKey 互不影响同类冷却，但共享全局冷却', () => {
    const gate = createCooldownGate();
    const t0 = 4_000_000;
    gate.commit('probe', 'A', t0);
    // 25 分钟：全局已过；B 是新 key，同类冷却不拦
    expect(gate.check('probe', 'B', t0 + 25 * MIN)).toEqual({ allowed: true });
    // A 自己仍在 45 分钟同类冷却内
    const aBlock = gate.check('probe', 'A', t0 + 25 * MIN);
    expect(aBlock.allowed).toBe(false);
    if (!aBlock.allowed) expect(aBlock.reason).toBe('cooldown_probe_kind');
  });

  it('PANIC_CLEAR 免打扰：60 分钟内全部被拦，60 分钟后恢复', () => {
    const gate = createCooldownGate();
    const t0 = 5_000_000;
    const until = gate.startDnd(t0);
    expect(until).toBe(t0 + 60 * MIN);
    expect(gate.isDnd(t0 + 59 * MIN)).toBe(true);
    expect(gate.isDnd(t0 + 60 * MIN)).toBe(false);

    for (const kind of ['group_debate', 'probe'] as const) {
      const v = gate.check(kind, 'k', t0 + 10 * MIN);
      expect(v.allowed).toBe(false);
      if (!v.allowed) expect(v.reason).toBe('dnd');
    }

    // 60 分钟后恢复（无历史提交，直接放行）
    expect(gate.check('group_debate', 'k', t0 + 60 * MIN)).toEqual({ allowed: true });
    expect(gate.check('probe', 'k', t0 + 60 * MIN)).toEqual({ allowed: true });
  });

  it('chatter 倍率：quiet×2 拉长冷却，lively×0.5 缩短冷却', () => {
    const quiet = createCooldownGate(undefined, () => 'quiet');
    const t0 = 6_000_000;
    quiet.commit('group_debate', 'x', t0);
    expect(quiet.check('group_debate', 'x', t0 + 179 * MIN).allowed).toBe(false);
    expect(quiet.check('group_debate', 'x', t0 + 180 * MIN).allowed).toBe(true);

    const lively = createCooldownGate(undefined, () => 'lively');
    lively.commit('group_debate', 'x', t0);
    // 90min * 0.5 = 45min
    expect(lively.check('group_debate', 'x', t0 + 44 * MIN).allowed).toBe(false);
    expect(lively.check('group_debate', 'x', t0 + 45 * MIN).allowed).toBe(true);

    // probe 全局也吃倍率：quiet 下 20→40 分钟
    const quietProbe = createCooldownGate(undefined, () => 'quiet');
    quietProbe.commit('probe', 'A', t0);
    expect(quietProbe.check('probe', 'B', t0 + 39 * MIN).allowed).toBe(false);
    expect(quietProbe.check('probe', 'B', t0 + 40 * MIN).allowed).toBe(true);

    // 倍率表本身符合契约
    expect(CHATTER_MULTIPLIER).toEqual({ quiet: 2, balanced: 1, lively: 0.5 });
  });

  it('snapshot 返回深拷贝状态，reset 清空全部冷却', () => {
    const gate = createCooldownGate();
    const t0 = 7_000_000;
    gate.commit('group_debate', 'x', t0);
    gate.commit('probe', 'A', t0 + 1000);
    gate.startDnd(t0 + 2000);

    const snap = gate.snapshot();
    expect(snap.lastGroupDebateAt).toBe(t0);
    expect(snap.lastProbeAt).toBe(t0 + 1000);
    expect(snap.lastProbeByKindAt.A).toBe(t0 + 1000);
    expect(snap.dndUntil).toBe(t0 + 2000 + 60 * MIN);

    // 改快照不影响内部状态
    snap.lastProbeByKindAt.A = 999;
    expect(gate.snapshot().lastProbeByKindAt.A).toBe(t0 + 1000);

    gate.reset();
    const after = gate.snapshot();
    expect(after.dndUntil).toBe(0);
    expect(after.lastGroupDebateAt).toBeNull();
    expect(after.lastProbeAt).toBeNull();
    expect(after.lastProbeByKindAt).toEqual({});
    expect(gate.check('group_debate', 'x', t0 + 100)).toEqual({ allowed: true });
  });

  it('自定义 config 可覆盖默认数值（不影响默认常量）', () => {
    const gate = createCooldownGate({ groupDebateMs: 10 * MIN, dndMs: 5 * MIN });
    const t0 = 8_000_000;
    gate.commit('group_debate', 'x', t0);
    expect(gate.check('group_debate', 'x', t0 + 9 * MIN).allowed).toBe(false);
    expect(gate.check('group_debate', 'x', t0 + 10 * MIN).allowed).toBe(true);
    expect(gate.startDnd(t0)).toBe(t0 + 5 * MIN);
    expect(HOUR).toBe(60 * MIN);
  });
});
