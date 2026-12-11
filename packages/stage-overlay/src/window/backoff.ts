/**
 * backoff.ts — WebSocket 重连退避（纯逻辑，可注入随机数单测）。
 *
 * 对齐 PROTOCOL §8.1 与 dsh 插件 bridge.ts 的口径：
 * 初始 500ms，指数翻倍，上限 15s，±20% 抖动（0.8 + random*0.4）。
 * 前端不做无限快速重连。
 */

export interface BackoffOptions {
  initialMs?: number;
  maxMs?: number;
  factor?: number;
  /** 抖动比例（默认 0.2，即 ±20%）。 */
  jitterRatio?: number;
  /** 可注入随机源（测试用固定值），默认 Math.random。 */
  random?: () => number;
}

export const DEFAULT_BACKOFF: Required<Omit<BackoffOptions, 'random'>> = Object.freeze({
  initialMs: 500,
  maxMs: 15_000,
  factor: 2,
  jitterRatio: 0.2,
});

/**
 * 计算第 attempt 次失败后的等待毫秒（attempt 从 0 开始）。
 * 先算无抖动指数值并封顶，再乘 [1-jitter, 1+jitter]。
 */
export function nextBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const initial = options.initialMs ?? DEFAULT_BACKOFF.initialMs;
  const max = options.maxMs ?? DEFAULT_BACKOFF.maxMs;
  const factor = options.factor ?? DEFAULT_BACKOFF.factor;
  const jitterRatio = options.jitterRatio ?? DEFAULT_BACKOFF.jitterRatio;
  const random = options.random ?? Math.random;

  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const exponential = Math.min(max, initial * factor ** safeAttempt);
  const rand = typeof random === 'function' ? random() : 0.5;
  const clampedRand = Math.min(1, Math.max(0, rand));
  const multiplier = 1 - jitterRatio + clampedRand * 2 * jitterRatio;
  return Math.max(0, Math.round(exponential * multiplier));
}

/** 连续失败计数 → 下一次等待；成功连接后应重置计数。 */
export class ReconnectBackoff {
  private attempts = 0;

  constructor(private readonly options: BackoffOptions = {}) {}

  /** 记录一次失败并返回本次应等待的毫秒数。 */
  fail(): number {
    const wait = nextBackoffMs(this.attempts, this.options);
    this.attempts += 1;
    return wait;
  }

  /** 连接成功后清零。 */
  reset(): void {
    this.attempts = 0;
  }

  get currentAttempts(): number {
    return this.attempts;
  }
}
