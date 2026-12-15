/**
 * stage3d-idle.test.ts — 待机分层与拖动反馈的姿态断言。
 *
 * 对应两个实测反馈：
 *  1. "待机动作很丑，都没怎么动" —— 旧待机只有呼吸，Spine 只转 1~2°。
 *  2. "拖动的时候能不能加台词和被拖动动作" —— 旧实现拖动只挪窗口，角色完全不知情。
 *
 * 幅度口径来自 2026-12-12 调研：
 *   - MateEngine：spine ±15°（chest 继承 0.8、upperChest 继承 0.6），头 yaw ±45°/pitch ±30°；
 *   - 第三方 VRM 程序化待机：脊柱 z ±0.015 rad、重心 0.6Hz、头 z ±0.02 / x ±0.015；
 *   - Shimeji：被抓住约 250 tick 后转入"挣扎"，脚部摆动带阻尼。
 * 我们没有 morph（资产限制），眨眼做不了，所以幅度主要放在躯干与头部。
 *
 * ⚠️ 头骨限幅是硬约束（ASSET_SPEC §五）：待机层 + 呼吸 + 点头 + 动作四层叠加后
 * 仍必须落在 ±0.20 / ±0.26 以内，所以**待机头部层单层就要留足余量**。
 */

import { describe, expect, it } from 'vitest';

import {
  ACTION_CLIPS,
  DRAGGED_HOLD,
  DRAGGED_KICK,
  DROP_LAND,
  HEAD_LIMITS,
  IDLE_BREATH,
  IDLE_LOOK,
  IDLE_SWAY,
  INTERNAL_CLIPS,
  TALK_NOD,
  addPose,
  clipFor,
  poseAt,
  type ActionClip,
  type Pose,
} from '../src/stage3d/pose';

function deg(rad: number): number {
  return (rad * 180) / Math.PI;
}

function degOf(pose: Pose, bone: string, axis: 'x' | 'y' | 'z'): number {
  let sum = 0;
  for (const r of pose.bones) {
    if (r.bone === bone && r.axis === axis) sum += r.radians;
  }
  return deg(sum);
}

/** 一个片段的全部采样帧。 */
function sampleAll(clip: ActionClip, steps = 60): Pose[] {
  const out: Pose[] = [];
  const dur = Math.max(1, clip.durationMs);
  for (let i = 0; i <= steps; i += 1) out.push(poseAt(clip, (dur * i) / steps));
  return out;
}

/** 某片段里某骨某轴的最大绝对角度（度）。 */
function maxDeg(clip: ActionClip, bone: string, axis: 'x' | 'y' | 'z'): number {
  let m = 0;
  for (const p of sampleAll(clip)) m = Math.max(m, Math.abs(degOf(p, bone, axis)));
  return m;
}

