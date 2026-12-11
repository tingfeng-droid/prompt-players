/**
 * window-snap.test.ts — 贴边吸附几何（含自动隐藏 peek 条）。
 */

import { describe, expect, it } from 'vitest';
import {
  computeEdgeLayout,
  DEFAULT_SNAP_CONFIG,
  detectEdge,
  hiddenRectForEdge,
  peekRectForEdge,
  snapRectToEdge,
  type WorkArea,
} from '../src/window/snap';

const area: WorkArea = { x: 0, y: 0, width: 1920, height: 1040 }; // 排除任务栏后的工作区

describe('snap detectEdge', () => {
  it('贴近左/右/上/下边缘（阈值内）', () => {
    expect(detectEdge({ x: 10, y: 100, width: 200, height: 300 }, area, 24)).toBe('left');
    expect(detectEdge({ x: 1700, y: 100, width: 200, height: 300 }, area, 24)).toBe('right');
    expect(detectEdge({ x: 500, y: 5, width: 200, height: 300 }, area, 24)).toBe('top');
    expect(detectEdge({ x: 500, y: 740, width: 200, height: 300 }, area, 24)).toBe('bottom');
  });

  it('远离所有边返回 none', () => {
    expect(detectEdge({ x: 800, y: 400, width: 200, height: 300 }, area, 24)).toBe('none');
  });
});

describe('snap 吸附与自动隐藏', () => {
  it('左吸附：主轴贴齐，交叉轴夹在工作区内', () => {
    const out = snapRectToEdge({ x: 10, y: 100, width: 200, height: 300 }, area, 'left');
    expect(out.x).toBe(0);
    expect(out.y).toBe(100);
    // y 超出底部时夹回
    const clamped = snapRectToEdge({ x: 10, y: 900, width: 200, height: 300 }, area, 'left');
    expect(clamped.y).toBe(area.height - 300);
  });

  it('edgeAutoHide=false：只吸附不滑出，peek 为 null', () => {
    const layout = computeEdgeLayout(
      { x: 10, y: 100, width: 200, height: 300 },
      area,
      DEFAULT_SNAP_CONFIG,
      false,
    );
    expect(layout.edge).toBe('left');
    expect(layout.snapped).toBe(true);
    expect(layout.visibleRect.x).toBe(0);
    expect(layout.hiddenRect).toEqual(layout.visibleRect);
    expect(layout.peekRect).toBeNull();
  });

  it('edgeAutoHide=true：左隐藏后只留 8px peek 条', () => {
    const visible = { x: 0, y: 100, width: 200, height: 300 };
    const hidden = hiddenRectForEdge(visible, area, 'left', 8);
    expect(hidden.x).toBe(0 - 200 + 8); // -192，窗口大部分在屏外
    expect(hidden.y).toBe(100);
    const peek = peekRectForEdge(area, 'left', 8, visible);
    expect(peek).toEqual({ x: 0, y: 100, width: 8, height: 300 });
  });

  it('右隐藏几何：窗口右缘滑出，左侧留 peek', () => {
    const visible = { x: 1720, y: 100, width: 200, height: 300 };
    const hidden = hiddenRectForEdge(visible, area, 'right', 8);
    expect(hidden.x).toBe(area.x + area.width - 8); // 1912
    const peek = peekRectForEdge(area, 'right', 8, visible);
    expect(peek?.x).toBe(area.width - 8);
    expect(peek?.width).toBe(8);
  });

  it('未贴边时布局原样返回', () => {
    const win = { x: 800, y: 400, width: 200, height: 300 };
    const layout = computeEdgeLayout(win, area, DEFAULT_SNAP_CONFIG, true);
    expect(layout.edge).toBe('none');
    expect(layout.snapped).toBe(false);
    expect(layout.hiddenRect).toEqual(win);
  });
});
