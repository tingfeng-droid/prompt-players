/**
 * 序号、会话与环形缓冲测试（第二轮契约 §3.2/§3.3/§3.5）。
 * - seq 从 1 单调递增、进程内不清零；
 * - 缓冲默认上限 200，溢出丢最旧；
 * - after(fromSeq) 按 seq 升序、边界正确、跳号自然跳过；
 * - 重放不消耗新 seq；
 * - 退避纯函数 500ms 起步 / 15s 上限 / ±20% 抖动。
 */

import { describe, expect, it } from 'vitest';
import {
  computeBackoffMs,
  FactRingBuffer,
  INITIAL_BACKOFF_MS,
  MAX_BACKOFF_MS,
  SeqAssigner,
  DEFAULT_BUFFER_CAPACITY,
} from '../src/backfill.js';
import type { FactEventMessage } from '@dsh-stage/protocol';

function makeEntry(seq: number): { seq: number; message: FactEventMessage } {
  return {
    seq,
    message: {
      type: 'FACT_EVENT',
      seq,
      bridgeSessionId: 'sess-1',
      fact: {
        id: `f-${seq}`,
        ts: 1_700_000_000_000 + seq,
        source: 'dsh',
        kind: 'TASK_STARTED',
        hazard: 'none',
        summary: `fact ${seq}`,
        fields: { agentRole: 'main' },
      },
    },
  };
}

describe('SeqAssigner', () => {
  it('seq 从 1 开始单调递增，lastSeq 同步', () => {
    const assigner = new SeqAssigner('sess-x');
    expect(assigner.sessionId).toBe('sess-x');
    expect(assigner.lastSeq).toBe(0);
    expect(assigner.assign()).toBe(1);
    expect(assigner.assign()).toBe(2);
    expect(assigner.assign()).toBe(3);
    expect(assigner.lastSeq).toBe(3);
    // 进程内不清零：继续递增
    expect(assigner.assign()).toBe(4);
  });

  it('sessionId 为空直接抛错（不允许无会话序号）', () => {
    expect(() => new SeqAssigner('')).toThrow();
  });
});

describe('FactRingBuffer', () => {
  it('默认容量是 200', () => {
    expect(DEFAULT_BUFFER_CAPACITY).toBe(200);
    const buffer = new FactRingBuffer();
    expect(buffer.size).toBe(0);
  });

  it('超过 200 条丢最旧：保留 seq 6..205', () => {
    const buffer = new FactRingBuffer(200);
    for (let seq = 1; seq <= 205; seq += 1) buffer.add(makeEntry(seq));
    expect(buffer.size).toBe(200);
    expect(buffer.maxSeq).toBe(205);
    const all = buffer.after(0).map((e) => e.seq);
    expect(all[0]).toBe(6);
    expect(all[all.length - 1]).toBe(205);
    expect(all).toEqual(Array.from({ length: 200 }, (_, i) => i + 6));
  });

  it('小容量下溢出丢最旧，重放允许跳号', () => {
    const buffer = new FactRingBuffer(3);
    for (let seq = 1; seq <= 5; seq += 1) buffer.add(makeEntry(seq));
    expect(buffer.size).toBe(3);
    expect(buffer.after(0).map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it('after(fromSeq) 只返回 seq > fromSeq，且按升序', () => {
    const buffer = new FactRingBuffer(10);
    for (let seq = 1; seq <= 5; seq += 1) buffer.add(makeEntry(seq));

    expect(buffer.after(0).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(buffer.after(2).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(buffer.after(4).map((e) => e.seq)).toEqual([5]);
    // 边界：fromSeq 等于最大 seq → 空
    expect(buffer.after(5)).toEqual([]);
    // fromSeq 超过最大 seq → 空
    expect(buffer.after(99)).toEqual([]);
  });

  it('缓冲被溢出截断后，after 自然跳过已丢弃 seq（不报错）', () => {
    const buffer = new FactRingBuffer(3);
    for (let seq = 1; seq <= 6; seq += 1) buffer.add(makeEntry(seq));
    // 1..3 已丢，fromSeq=0 时只回放 4..6，中间 1..3 形成跳号
    expect(buffer.after(0).map((e) => e.seq)).toEqual([4, 5, 6]);
    // fromSeq=2：后端已收到 2，缺失 3（被丢），仍只回放缓冲里的 4..6
    expect(buffer.after(2).map((e) => e.seq)).toEqual([4, 5, 6]);
  });

  it('after 返回的是缓冲条目引用，重放不修改序号', () => {
    const assigner = new SeqAssigner('s');
    const buffer = new FactRingBuffer(10);
    for (let i = 0; i < 3; i += 1) {
      const seq = assigner.assign();
      buffer.add(makeEntry(seq));
    }
    const before = assigner.lastSeq;
    const replay = buffer.after(0);
    expect(replay.map((e) => e.seq)).toEqual([1, 2, 3]);
    // 重放不消耗新 seq
    expect(assigner.lastSeq).toBe(before);
    expect(assigner.assign()).toBe(4);
  });

  it('非法容量抛错', () => {
    expect(() => new FactRingBuffer(0)).toThrow();
    expect(() => new FactRingBuffer(-1)).toThrow();
    expect(() => new FactRingBuffer(1.5)).toThrow();
  });
});

describe('computeBackoffMs（500ms 起步 / 15s 上限 / ±20% 抖动）', () => {
  it('首次重连（attempt=0）落在 [400,600]', () => {
    expect(computeBackoffMs(0, { rand: () => 0 })).toBe(400);
    expect(computeBackoffMs(0, { rand: () => 1 })).toBe(600);
    expect(computeBackoffMs(0, { rand: () => 0.5 })).toBe(500);
  });

  it('指数增长：attempt=1 落在 [800,1200]', () => {
    expect(computeBackoffMs(1, { rand: () => 0 })).toBe(800);
    expect(computeBackoffMs(1, { rand: () => 1 })).toBe(1200);
  });

  it('默认参数与契约常量一致', () => {
    expect(INITIAL_BACKOFF_MS).toBe(500);
    expect(MAX_BACKOFF_MS).toBe(15_000);
  });

  it('高 attempt 时最终等待绝不超过 15s（抖动后再钳制）', () => {
    for (let attempt = 0; attempt <= 20; attempt += 1) {
      for (const rand of [0, 0.25, 0.5, 0.75, 0.999]) {
        const ms = computeBackoffMs(attempt, { rand: () => rand });
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(15_000);
      }
    }
    // 上限附近：rand=1 也被钳到 15000，而不是 18000
    expect(computeBackoffMs(10, { rand: () => 1 })).toBe(15_000);
  });

  it('随机源缺省时返回合法正整数', () => {
    const ms = computeBackoffMs(3);
    expect(Number.isInteger(ms)).toBe(true);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(15_000);
  });
});
