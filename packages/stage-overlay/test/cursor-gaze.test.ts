/**
 * cursor-gaze.test.ts — "角色看向光标"的**方向口径**（验收发现的口径错误）。
 *
 * ## 曾经错在哪
 *
 * 第一版让**窗口层**把光标按"窗口中心"归一化，再整体发给 3D 层。
 * 但"角色看向光标"要的是**相对角色自己中心**的方向：
 *
 * - 窗口 460 宽、角色贴右（中心 364）、光标正好落在角色身上：
 *   窗口中心算法算出 dirX = (364-230)/230 = **+0.58** ⇒ 角色反而歪头看自己。
 * - 角色贴左（中心 96）、光标在角色身上：dirX = **−0.58** ⇒ 同样歪头看自己。
 *
 * ⇒ 正确分工：窗口层报**光标在窗口内的坐标**，
 * 3D 层（它知道每个角色的 left）按角色各自换算方向。
 */

import { describe, expect, it } from 'vitest';
import { cursorDirFor, headReferenceY } from '../src/stage3d/stage';

describe('光标方向按角色各自换算', () => {
  it('光标正好落在角色身上 ⇒ 方向为 0（落在死区，不歪头）', () => {
    expect(cursorDirFor(364, 364, 460)).toBe(0);
    expect(cursorDirFor(96, 96, 460)).toBe(0);
  });

  it('光标在角色右侧 ⇒ 方向为正', () => {
    expect(cursorDirFor(460, 364, 460)).toBeGreaterThan(0);
  });

  it('光标在角色左侧 ⇒ 方向为负', () => {
    expect(cursorDirFor(0, 96, 460)).toBeLessThan(0);
  });

  it('两个角色站位不同 ⇒ 同一光标对两者的方向不同', () => {
    // 这正是"按窗口中心归一化"会错的地方：
    // 同一个光标，对贴左的角色和对贴右的角色，方向必须相反。
    const cursor = 200;
    const leftDir = cursorDirFor(cursor, 96, 460);
    const rightDir = cursorDirFor(cursor, 364, 460);
    expect(leftDir).toBeGreaterThan(0);
    expect(rightDir).toBeLessThan(0);
  });

  it('方向被夹在 [-1,1]（光标离角色很远也不会算出离谱角度）', () => {
    expect(cursorDirFor(99999, 0, 460)).toBe(1);
    expect(cursorDirFor(-99999, 460, 460)).toBe(-1);
  });

  it('舞台宽为 0 时不除以 0', () => {
    expect(Number.isFinite(cursorDirFor(10, 5, 0))).toBe(true);
  });

  it('纵向参考点是角色的头而不是舞台中心', () => {
    // ⚠️ 角色框贴舞台**底边**（boxTopPx = stageHeight − size），
    // 所以角色的"眼睛"在舞台下方约 3/4 处，而舞台中心在正中。
    // 用舞台中心当零点 ⇒ 光标明明在角色正上方，dirY 仍为负 ⇒ 角色莫名抬头。
    //
    // ⚠️ 这条断言必须**直接测生产代码**（`headReferenceY`）。
    // 之前单测自己在测试文件里重算了一遍公式 ⇒ 变异测试存活
    // （把生产代码改回 `vh / 2`，单测照样全绿）。
    const stageHeight = 400;
    const size = 140;
    const headY = headReferenceY(stageHeight, size);
    expect(headY).toBeCloseTo(295, 6);
    expect(headY).not.toBeCloseTo(stageHeight / 2, 6);
    // 光标正好在角色头上 ⇒ dirY = 0（不抬头）
    expect(cursorDirFor(headY, headY, stageHeight)).toBe(0);
    // 舞台中心在角色头上方 ⇒ 对角色而言是"光标偏上"（抬头）
    expect(cursorDirFor(stageHeight / 2, headY, stageHeight)).toBeLessThan(0);
    // 光标在角色脚下 ⇒ dirY > 0（低头）
    expect(cursorDirFor(stageHeight - 5, headY, stageHeight)).toBeGreaterThan(0);
  });

  it('headReferenceY 对非法输入不炸', () => {
    expect(Number.isFinite(headReferenceY(Number.NaN, 140))).toBe(true);
    expect(Number.isFinite(headReferenceY(400, 0))).toBe(true);
    expect(headReferenceY(400, 0)).toBeCloseTo(400, 6);
  });
});
