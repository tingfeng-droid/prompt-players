/**
 * window-coords.test.ts — 光标/窗口/多屏坐标换算纯逻辑测试。
 * 覆盖契约 §5.3 的核心公式：(cursorPosition - innerPosition) / scaleFactor。
 */

import { describe, expect, it } from 'vitest';
import {
  cssRectToPhysical,
  cssToPhysical,
  distanceToMonitor,
  monitorAtPoint,
  nearestMonitor,
  physicalRectToCss,
  physicalToCss,
  physicalToWindowCss,
  pickMonitorForPoint,
  pickMonitorForWindow,
  safeScaleFactor,
} from '../src/window/coords';
import type { MonitorInfo } from '../src/window/types';

function monitor(partial: Partial<MonitorInfo> & Pick<MonitorInfo, 'position' | 'size'>): MonitorInfo {
  return {
    name: 'm',
    scaleFactor: 1,
    workArea: { position: partial.position, size: partial.size },
    ...partial,
  };
}

describe('coords 缩放与换算', () => {
  it('物理点除以缩放得到 CSS 点（1.5x）', () => {
    expect(physicalToCss({ x: 150, y: 300 }, 1.5)).toEqual({ x: 100, y: 200 });
  });

  it('CSS 点乘缩放回到物理点', () => {
    expect(cssToPhysical({ x: 100, y: 200 }, 1.5)).toEqual({ x: 150, y: 300 });
  });

  it('核心公式：(cursor - inner) / scale，含窗口内偏移', () => {
    // 窗口客户区左上角在物理 (30,60)，缩放 2，光标全局 (230,460)
    const css = physicalToWindowCss({ x: 230, y: 460 }, { x: 30, y: 60 }, 2);
    expect(css).toEqual({ x: 100, y: 200 });
  });

  it('缩放非法（0/负/NaN）时兜底为 1，不产生 NaN', () => {
    expect(safeScaleFactor(0)).toBe(1);
    expect(safeScaleFactor(-1)).toBe(1);
    expect(safeScaleFactor(Number.NaN)).toBe(1);
    expect(physicalToWindowCss({ x: 10, y: 10 }, { x: 0, y: 0 }, 0)).toEqual({ x: 10, y: 10 });
  });

  it('矩形物理↔CSS 换算', () => {
    const css = physicalRectToCss({ x: 0, y: 0, width: 300, height: 200 }, 1.5);
    expect(css.x).toBe(0);
    expect(css.y).toBe(0);
    expect(css.width).toBeCloseTo(200);
    expect(css.height).toBeCloseTo(200 / 1.5);
    const back = cssRectToPhysical(css, 1.5);
    expect(back.width).toBeCloseTo(300);
    expect(back.height).toBeCloseTo(200);
  });
});

describe('coords 多显示器', () => {
  const left = monitor({
    name: 'left',
    position: { x: -1920, y: 0 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1,
  });
  const primary = monitor({
    name: 'primary',
    position: { x: 0, y: 0 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1,
  });
  const right = monitor({
    name: 'right',
    position: { x: 1920, y: 0 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1.5,
  });
  const monitors = [left, primary, right];

  it('点落在哪个屏就选哪个（含负坐标左屏）', () => {
    expect(monitorAtPoint(monitors, { x: -100, y: 500 })?.name).toBe('left');
    expect(monitorAtPoint(monitors, { x: 960, y: 500 })?.name).toBe('primary');
    expect(monitorAtPoint(monitors, { x: 2000, y: 500 })?.name).toBe('right');
  });

  it('点在所有屏外时 nearestMonitor 选最近屏', () => {
    // 右屏右边界 3840，点 5000 离 right 最近
    expect(nearestMonitor(monitors, { x: 5000, y: 500 })?.name).toBe('right');
    expect(pickMonitorForPoint(monitors, { x: 5000, y: 500 })?.name).toBe('right');
  });

  it('distanceToMonitor 点在矩形内为 0', () => {
    expect(distanceToMonitor(primary, { x: 100, y: 100 })).toBe(0);
  });

  it('pickMonitorForWindow 优先窗口左上角所在屏，其次中心', () => {
    // 窗口左上角在右屏
    expect(
      pickMonitorForWindow(monitors, { x: 2000, y: 100, width: 400, height: 300 })?.name,
    ).toBe('right');
    // 左上角落在左屏（-50 属于 [-1920,0)），按左上角优先选左屏
    expect(
      pickMonitorForWindow(monitors, { x: -50, y: 100, width: 200, height: 200 })?.name,
    ).toBe('left');

    // 两屏之间留 80px 间隙：左上角在间隙（不属于任何屏），中心落在右屏 → 选右屏
    const gapped = [
      monitor({ name: 'a', position: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } }),
      monitor({ name: 'b', position: { x: 2000, y: 0 }, size: { width: 1920, height: 1080 } }),
    ];
    expect(
      pickMonitorForWindow(gapped, { x: 1950, y: 100, width: 200, height: 200 })?.name,
    ).toBe('b');
  });

  it('无显示器时返回 null（不抛）', () => {
    expect(monitorAtPoint([], { x: 0, y: 0 })).toBeNull();
    expect(nearestMonitor([], { x: 0, y: 0 })).toBeNull();
    expect(pickMonitorForWindow([], { x: 0, y: 0, width: 1, height: 1 })).toBeNull();
  });
});
