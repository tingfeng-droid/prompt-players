/**
 * transition.test.ts — 动作交叉过渡的形状断言。
 *
 * 原来动作与动作之间是硬切；当前使用 0.9 秒 ease-in-out 交叉过渡。
 * 插值数学测试使用不受 Head 画面限幅影响的脊柱骨，避免把“插值正确”
 * 和“头骨/脸部对称夹紧”两个关注点混在一起。
 */

import { describe, expect, it } from 'vitest';
import {
  FACE_SYMMETRY_LIMITS,
  easeInOut,
  lerpPose,
  type Pose,
} from '../src/stage3d/pose';

const DEG = 180 / Math.PI;

/** 构造一个“指定骨绕 z 转 d 度”的姿态。 */
function boneZ(bone: 'Head' | 'Spine1' | 'Spine2', deg: number): Pose {
  return { bones: [{ bone, axis: 'z', radians: (deg * Math.PI) / 180 }] };
}

function spineZOf(p: Pose): number {
  let sum = 0;
  for (const r of p.bones) {
    if (r.bone === 'Spine1' && r.axis === 'z') sum += r.radians;
  }
  return sum * DEG;
}

function headZOf(p: Pose): number {
  let sum = 0;
  for (const r of p.bones) {
    if (r.bone === 'Head' && r.axis === 'z') sum += r.radians;
  }
  return sum;
}

describe('动作交叉过渡', () => {
  it('lerpPose 在两端分别取到旧值与新值', () => {
    expect(spineZOf(lerpPose(boneZ('Spine1', 0), boneZ('Spine1', 10), 0))).toBeCloseTo(0, 6);
    expect(spineZOf(lerpPose(boneZ('Spine1', 0), boneZ('Spine1', 10), 1))).toBeCloseTo(10, 6);
  });

  it('中间点是两者的加权平均（不是硬切）', () => {
    expect(spineZOf(lerpPose(boneZ('Spine1', 0), boneZ('Spine1', 10), 0.5))).toBeCloseTo(5, 6);
  });

  it('过渡过程单调递增（不会先反向再回来）', () => {
    let prev = -Infinity;
    for (let k = 0; k <= 1.0001; k += 0.1) {
      const v = spineZOf(lerpPose(boneZ('Spine1', 0), boneZ('Spine1', 10), Math.min(1, k)));
      expect(v).toBeGreaterThanOrEqual(prev - 1e-6);
      prev = v;
    }
  });

  it('ease-in-out 曲线：两端更慢、中间更快（测的是被测代码真正用的那条）', () => {
    expect(easeInOut(0)).toBeCloseTo(0, 9);
    expect(easeInOut(1)).toBeCloseTo(1, 9);
    expect(easeInOut(0.5)).toBeCloseTo(0.5, 9);
    expect(easeInOut(0.25)).toBeLessThan(0.25);
    expect(easeInOut(0.75)).toBeGreaterThan(0.75);
  });

  it('easeInOut 对非法输入不炸', () => {
    expect(Number.isFinite(easeInOut(Number.NaN))).toBe(true);
    expect(easeInOut(-1)).toBeCloseTo(0, 9);
    expect(easeInOut(2)).toBeCloseTo(1, 9);
  });

  it('超出 [0,1] 的 t 被夹住（不会越过两端）', () => {
    expect(spineZOf(lerpPose(boneZ('Spine1', 0), boneZ('Spine1', 10), -1))).toBeCloseTo(0, 6);
    expect(spineZOf(lerpPose(boneZ('Spine1', 0), boneZ('Spine1', 10), 2))).toBeCloseTo(10, 6);
  });

  it('混合后的 Head roll 被脸部对称上限夹住（lerpPose 会再 clampHead 一次）', () => {
    const merged = lerpPose(boneZ('Head', 0), boneZ('Head', 90), 0.5);
    expect(Math.abs(headZOf(merged))).toBeCloseTo(FACE_SYMMETRY_LIMITS.roll, 9);
  });

  it('两侧都没有的骨不产生旋转（缺的一侧按 0 参与）', () => {
    const a: Pose = { bones: [{ bone: 'Spine1', axis: 'z', radians: 0.1 }] };
    const b: Pose = { bones: [{ bone: 'Spine2', axis: 'z', radians: 0.2 }] };
    const merged = lerpPose(a, b, 0.5);
    const spine1 = merged.bones.find((r) => r.bone === 'Spine1');
    const spine2 = merged.bones.find((r) => r.bone === 'Spine2');
    expect(spine1?.radians ?? 0).toBeCloseTo(0.05, 9);
    expect(spine2?.radians ?? 0).toBeCloseTo(0.1, 9);
  });
});
