/**
 * 测试用假时钟：禁止真实等待，所有冷却/去重/DND 都靠 advance 推进。
 */
export interface FakeClock {
  now: () => number;
  advance: (ms: number) => number;
  set: (t: number) => void;
  value: number;
}

export function fakeClock(start = 1_000_000): FakeClock {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
      return t;
    },
    set(v: number) {
      t = v;
    },
    get value() {
      return t;
    },
  };
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
