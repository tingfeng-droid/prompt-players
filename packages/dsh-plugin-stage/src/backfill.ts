/**
 * 事件序号、会话与断线回填缓冲（第二轮契约 ROUND2-CONTRACT §3 任务二+三）。
 *
 * - SeqAssigner：bridgeSessionId 每次插件启动新生成（uuid，见 util.newBridgeSessionId）；
 *   seq 从 1 开始单调递增，进程内不清零；重放复用旧 seq，绝不消耗新序号。
 * - FactRingBuffer：内存环形缓冲，只保留最近 DEFAULT_BUFFER_CAPACITY（200）条已入桥接层的事实
 *   （含 seq 与完整 FACT_EVENT 信封）；溢出丢最旧。重放时按 seq 升序取 seq > fromSeq 的条目，
 *   被溢出丢弃的 seq 自然跳过（后端允许跳号，只记 warn）。
 * - computeBackoffMs：指数退避纯函数（500ms 起步、上限 15s、±20% 抖动），便于单测。
 */

import type { FactEventMessage } from '@dsh-stage/protocol';

/** 环形缓冲上限：最近 200 条事实（冻结契约 §3.3）。 */
export const DEFAULT_BUFFER_CAPACITY = 200;

/** 退避参数（冻结契约 §3.4）。 */
export const INITIAL_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 15_000;
/** 抖动区间：±20%（rand=0 → 0.8 倍，rand→1 → 1.2 倍）。 */
export const JITTER_MIN_FACTOR = 0.8;
export const JITTER_MAX_FACTOR = 1.2;

export interface BufferedFact {
  seq: number;
  /** 已带 seq / bridgeSessionId 的完整出站信封；重放时原样发送。 */
  message: FactEventMessage;
}

/**
 * 单调序号分配器。一个 WsBridge（= 一次插件启动）持有一个实例，跨重连不重置。
 */
export class SeqAssigner {
  private nextSeq = 1;

  constructor(readonly sessionId: string) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new Error('bridgeSessionId 必须是非空字符串');
    }
  }

  /** 分配下一个 seq（从 1 开始）。 */
  assign(): number {
    const current = this.nextSeq;
    this.nextSeq += 1;
    return current;
  }

  /** 已分配的最大 seq（尚未分配时为 0），用于 BRIDGE_HELLO.lastSeq。 */
  get lastSeq(): number {
    return this.nextSeq - 1;
  }
}

/**
 * 最近 N 条事实的环形缓冲。
 * 入队顺序即 seq 升序（单线程 + SeqAssigner 单调），after() 仍显式排序以保证重放顺序。
 */
export class FactRingBuffer {
  private items: BufferedFact[] = [];

  constructor(private readonly capacity: number = DEFAULT_BUFFER_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error('buffer capacity 必须是正整数');
    }
  }

  /** 追加一条；超过容量时丢弃最旧条目。 */
  add(entry: BufferedFact): void {
    this.items.push(entry);
    if (this.items.length > this.capacity) {
      this.items.splice(0, this.items.length - this.capacity);
    }
  }

  /**
   * 返回 seq > fromSeq 的条目，按 seq 升序。
   * 被溢出丢弃的旧 seq 不在缓冲里，调用方据此自然跳号（后端容忍跳号）。
   */
  after(fromSeq: number): BufferedFact[] {
    return this.items
      .filter((entry) => entry.seq > fromSeq)
      .sort((a, b) => a.seq - b.seq);
  }

  /** 当前缓冲条数。 */
  get size(): number {
    return this.items.length;
  }

  /** 缓冲内最大 seq（空缓冲为 0）。 */
  get maxSeq(): number {
    return this.items.length === 0 ? 0 : this.items[this.items.length - 1].seq;
  }

  clear(): void {
    this.items = [];
  }
}

export interface BackoffOptions {
  initialMs?: number;
  maxMs?: number;
  /** 注入随机源（测试用）；缺省 Math.random。 */
  rand?: () => number;
}

/**
 * 计算第 attempt 次重连前的等待毫秒：
 * exponential = min(initial * 2^attempt, max)，再乘 [0.8, 1.2) 抖动，
 * 最终结果再次钳制到 max（保证实际等待绝不超过上限 15s）。
 * attempt 从 0 开始（首次重连 500ms 起步）。
 */
export function computeBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const initial = options.initialMs ?? INITIAL_BACKOFF_MS;
  const max = options.maxMs ?? MAX_BACKOFF_MS;
  const rand = options.rand ?? Math.random;
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const exponential = Math.min(initial * 2 ** safeAttempt, max);
  const random = Math.min(0.999999, Math.max(0, rand()));
  const factor = JITTER_MIN_FACTOR + random * (JITTER_MAX_FACTOR - JITTER_MIN_FACTOR);
  const jittered = exponential * factor;
  return Math.round(Math.min(max, jittered));
}
