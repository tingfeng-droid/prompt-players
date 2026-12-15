/**
 * bubble-anchor.test.ts — 气泡必须**锚在角色身上**，而不是"居中后硬夹进窗口"。
 *
 * 这组断言对应一个实测过的显示缺陷（用户反馈"气泡左右互博 / 时好时坏"）：
 * 旧写法 `left = center - width/2` 再夹进 `[6, vw-width-6]`，
 * 在 460 宽窗口、角色贴右（中心 364）、气泡 300 宽时：
 * 居中要 214..514 ⇒ 右边超界 54px ⇒ 被夹到 154..454 ⇒ **气泡中心偏 60px**。
 * 而且这个偏移**随窗口宽度变**：窗口一变宽，同一个气泡就换位置。
 *
 * 现在的口径：朝窗口内侧生长，尾巴永远指着角色中心。
 * ⇒ 偏移是设计值，窗口变宽变窄时两者一起平移，相对关系不变。
 */

import { describe, expect, it } from 'vitest';

import {
  BUBBLE_MAX_WIDTH_CSS_PX,
  BUBBLE_OVERLAP_PX,
  computeBubbleAnchor,
} from '../src/player/layout';

/** 尾巴必须真的落在角色身上（气泡范围内），而不是悬在边角。 */
function tailPointsAtActor(anchor: ReturnType<typeof computeBubbleAnchor>, center: number): boolean {
  const tailAbs = anchor.left + anchor.tail;
  return Math.abs(tailAbs - center) <= 1;
}

describe('气泡锚定', () => {
  it('角色贴右时，气泡在角色左侧向左展开（朝窗口内侧）', () => {
    const vw = 460;
    const center = 364; // 460 - 140(角色) - 26(边距) + 70(半宽)
    const a = computeBubbleAnchor({ actorCenterX: center, viewportWidth: vw, bubbleWidth: 240 });
    expect(a.facing).toBe('left');
    expect(a.left + a.width).toBeLessThanOrEqual(vw - 6);
    expect(tailPointsAtActor(a, center)).toBe(true);
  });

  it('角色贴左时，气泡在角色右侧向右展开', () => {
    const vw = 460;
    const center = 96; // 26 + 70
    const a = computeBubbleAnchor({ actorCenterX: center, viewportWidth: vw, bubbleWidth: 240 });
    expect(a.facing).toBe('right');
    expect(a.left).toBeGreaterThanOrEqual(6);
    expect(tailPointsAtActor(a, center)).toBe(true);
  });

  it('★ 窗口变宽时，气泡与角色的相对偏移不变（这才是"不互博"的判据）', () => {
    const width = 240;
    // 同一侧（贴右）下，窗口从 460 变到 700，角色中心跟着变
    const offsets: number[] = [];
    for (const vw of [460, 520, 600, 700]) {
      const center = vw - 140 - 26 + 70;
      const a = computeBubbleAnchor({ actorCenterX: center, viewportWidth: vw, bubbleWidth: width });
      // 气泡左边缘相对角色中心的偏移
      offsets.push(center - a.left);
    }
    // 全部等于"气泡宽 - overlap"（朝左展开时）
    const expected = width - BUBBLE_OVERLAP_PX;
    for (const off of offsets) {
      expect(Math.abs(off - expected)).toBeLessThanOrEqual(1);
    }
  });

  it('气泡绝不越出窗口（无论窗口多窄）', () => {
    for (const vw of [120, 200, 300, 460, 960]) {
      for (const center of [10, vw / 2, vw - 10]) {
        const a = computeBubbleAnchor({ actorCenterX: center, viewportWidth: vw, bubbleWidth: 300 });
        expect(a.left, `vw=${vw} center=${center}`).toBeGreaterThanOrEqual(6);
        expect(a.left + a.width, `vw=${vw} center=${center}`).toBeLessThanOrEqual(vw - 6);
      }
    }
  });

  it('尾巴永远落在气泡自己范围内，且不贴圆角', () => {
    for (const vw of [300, 460, 700]) {
      for (const center of [40, vw / 2, vw - 40]) {
        const a = computeBubbleAnchor({ actorCenterX: center, viewportWidth: vw, bubbleWidth: 240 });
        expect(a.tail).toBeGreaterThanOrEqual(14);
        expect(a.tail).toBeLessThanOrEqual(a.width - 14);
      }
    }
  });

  it('非法输入不产生 NaN / 负宽度', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -100]) {
      const a = computeBubbleAnchor({
        actorCenterX: bad as number,
        viewportWidth: bad as number,
        bubbleWidth: bad as number,
      });
      expect(Number.isFinite(a.left)).toBe(true);
      expect(Number.isFinite(a.width)).toBe(true);
      expect(Number.isFinite(a.tail)).toBe(true);
      expect(a.width).toBeGreaterThan(0);
    }
  });

  it('★ 气泡宽度上限的唯一真源在 layout（两处口径必须一致）', () => {
    // ⚠️ 这条锁的是**曾经出过的一致性缺陷**：
    // `positionBubble` 写 240、`tauri-window.ts` 写 300 ⇒ 窗口按 300 留宽，
    // 气泡只用到 240，白多 60px；改一个不改另一个就复发。
    expect(BUBBLE_MAX_WIDTH_CSS_PX).toBe(240);
  });

  it('★ 窄窗口时气泡上限自动收窄（不会超出窗口）', () => {
    // ⚠️ 上限是 240 这个**固定值**，但窄窗口里它必须被收窄，
    // 否则气泡比窗口还宽 ⇒ 必然被裁（"长句被切成三行、右缘缺字"）。
    // 实际口径见 `positionBubble`：`maxW = max(120, min(240, vw - 16))`。
    for (const vw of [200, 300, 460]) {
      const maxW = Math.max(120, Math.min(BUBBLE_MAX_WIDTH_CSS_PX, vw - 16));
      expect(maxW, `vw=${vw}`).toBeLessThan(vw);
      const a = computeBubbleAnchor({
        actorCenterX: vw / 2,
        viewportWidth: vw,
        bubbleWidth: maxW,
      });
      expect(a.left, `vw=${vw}`).toBeGreaterThanOrEqual(6);
      expect(a.left + a.width, `vw=${vw}`).toBeLessThanOrEqual(vw - 6);
    }
  });
});
