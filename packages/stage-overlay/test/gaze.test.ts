/**
 * gaze.test.ts — "角色看向光标"的形状断言。
 *
 * ## 口径变化（2026-12-13 深夜实拍后）
 *
 * 早期真机标定发现 Head 的 z 轴歪头幅度最明显，因此注视跟随靠 ±6° 歪头表达。
 * 但 140px 小尺寸下，任何 yaw/roll 都会让双眼透视不对称，用户实拍为
 * “脸扭曲、眼睛一大一小”。因此当前实现：
 *
 * - 水平方向不再写 Head/Spine 的 z 轴，只保留 0.8° Neck x 作为极轻反馈；
 * - 上下方向保留对称的 Head x 俯仰；
 * - 这是资产精度与小尺寸观感约束，不是通用人体工学结论。
 */

import { describe, expect, it } from 'vitest';
import { HEAD_LIMITS } from '../src/stage3d/pose';
import { gazePose } from '../src/stage3d/actor';

const DEG = 180 / Math.PI;

function boneRadians(
  pose: { bones: Array<{ bone: string; axis: string; radians: number }> },
  bone: string,
  axis: string,
): number {
  let sum = 0;
  for (const r of pose.bones) {
    if (r.bone === bone && r.axis === axis) sum += r.radians;
  }
  return sum;
}

describe('注视姿态（脸部对称优先）', () => {
  it('光标在正中死区内不动作', () => {
    const p = gazePose(0, 0);
    expect(p.bones.length).toBe(0);
    // 死区边缘也不该动
    expect(gazePose(0.15, 0).bones.length).toBe(0);
  });

  it('光标在右边 ⇒ 只给极轻的 Neck x 反馈，不再 Head z 歪头', () => {
    const p = gazePose(1, 0);
    expect(boneRadians(p, 'Head', 'z')).toBe(0);
    expect(boneRadians(p, 'Spine1', 'z')).toBe(0);
    expect(boneRadians(p, 'Neck', 'x') * DEG).toBeCloseTo(-0.8, 3);
  });

  it('光标在左边 ⇒ Neck x 与右边镜像，且同样不歪头', () => {
    const p = gazePose(-1, 0);
    expect(boneRadians(p, 'Head', 'z')).toBe(0);
    expect(boneRadians(p, 'Spine1', 'z')).toBe(0);
    expect(boneRadians(p, 'Neck', 'x') * DEG).toBeCloseTo(0.8, 3);
  });

  it('水平反馈幅度恰好是 0.8°（改参数时同步更新断言）', () => {
    const neck = Math.abs(boneRadians(gazePose(1, 0), 'Neck', 'x')) * DEG;
    expect(neck).toBeCloseTo(0.8, 3);
  });

  it('俯仰方向：光标在上方 ⇒ 抬头（Head x 轴角度为负）', () => {
    // ⚠️ 符号推导（两处约定要对上，错一个就是"抬头变低头"）：
    //   1) dirY 是 CSS 坐标口径（y 向下增长）⇒ 光标在上方时 dirY 为负；
    //   2) 标定实测：Head +x 让头往下/往后 ⇒ 抬头 = Head −x = 角度为负。
    const up = boneRadians(gazePose(0, -1), 'Head', 'x');
    expect(up).toBeLessThan(0);
    const down = boneRadians(gazePose(0, 1), 'Head', 'x');
    expect(down).toBeGreaterThan(0);
  });

  it('俯仰幅度恰好是 2.5°（这个骨架上 X 轴是"前后倾"，给多了像鞠躬）', () => {
    const head = Math.abs(boneRadians(gazePose(0, 1), 'Head', 'x')) * DEG;
    expect(head).toBeCloseTo(2.5, 3);
    expect(head).toBeLessThan((HEAD_LIMITS.pitch * DEG) / 2);
  });

  it('水平方向不扭腰（避免身体跟着头部横滚产生额外变形）', () => {
    const p = gazePose(1, 0);
    expect(boneRadians(p, 'Spine1', 'z')).toBe(0);
    expect(boneRadians(p, 'Spine2', 'z')).toBe(0);
  });

  it('超出 [-1,1] 的输入被夹住（不产生离谱角度）', () => {
    const a = boneRadians(gazePose(99, 0), 'Neck', 'x');
    const b = boneRadians(gazePose(1, 0), 'Neck', 'x');
    expect(a).toBeCloseTo(b, 9);
  });

  it('非有限输入不炸（返回空姿态）', () => {
    expect(gazePose(Number.NaN, Number.NaN).bones.length).toBe(0);
  });
});