describe('待机分层', () => {
  it('三层待机叠加层都注册在 INTERNAL_CLIPS 里（clipFor 查得到）', () => {
    // 早期把内部层只放进 ACTION_CLIPS，结果 clipFor 静默回落待机、呼吸点头全失效。
    for (const id of [IDLE_BREATH.id, IDLE_SWAY.id, IDLE_LOOK.id]) {
      expect(INTERNAL_CLIPS[id], `${id} 没注册`).toBeDefined();
      expect(clipFor(id).id).toBe(id);
    }
  });

  it('重心转移保持降幅后的 3.4°/2.6°，避免旧版“僵尸摆头/整体晃”', () => {
    // 2026-12-12 曾按“更显眼”调到 Spine1 ±5.6° / Spine2 ±4.4°；
    // 2026-12-13 手感复验认为幅度过大，HANDOFF 记录降到 3.4/2.6°、
    // Hips 1.6°、UpLeg 1°。这里锁住降幅后的设计值，防止测试仍按旧规格要求。
    expect(maxDeg(IDLE_SWAY, 'Spine1', 'z')).toBeCloseTo(3.4, 5);
    expect(maxDeg(IDLE_SWAY, 'Spine2', 'z')).toBeCloseTo(2.6, 5);
    const breathSpine = Math.max(maxDeg(IDLE_BREATH, 'Spine1', 'x'), maxDeg(IDLE_BREATH, 'Spine2', 'x'));
    expect(breathSpine).toBeGreaterThanOrEqual(2);
  });

  it('重心转移带左右两侧（不是只往一边歪）', () => {
    const samples = sampleAll(IDLE_SWAY);
    const z = samples.map((p) => degOf(p, 'Spine1', 'z'));
    expect(Math.max(...z)).toBeGreaterThan(1);
    expect(Math.min(...z)).toBeLessThan(-1);
  });

  it('重心转移带水平位移（整个人在两脚之间换重心，不只是拧腰）', () => {
    const xs = sampleAll(IDLE_SWAY).map((p) => p.translation?.x ?? 0);
    expect(Math.max(...xs)).toBeGreaterThan(0.005);
    expect(Math.min(...xs)).toBeLessThan(-0.005);
  });

  it('头部游移只保留对称俯仰，不再左右 yaw（防止小尺寸大小眼）', () => {
    const samples = sampleAll(IDLE_LOOK);
    const yaw = samples.map((p) => Math.abs(degOf(p, 'Head', 'y')));
    const roll = samples.map((p) => Math.abs(degOf(p, 'Head', 'z')));
    const pitch = samples.map((p) => Math.abs(degOf(p, 'Head', 'x')));
    expect(Math.max(...yaw)).toBe(0);
    expect(Math.max(...roll)).toBe(0);
    expect(Math.max(...pitch)).toBeGreaterThanOrEqual(1);
  });

  it('待机层**不碰手臂**（标定实测：小角度摆动肉眼难辨，且会让手进头发）', () => {
    /**
     * 两条实测依据，缺一条这条断言都不该存在：
     *  1) 2026-12-12 标定（小角度专项，`stage3d-calibrate.html`）：
     *     手臂转 6° 手只移动 2.1px、12° 移动 4.2px、15° 移动 5.2px
     *     —— 140px 档位下 6° 肉眼难辨。
     *  2) `rice_alert` 事故：手臂一动，deepseek 的手就进到垂在袖子外面的头发里。
     * ⇒ 为 2~5px 的位移冒手臂风险不划算；幅度放在躯干和头部。
     */
    for (const clip of [IDLE_BREATH, IDLE_SWAY, IDLE_LOOK]) {
      for (const frame of clip.frames) {
        for (const r of frame.bones) {
          expect(
            ['LeftArm', 'RightArm', 'LeftForeArm', 'RightForeArm', 'LeftHand', 'RightHand'],
            `${clip.id} 写了手臂 ${r.bone}`,
          ).not.toContain(r.bone);
        }
      }
    }
  });

  it('待机层**不碰 Shoulder**（从没标定过，局部轴向未知）', () => {
    // 我凭直觉写过 `LeftShoulder z ±2.2°`（"耸肩"），而标定表里原本没这根骨。
    // 后来补标定才发现它 +z 会把手抬高 13.2 个归一单位（比 Arm 的 9.0 还大），
    // 方向完全不是"耸肩"该有的量级——凭直觉写必错。
    for (const clip of [IDLE_BREATH, IDLE_SWAY, IDLE_LOOK]) {
      for (const frame of clip.frames) {
        for (const r of frame.bones) {
          expect(['LeftShoulder', 'RightShoulder'], `${clip.id} 写了 ${r.bone}`).not.toContain(r.bone);
        }
      }
    }
  });

  it('待机层单层就留在头骨限幅的一半以内（给叠加留余量）', () => {
    for (const clip of [IDLE_BREATH, IDLE_SWAY, IDLE_LOOK]) {
      for (const p of sampleAll(clip)) {
        const yaw = Math.abs(degOf(p, 'Head', 'y'));
        const pitch = Math.abs(degOf(p, 'Head', 'x'));
        const roll = Math.abs(degOf(p, 'Head', 'z'));
        expect(yaw, `${clip.id} yaw`).toBeLessThanOrEqual(deg(HEAD_LIMITS.yaw) / 2);
        expect(pitch, `${clip.id} pitch`).toBeLessThanOrEqual(deg(HEAD_LIMITS.pitch) / 2);
        expect(roll, `${clip.id} roll`).toBeLessThanOrEqual(deg(HEAD_LIMITS.roll) / 2);
      }
    }
  });

  it('三层待机 + 说话点头叠在一起，头骨仍在限幅内', () => {
    const t0 = 1234;
    for (let i = 0; i <= 200; i += 1) {
      const t = t0 + i * 53;
      const stacked = addPose(
        poseAt(clipFor('idle'), t),
        poseAt(IDLE_BREATH, t),
        poseAt(IDLE_SWAY, t),
        poseAt(IDLE_LOOK, t),
        poseAt(TALK_NOD, t),
      );
      for (const r of stacked.bones) {
        if (r.bone !== 'Head') continue;
        const limit = r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
        expect(Math.abs(r.radians), `t=${t} ${r.axis}`).toBeLessThanOrEqual(limit + 1e-9);
      }
    }
  });

  it('待机层与每个剧本动作叠加后，头骨仍在限幅内', () => {
    for (const [id, clip] of Object.entries(ACTION_CLIPS)) {
      for (const p of sampleAll(clip, 20)) {
        const stacked = addPose(p, poseAt(IDLE_BREATH, 777), poseAt(IDLE_SWAY, 777), poseAt(IDLE_LOOK, 777));
        for (const r of stacked.bones) {
          if (r.bone !== 'Head') continue;
          const limit = r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
          expect(Math.abs(r.radians), `${id} ${r.axis}`).toBeLessThanOrEqual(limit + 1e-9);
        }
      }
    }
  });
});

