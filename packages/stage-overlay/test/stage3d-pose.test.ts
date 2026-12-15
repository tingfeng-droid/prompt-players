/**
 * stage3d-pose.test.ts — 3D 姿态库的**形状断言**（纯函数，不需要显卡）。
 *
 * 这些用例对应的是我实际踩过的坑，不是"覆盖率凑数"：
 *
 * 1. 头骨限幅：脸是 2D 贴图画在 3D 头上，超了必露平面脸，蒙皮层面修不了。
 *    ⇒ 任何一个动作、任何一帧、叠加任意呼吸/点头之后，Head 都必须落在限幅内。
 * 2. 同一根骨多轴合成：`Head` 常同时带 Y（转头）与 Z（歪头）。
 *    早期实现逐 axis 直接 `quaternion.copy`，后一个把前一个冲掉，
 *    表现是"歪头没了"这种静默 bug。断言里要求两轴都还在。
 * 3. 未知动作必须回落待机，不许抛、不许返回 undefined（整条时间轴的兜底）。
 * 4. 内部叠加层（呼吸/点头/叹气）必须能被 `clipFor` 查到。
 *    早期把它们只放进 ACTION_CLIPS，结果 `clipFor('__idle_breath')` 静默回落待机，
 *    呼吸和点头全部失效——一个完全不报错的失效。
 */

import { describe, expect, it } from 'vitest';

import {
  ACTION_CLIPS,
  FACE_SYMMETRY_LIMITS,
  HEAD_LIMITS,
  INTERNAL_CLIPS,
  addPose,
  clampHead,
  clipFor,
  isLoopAction,
  lerpPose,
  poseAt,
  type ActionClip,
  type Pose,
} from '../src/stage3d/pose';

/** 在一帧姿态里取某根骨某轴的弧度。 */
function degOf(pose: Pose, bone: string, axis: 'x' | 'y' | 'z'): number {
  let sum = 0;
  for (const r of pose.bones) {
    if (r.bone === bone && r.axis === axis) sum += r.radians;
  }
  return sum;
}

/** 一个片段的全部采样帧（含首尾，步长按片段时长等分）。 */
function sampleAll(clip: ActionClip, steps = 40): Pose[] {
  const out: Pose[] = [];
  const dur = Math.max(1, clip.durationMs);
  for (let i = 0; i <= steps; i += 1) out.push(poseAt(clip, (dur * i) / steps));
  return out;
}

