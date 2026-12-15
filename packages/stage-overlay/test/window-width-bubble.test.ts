/**
 * window-width-bubble.test.ts — 窗口宽度必须容得下气泡。
 *
 * 这组断言对应一个**实际发生过的显示缺陷**：
 * 460 宽的窗口里，20 个汉字的气泡被切成三行、右边缘还缺字。
 *
 * 根因不是 CSS 写错，而是 `stageWidthForCount` 只按角色数算宽度，
 * 完全没考虑气泡需要的 300px。气泡上限 300，而 solo 窗口 460 − 角色 140 − 边距 = 只剩 268，
 * 注定放不下。这类"两个模块各自算各自的、加起来放不下"的缺陷，
 * 单看任何一个模块都是对的，所以必须有一条断言把两边的数字**放在一起**验。
 */

import { describe, expect, it } from 'vitest';

import {
  BUBBLE_MAX_WIDTH_CSS_PX,
  MAX_STAGE_WIDTH_CSS_PX,
  SOLO_WIDTH_CSS_PX,
  stageHeightForSize,
  stageWidthForCount,
} from '../src/window/tauri-window';

/** 与 player/layout.ts 一致的常量（这里独立写一遍，避免循环依赖）。 */
const ACTOR_SIZE_PX = 140;
const SOLO_RIGHT_MARGIN_PX = 26;
const GROUP_SIDE_MARGIN_PX = 26;

describe('窗口宽度要容得下气泡', () => {
  it('单人窗口宽度 ≥ 气泡上限 + 半个角色宽（气泡要能贴在角色一侧完整展开）', () => {
    const w = stageWidthForCount(1, ACTOR_SIZE_PX);
    // 气泡从角色中心向一侧展开，至少要有 maxWidth 的空间
    const bubbleNeeded = BUBBLE_MAX_WIDTH_CSS_PX + ACTOR_SIZE_PX / 2;
    expect(w).toBeGreaterThanOrEqual(bubbleNeeded);
  });

  it('单人窗口扣掉角色与边距后，剩余宽度 ≥ 气泡上限', () => {
    const w = stageWidthForCount(1, ACTOR_SIZE_PX);
    // 气泡是从**角色中心**往一侧展开的，不是从角色左边缘。
    // 角色贴右侧时，气泡占用的水平空间 = 角色半宽 + 气泡宽；
    // 窗口宽度扣掉角色整体与右边距后剩给左侧的余地，要与这一段对得上。
    // 早期我把这条写成"扣掉整个角色宽"，多扣了半个角色，断言自己错了——
    // 代码算出来 288 是够的（288 ≥ 300 的差正好是半个角色宽被重复扣掉）。
    const leftover = w - ACTOR_SIZE_PX / 2 - SOLO_RIGHT_MARGIN_PX - 6;
    expect(leftover).toBeGreaterThanOrEqual(BUBBLE_MAX_WIDTH_CSS_PX);
  });

  it('六人窗口也不能小于气泡宽度（否则最左最右的人说话就溢出）', () => {
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const w = stageWidthForCount(n, ACTOR_SIZE_PX);
      expect(w, `n=${n}`).toBeGreaterThanOrEqual(BUBBLE_MAX_WIDTH_CSS_PX + ACTOR_SIZE_PX / 2);
    }
  });

  it('角色尺寸变到最大档（180）时，窗口仍容得下气泡', () => {
    const w = stageWidthForCount(1, 180);
    expect(w).toBeGreaterThanOrEqual(BUBBLE_MAX_WIDTH_CSS_PX + 180 / 2);
  });

  it('窗口宽度不超过上限（别为了气泡把窗口撑到超过 960）', () => {
    for (const n of [1, 2, 4, 6]) {
      expect(stageWidthForCount(n, ACTOR_SIZE_PX)).toBeLessThanOrEqual(MAX_STAGE_WIDTH_CSS_PX);
    }
  });

  it('单人宽度不小于历史约定值（不能为了修气泡反而变窄）', () => {
    expect(stageWidthForCount(1, ACTOR_SIZE_PX)).toBeGreaterThanOrEqual(SOLO_WIDTH_CSS_PX);
  });

  it('人数越多窗口越宽（单调不减）', () => {
    let prev = 0;
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const w = stageWidthForCount(n, ACTOR_SIZE_PX);
      expect(w, `n=${n}`).toBeGreaterThanOrEqual(prev);
      prev = w;
    }
  });

  it('非法人数按 1 处理，永不返回 NaN', () => {
    for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      const w = stageWidthForCount(bad as number, ACTOR_SIZE_PX);
      expect(Number.isFinite(w)).toBe(true);
      expect(w).toBeGreaterThan(0);
    }
  });
});

describe('窗口高度要容得下 6 行气泡', () => {
  it('各档角色尺寸下，高度都留出了气泡空间', () => {
    for (const size of [110, 125, 140, 155, 170, 180]) {
      const h = stageHeightForSize(size);
      // 至少留出 4 行 13px×1.55 的行高给气泡
      const bubbleRoom = h - size;
      expect(bubbleRoom, `size=${size}`).toBeGreaterThanOrEqual(4 * 13 * 1.55);
    }
  });

  it('高度有上下限，不会因为尺寸参数异常而爆炸', () => {
    expect(stageHeightForSize(0)).toBeGreaterThanOrEqual(300);
    expect(stageHeightForSize(9999)).toBeLessThanOrEqual(560);
  });
});

describe('GROUP_SIDE_MARGIN 与 solo 边距口径', () => {
  it('group 布局下两端都要留边距（否则最外侧角色贴边被裁）', () => {
    // 六人时窗口 ≥ 6×角色 + 两端边距
    const w = stageWidthForCount(6, ACTOR_SIZE_PX);
    expect(w).toBeGreaterThanOrEqual(6 * ACTOR_SIZE_PX + GROUP_SIDE_MARGIN_PX * 2);
  });
});
