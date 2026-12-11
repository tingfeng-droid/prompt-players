import { randomUUID } from 'node:crypto';

/** 生成带前缀的唯一 ID（用于 scriptId / fact.id）。 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** 截断长文本，保留前 max 个字符并加省略号。 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/** 默认时钟：epoch 毫秒。测试里应注入假时钟。 */
export function nowMs(): number {
  return Date.now();
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
