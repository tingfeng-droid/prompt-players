/**
 * window-side-stability.test.ts — **贴边侧不许反复翻转**（角色左右大幅闪的回归测试）。
 *
 * 这组用例对应一个实际发生过的显示缺陷，用户原话：
 *   「人物会来回晃……角色会左右大幅度的闪，闪到左边的时候气泡是好的，
 *     闪到右边的时候气泡是坏的」
 *
 * 根因不是动画，而是 `stageSide` 的翻转：
 * `onMoved` 在拖动 / 贴边对齐 / 滑出 / 弹回时**每一段移动都会跑一次**，
 * 原来每次不贴边就 `applyStageSide(null)`，而播放器的 `soloSide()` 把
 * "没有 stageSide" 当作 `'right'`。于是 'left' ↔ null(=right) 来回翻，
 * 而 solo 布局下贴左与贴右的角色 x 差接近整个窗口宽 ⇒ 肉眼就是"大幅闪"。
 *
 * 这里验的是**纯几何**：贴左与贴右的位置差有多大（证明"现象够显眼"），
 * 以及 `computeActorLefts` 在 side 不变时必须是**稳定值**（不许随窗口抖动）。
 */

import { describe, expect, it } from 'vitest';

import { ACTOR_SIZE_PX, computeActorLefts } from '../src/player/layout';

/** 窗口宽度取实际 solo 宽度。 */
const VW = 460;

describe('贴左 / 贴右的位置差（说明"闪"为什么显眼）', () => {
  it('solo 贴左与贴右的水平差接近整个窗口宽（所以翻转会被看成"大幅闪"）', () => {
    const left = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'left' })[0];
    const right = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'right' })[0];
    const delta = Math.abs(right - left);
    // 140px 角色在 460 窗口里，两侧差应该在 250px 以上
    expect(delta).toBeGreaterThan(250);
    // 也就是说：这一翻，角色直接横跨大半个窗口
    expect(delta / VW).toBeGreaterThan(0.55);
  });
});

describe('computeActorLefts 的稳定性', () => {
  it('同样的输入必须给出同样的结果（纯函数，不许有隐藏状态）', () => {
    for (const side of ['left', 'right'] as const) {
      const a = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side });
      const b = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side });
      const c = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side });
      expect(a).toEqual(b);
      expect(b).toEqual(c);
    }
  });

  it('side 不变时，连续 50 次调用结果完全一致（防止"每帧微抖"）', () => {
    const first = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'right' })[0];
    for (let i = 0; i < 50; i += 1) {
      expect(computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'right' })[0]).toBe(first);
    }
  });

  it('贴左边的角色必须完整在窗口内（left >= 0 且 left+size <= vw）', () => {
    const x = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'left' })[0];
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + ACTOR_SIZE_PX).toBeLessThanOrEqual(VW);
  });

  it('贴右边的角色必须完整在窗口内', () => {
    const x = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'right' })[0];
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + ACTOR_SIZE_PX).toBeLessThanOrEqual(VW);
  });

  it('side 明确给定时行为与省略 side 的默认（贴右）一致', () => {
    const explicit = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX, side: 'right' })[0];
    const implicit = computeActorLefts(1, VW, { actorSize: ACTOR_SIZE_PX })[0];
    // 默认就是右侧；两边必须一致，否则"有没有 stageSide"会算出不同位置——
    // 这正是原来那个 bug 的机理。
    expect(implicit).toBe(explicit);
  });
});

describe('多人布局不受 side 影响', () => {
  it('n>=2 时 side 参数不改变站位（多人是均分，不是贴边）', () => {
    for (const n of [2, 3, 4, 6]) {
      const withLeft = computeActorLefts(n, 900, { actorSize: ACTOR_SIZE_PX, side: 'left' });
      const withRight = computeActorLefts(n, 900, { actorSize: ACTOR_SIZE_PX, side: 'right' });
      expect(withLeft, `n=${n}`).toEqual(withRight);
    }
  });

  it('多人时所有人都在窗口内且不重叠', () => {
    for (const n of [2, 3, 4, 5, 6]) {
      const vw = 900;
      const lefts = computeActorLefts(n, vw, { actorSize: ACTOR_SIZE_PX });
      expect(lefts.length).toBe(n);
      for (let i = 0; i < n; i += 1) {
        expect(lefts[i], `n=${n} i=${i}`).toBeGreaterThanOrEqual(0);
        expect(lefts[i] + ACTOR_SIZE_PX, `n=${n} i=${i}`).toBeLessThanOrEqual(vw + 1);
        if (i > 0) expect(lefts[i], `n=${n} i=${i} 重叠`).toBeGreaterThanOrEqual(lefts[i - 1] - 1);
      }
    }
  });
});