describe('拖动反馈', () => {
  it('被拎姿态与蹬腿都注册在 INTERNAL_CLIPS 里', () => {
    for (const id of [DRAGGED_HOLD.id, DRAGGED_KICK.id, DROP_LAND.id]) {
      expect(INTERNAL_CLIPS[id], `${id} 没注册`).toBeDefined();
      expect(clipFor(id).id).toBe(id);
    }
  });

  it('蹬腿是循环动作（拎着的时候一直蹬）', () => {
    expect(DRAGGED_KICK.loop).toBe(true);
  });

  it('落地缓冲是单次动作（播完就停）', () => {
    expect(DROP_LAND.loop).toBe(false);
  });

  it('★ 蹬腿左右腿交替（不是两腿同步踢）', () => {
    const samples = sampleAll(DRAGGED_KICK, 24);
    const left = samples.map((p) => degOf(p, 'LeftUpLeg', 'x'));
    const right = samples.map((p) => degOf(p, 'RightUpLeg', 'x'));
    // 同一时刻两腿角度不同号 ⇒ 交替
    let opposite = 0;
    for (let i = 0; i < samples.length; i += 1) {
      if (left[i] * right[i] < 0) opposite += 1;
    }
    expect(opposite).toBeGreaterThan(samples.length / 4);
  });

  it('被拎时手臂受宽袖资产的 10° 硬上限保护，挣扎动感主要由腿承担', () => {
    // ds_v10 重刷权重后，宽喇叭袖在 >20° 时仍会露出手臂/袖口分离；
    // pose.ts 因此对 Arm/ForeArm/Hand 统一夹到 10°。旧测试要求 >20°
    // 会逼代码重新引入出袖问题，所以改为锁定安全上限，并确认腿部仍有大动作。
    const armZ = Math.max(maxDeg(DRAGGED_KICK, 'LeftArm', 'z'), maxDeg(DRAGGED_KICK, 'RightArm', 'z'));
    expect(armZ).toBeLessThanOrEqual(10 + 1e-6);
    expect(maxDeg(DRAGGED_KICK, 'LeftUpLeg', 'x')).toBeGreaterThan(20);
    expect(maxDeg(DRAGGED_KICK, 'RightUpLeg', 'x')).toBeGreaterThan(15);
  });

  it('落地缓冲有下蹲（膝盖弯曲 + 身体下沉）', () => {
    const samples = sampleAll(DROP_LAND, 24);
    const knee = Math.max(...samples.map((p) => Math.abs(degOf(p, 'LeftLeg', 'x'))));
    expect(knee).toBeGreaterThan(15);
    const ys = samples.map((p) => p.translation?.y ?? 0);
    expect(Math.min(...ys)).toBeLessThan(-0.01);
  });

  it('被拎 / 落地层不碰头骨超限', () => {
    for (const clip of [DRAGGED_HOLD, DRAGGED_KICK, DROP_LAND]) {
      for (const p of sampleAll(clip)) {
        for (const r of p.bones) {
          if (r.bone !== 'Head') continue;
          const limit = r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
          expect(Math.abs(r.radians), `${clip.id} ${r.axis}`).toBeLessThanOrEqual(limit + 1e-9);
        }
      }
    }
  });
});
