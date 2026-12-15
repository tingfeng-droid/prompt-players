/**
 * window-snap-hysteresis.test.ts — 贴边阈值与滞回。
 *
 * 对应一个实测反馈："靠边隐藏离得很远就触发了"。
 * 旧配置 thresholdPx = 40，含义是"离屏幕边还有 40px 就吸过去"，
 * 用户感觉"离得很远就靠边了"。
 *
 * 新口径（对照来源）：
 *   - VPet：窗口**越过**屏幕边 ≥50 逻辑 px 才进侧挂；
 *   - MateEngine：snapThresholdPx = 12、unsnapThresholdPx = 24（滞回 2 倍）；
 *   - clawd-on-desk：SNAP_TOLERANCE = 30，且要求越过工作区边界 25% 宽才触发。
 */

import { describe, expect, it } from 'vitest';
import {
  computeEdgeLayout,
  DEFAULT_SNAP_CONFIG,
  detectEdge,
  type WorkArea,
} from '../src/window/snap';

const area: WorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
const win = { x: 0, y: 400, width: 460, height: 440 };

describe('贴边阈值', () => {
  it('阈值是"基本贴上"的距离，不是"快贴边了"（≤ 16px）', () => {
    expect(DEFAULT_SNAP_CONFIG.thresholdPx).toBeLessThanOrEqual(16);
  });

  it('★ 离屏幕边 30px 时不该吸附（旧配置 40 会吸，用户反馈"离得很远就靠边"）', () => {
    const at30 = { ...win, x: 30 };
    expect(detectEdge(at30, area, DEFAULT_SNAP_CONFIG.thresholdPx)).toBe('none');
  });

  it('离屏幕边 12px 以内才吸附', () => {
    const at12 = { ...win, x: 12 };
    expect(detectEdge(at12, area, DEFAULT_SNAP_CONFIG.thresholdPx)).toBe('left');
    const at5 = { ...win, x: 5 };
    expect(detectEdge(at5, area, DEFAULT_SNAP_CONFIG.thresholdPx)).toBe('left');
  });

  it('peek 条够宽，看得见"这里藏着东西"（≥ 24px）', () => {
    expect(DEFAULT_SNAP_CONFIG.peekPx).toBeGreaterThanOrEqual(24);
  });
});

describe('滞回（防止在边界上来回跳）', () => {
  it('滞回阈值大于吸附阈值', () => {
    expect(DEFAULT_SNAP_CONFIG.unsnapThresholdPx).toBeGreaterThan(DEFAULT_SNAP_CONFIG.thresholdPx);
  });

  it('已吸附在左边时，20px 处仍算贴边（阈值 12 不够，但滞回 24 够）', () => {
    const at20 = { ...win, x: 20 };
    // 不带滞回：20 > 12 ⇒ none
    expect(detectEdge(at20, area, DEFAULT_SNAP_CONFIG.thresholdPx)).toBe('none');
    // 带滞回（上一轮吸在左边）：仍判 left
    expect(
      detectEdge(at20, area, DEFAULT_SNAP_CONFIG.thresholdPx, {
        wasSnapped: 'left',
        unsnapThreshold: DEFAULT_SNAP_CONFIG.unsnapThresholdPx,
      }),
    ).toBe('left');
  });

  it('已吸附在左边时，拖到 40px 处就脱离', () => {
    const at40 = { ...win, x: 40 };
    expect(
      detectEdge(at40, area, DEFAULT_SNAP_CONFIG.thresholdPx, {
        wasSnapped: 'left',
        unsnapThreshold: DEFAULT_SNAP_CONFIG.unsnapThresholdPx,
      }),
    ).toBe('none');
  });

  it('滞回只对"上一轮吸附的那条边"生效', () => {
    const right20 = { ...win, x: area.width - 460 - 20 };
    // 上一轮吸在左边 ⇒ 右边不受滞回照顾，20 > 12 ⇒ none
    expect(
      detectEdge(right20, area, DEFAULT_SNAP_CONFIG.thresholdPx, {
        wasSnapped: 'left',
        unsnapThreshold: DEFAULT_SNAP_CONFIG.unsnapThresholdPx,
      }),
    ).toBe('none');
    // 上一轮吸在右边 ⇒ 20 < 24 ⇒ right
    expect(
      detectEdge(right20, area, DEFAULT_SNAP_CONFIG.thresholdPx, {
        wasSnapped: 'right',
        unsnapThreshold: DEFAULT_SNAP_CONFIG.unsnapThresholdPx,
      }),
    ).toBe('right');
  });

  it('computeEdgeLayout 把 wasSnapped 透传给 detectEdge', () => {
    const at20 = { ...win, x: 20 };
    const layout = computeEdgeLayout(at20, area, DEFAULT_SNAP_CONFIG, true, 'left');
    expect(layout.edge).toBe('left');
    const layout2 = computeEdgeLayout(at20, area, DEFAULT_SNAP_CONFIG, true, null);
    expect(layout2.edge).toBe('none');
  });
});