describe('头骨限幅', () => {
  it('clampHead 俯仰守解剖上限，yaw/roll 额外守小尺寸脸部对称上限', () => {
    expect(clampHead('x', 10)).toBeCloseTo(HEAD_LIMITS.pitch, 12);
    expect(clampHead('x', -10)).toBeCloseTo(-HEAD_LIMITS.pitch, 12);
    expect(clampHead('y', 10)).toBeCloseTo(FACE_SYMMETRY_LIMITS.yaw, 12);
    expect(clampHead('y', -10)).toBeCloseTo(-FACE_SYMMETRY_LIMITS.yaw, 12);
    expect(clampHead('z', 10)).toBeCloseTo(FACE_SYMMETRY_LIMITS.roll, 12);
    expect(clampHead('z', -10)).toBeCloseTo(-FACE_SYMMETRY_LIMITS.roll, 12);
  });

  it('clampHead 对 NaN 返回 0（不许把 NaN 传给 quaternion）', () => {
    expect(clampHead('x', Number.NaN)).toBe(0);
  });

  it('解剖上限必须是 ±0.20 / ±0.26（ASSET_SPEC §五 的硬约束，不许放宽）', () => {
    expect(HEAD_LIMITS.pitch).toBeCloseTo(0.2, 12);
    expect(HEAD_LIMITS.yaw).toBeCloseTo(0.26, 12);
    expect(HEAD_LIMITS.roll).toBeCloseTo(0.26, 12);
  });

  it('画面对称上限比解剖上限更严（2026-12-13 大小眼反馈后的产品约束）', () => {
    expect(FACE_SYMMETRY_LIMITS.yaw).toBeLessThan(HEAD_LIMITS.yaw);
    expect(FACE_SYMMETRY_LIMITS.roll).toBeLessThan(HEAD_LIMITS.roll);
    expect(FACE_SYMMETRY_LIMITS.yaw).toBeCloseTo(0.006, 12);
    expect(FACE_SYMMETRY_LIMITS.roll).toBeCloseTo(0.004, 12);
  });

  it('每一个动作的每一帧，Head 三个轴都在限幅内', () => {
    const violations: string[] = [];
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      for (const pose of sampleAll(clip)) {
        for (const r of pose.bones) {
          if (r.bone !== 'Head') continue;
          const lim =
            r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
          if (Math.abs(r.radians) > lim + 1e-9) {
            violations.push(`${id} ${r.axis}=${r.radians.toFixed(4)} > ${lim}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('动作 + 呼吸 + 点头叠加之后，Head 仍必须在限幅内', () => {
    const breath = clipFor('__idle_breath');
    const nod = clipFor('__talk_nod');
    const violations: string[] = [];
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      for (const pose of sampleAll(clip, 24)) {
        const stacked = addPose(pose, poseAt(breath, 1234), poseAt(nod, 567));
        for (const r of stacked.bones) {
          if (r.bone !== 'Head') continue;
          const lim =
            r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
          if (Math.abs(r.radians) > lim + 1e-9) violations.push(`${id} ${r.axis}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('同一根骨多轴合成', () => {
  it('addPose 把同骨不同轴保留成两条，不互相覆盖', () => {
    const a: Pose = { bones: [{ bone: 'Head', axis: 'x', radians: 0.15 }] };
    const b: Pose = { bones: [{ bone: 'Head', axis: 'y', radians: 0.2 }] };
    const sum = addPose(a, b);
    expect(degOf(sum, 'Head', 'x')).toBeCloseTo(0.15, 12);
    // y 轴会在 addPose 末尾被脸部对称上限削平，但键不能被 x 轴覆盖。
    expect(degOf(sum, 'Head', 'y')).toBeCloseTo(FACE_SYMMETRY_LIMITS.yaw, 12);
  });

  it('addPose 对同骨同轴做加法', () => {
    const a: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 0.1 }] };
    const b: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 0.05 }] };
    expect(degOf(addPose(a, b), 'Spine1', 'x')).toBeCloseTo(0.15, 12);
  });

  it('addPose 叠加后仍把 Head 俯仰夹回解剖限幅（防止相加越界）', () => {
    const a: Pose = { bones: [{ bone: 'Head', axis: 'x', radians: 0.2 }] };
    const b: Pose = { bones: [{ bone: 'Head', axis: 'x', radians: 0.2 }] };
    expect(degOf(addPose(a, b), 'Head', 'x')).toBeCloseTo(HEAD_LIMITS.pitch, 12);
  });

  it('addPose 叠加 yaw 时优先夹到更严的画面对称上限', () => {
    const a: Pose = { bones: [{ bone: 'Head', axis: 'y', radians: 0.004 }] };
    const b: Pose = { bones: [{ bone: 'Head', axis: 'y', radians: 0.004 }] };
    expect(degOf(addPose(a, b), 'Head', 'y')).toBeCloseTo(FACE_SYMMETRY_LIMITS.yaw, 12);
  });
});

describe('clipFor 的回落链', () => {
  it('已知动作返回它自己', () => {
    expect(clipFor('wave_bye').id).toBe('wave_bye');
    expect(clipFor('tea_sip').id).toBe('tea_sip');
  });

  it('内部叠加层必须查得到（早期漏掉会让呼吸/点头静默失效）', () => {
    for (const id of Object.keys(INTERNAL_CLIPS)) {
      expect(clipFor(id).id).toBe(id);
    }
  });

  it('角色的待机帧名能映射到循环动作（idle_saint → pray_shield 等）', () => {
    expect(clipFor('idle_saint').id).toBe('pray_shield');
    expect(clipFor('idle_fan').id).toBe('fan_giggle');
    expect(clipFor('bluff_axe').id).toBe('bluff_axe');
  });

  it('未知动作回落到 idle，永不返回 undefined、永不抛', () => {
    expect(clipFor('完全不存在的动作').id).toBe('idle');
    expect(clipFor('').id).toBe('idle');
  });
});

describe('poseAt 的时间语义', () => {
  it('单帧片段任何时候都返回同一姿态', () => {
    const clip: ActionClip = { id: 't', durationMs: 1000, loop: false, frames: [{ bones: [] }] };
    expect(poseAt(clip, 0).bones).toEqual([]);
    expect(poseAt(clip, 999).bones).toEqual([]);
  });

  it('非循环动作超过时长后停在最后一帧，不回卷', () => {
    const clip: ActionClip = {
      id: 't',
      durationMs: 1000,
      loop: false,
      frames: [
        { bones: [{ bone: 'Spine1', axis: 'x', radians: 0 }] },
        { bones: [{ bone: 'Spine1', axis: 'x', radians: 1 }] },
      ],
    };
    expect(degOf(poseAt(clip, 5000), 'Spine1', 'x')).toBeCloseTo(1, 12);
  });

  it('循环动作取模，超过时长后回到开头', () => {
    const clip: ActionClip = {
      id: 't',
      durationMs: 1000,
      loop: true,
      frames: [
        { bones: [{ bone: 'Spine1', axis: 'x', radians: 0 }] },
        { bones: [{ bone: 'Spine1', axis: 'x', radians: 1 }] },
      ],
    };
    // 1100ms 等价于 100ms，仍然在 0→1 的上升段
    const v = degOf(poseAt(clip, 1100), 'Spine1', 'x');
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThan(1);
  });

  it('负时间与 NaN 不会崩（时钟被回拨/未初始化）', () => {
    const clip = clipFor('wave_bye');
    expect(() => poseAt(clip, -100)).not.toThrow();
    expect(() => poseAt(clip, Number.NaN)).not.toThrow();
  });

  it('插值两端等于原帧（t=0 与 t=duration 分别落在首尾）', () => {
    const clip = clipFor('peek');
    const first = poseAt(clip, 0);
    const last = poseAt(clip, clip.durationMs);
    expect(degOf(first, 'Head', 'y')).toBeCloseTo(degOf(clip.frames[0], 'Head', 'y'), 6);
    expect(last.bones.length).toBeGreaterThan(0);
  });
});

describe('lerpPose', () => {
  it('t=0 取 a、t=1 取 b', () => {
    const a: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 0.2 }] };
    const b: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 0.8 }] };
    expect(degOf(lerpPose(a, b, 0), 'Spine1', 'x')).toBeCloseTo(0.2, 12);
    expect(degOf(lerpPose(a, b, 1), 'Spine1', 'x')).toBeCloseTo(0.8, 12);
  });

  it('缺轴的一侧按 0 参与（不会把 b 独有轴丢掉）', () => {
    const a: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 0.2 }] };
    const b: Pose = { bones: [{ bone: 'Spine2', axis: 'y', radians: 0.4 }] };
    const mid = lerpPose(a, b, 0.5);
    expect(degOf(mid, 'Spine1', 'x')).toBeCloseTo(0.1, 12);
    expect(degOf(mid, 'Spine2', 'y')).toBeCloseTo(0.2, 12);
  });

  it('越界的 t 被夹到 [0,1]', () => {
    const a: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 0 }] };
    const b: Pose = { bones: [{ bone: 'Spine1', axis: 'x', radians: 1 }] };
    expect(degOf(lerpPose(a, b, 5), 'Spine1', 'x')).toBeCloseTo(1, 12);
    expect(degOf(lerpPose(a, b, -5), 'Spine1', 'x')).toBeCloseTo(0, 12);
  });
});

describe('手臂轴向（按 2026-12-12 标定结果）', () => {
  /**
   * 标定实测（`stage3d-calibrate.html`，claude.glb，1.2 rad）：
   *   LeftArm +z → 手抬 +24.5（**真正的往侧面抬手**）
   *   LeftArm +x → 手抬 +11.9（往前抬/俯仰，不改横向）
   *   LeftArm ±y → 只改横向（内收），不改高度
   *
   * 所以"把手臂抬很高"只允许走 Z 轴，且角度要克制：
   * 超过 65° 时手会跑到脸边，Q 版头大，看起来就像"长了两双手"。
   * 这条断言锁住上限，防止以后又把 84°/112° 这种值写回来。
   */
  const MAX_ARM_LIFT_DEG = 65;

  it('任何动作里手臂绕 Z 轴的角度都不超过 65°', () => {
    const bad: string[] = [];
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      for (const frame of clip.frames) {
        for (const r of frame.bones) {
          if (r.bone !== 'LeftArm' && r.bone !== 'RightArm') continue;
          if (r.axis !== 'z') continue;
          const deg = Math.abs((r.radians * 180) / Math.PI);
          if (deg > MAX_ARM_LIFT_DEG) bad.push(`${id} ${r.bone}.z=${deg.toFixed(1)}°`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('不把"抬手"写成 X 轴大角度（X 是往前抬，不是往侧面抬）', () => {
    // X 轴允许存在（往前够/前撩），但超过 65° 就该走 Z 轴。
    const bad: string[] = [];
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      for (const frame of clip.frames) {
        for (const r of frame.bones) {
          if (r.bone !== 'LeftArm' && r.bone !== 'RightArm') continue;
          if (r.axis !== 'x') continue;
          const deg = Math.abs((r.radians * 180) / Math.PI);
          if (deg > MAX_ARM_LIFT_DEG) bad.push(`${id} ${r.bone}.x=${deg.toFixed(1)}°`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('内收型动作（只对实测验证过的那个断言）', () => {
  /**
   * 实测（2026-12-12，deepseek，420px 渲染）：
   * `rice_alert` 原来只写 `RightArm y -30° / RightForeArm y -52°`，
   * 手正好进到垂在袖子外面的蓝发里，用户看到"右手看不到了，一会儿又好了"。
   * ASSET_SPEC_deepseek §1 写明这是几何重叠（头发最宽 |x| 0.41、袖子最宽 0.28），
   * `rest` 对照里双手完整可见 ⇒ 不是缺面，是被挡住。
   * 改成"X 往前 + Y 收"后右手清楚可见（420px 渲染复核过）。
   *
   * ⚠️ **这条只对 `rice_alert` 成立，不要推广到别的动作。**
   * 我一度把 tea_sip / pray_shield / fan_giggle / smoke_think / clipboard_calm
   * 一并改成"X + Y"，结果 **claude 的手坏了**（claude 的待机就是 pray_shield）。
   * 两个角色的头发/袖子几何不同：deepseek 头发垂在袖子外面，claude 不是。
   * ⇒ 同一份姿态数据不能直接套两个几何不同的角色，
   *   没逐个实测过的动作一律不许顺手改。
   */
  it('rice_alert 的手臂同时带 X（往前）与 Y（内收），手从头发外侧绕', () => {
    const clip = ACTION_CLIPS.rice_alert;
    expect(clip).toBeDefined();
    for (const [fi, frame] of clip.frames.entries()) {
      const hasY = frame.bones.some((r) => r.bone === 'RightArm' && r.axis === 'y' && Math.abs(r.radians) > 0.05);
      const hasX = frame.bones.some((r) => r.bone === 'RightArm' && r.axis === 'x' && Math.abs(r.radians) > 0.05);
      expect(hasY, `帧${fi} 缺 Y（内收）`).toBe(true);
      expect(hasX, `帧${fi} 缺 X（往前）—— 手会横切进头发`).toBe(true);
    }
  });

  it('rice_alert 的内收幅度克制（Y 不超过 20°）', () => {
    const bad: string[] = [];
    for (const frame of ACTION_CLIPS.rice_alert.frames) {
      for (const r of frame.bones) {
        if (r.bone !== 'LeftArm' && r.bone !== 'RightArm') continue;
        if (r.axis !== 'y') continue;
        const deg = Math.abs((r.radians * 180) / Math.PI);
        if (deg > 20) bad.push(`${r.bone}.y=${deg.toFixed(1)}°`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('claude 的动作保持原样（没被 deepseek 的修法波及）', () => {
    // claude 的 actions：idle_saint / pray_shield / tea_sip / highfive / wave_bye / peek / retreat。
    // 其中内收型的两个（pray_shield、tea_sip）**不能**带 X 轴 —— 加了手就坏。
    for (const id of ['pray_shield', 'tea_sip']) {
      const clip = ACTION_CLIPS[id];
      expect(clip, `${id} 不存在`).toBeDefined();
      const armX = clip.frames.flatMap((f) =>
        f.bones.filter((r) => (r.bone === 'LeftArm' || r.bone === 'RightArm') && r.axis === 'x'),
      );
      expect(armX, `${id} 被加了 X 轴 —— 会把 claude 的手弄坏`).toEqual([]);
    }
  });
});

describe('动作表完整性', () => {
  it('每个片段都有非空 frames 且 durationMs > 0', () => {
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      expect(clip.frames.length, `${id} 没有帧`).toBeGreaterThan(0);
      expect(clip.durationMs, `${id} 时长非正`).toBeGreaterThan(0);
    }
  });

  it('每个动作至少让一根骨转过（没有"空动作"）', () => {
    const empty: string[] = [];
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      if (id === 'idle') continue; // idle 是中性站姿，本来就该是空的
      const moved = clip.frames.some((f) => f.bones.some((r) => Math.abs(r.radians) > 0.01));
      if (!moved) empty.push(id);
    }
    expect(empty).toEqual([]);
  });

  it('isLoopAction 与片段自身的 loop 标记一致', () => {
    expect(isLoopAction('pray_shield')).toBe(true);
    expect(isLoopAction('wave_bye')).toBe(false);
  });
});
