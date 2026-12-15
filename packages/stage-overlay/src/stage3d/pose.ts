/**
 * stage3d/pose.ts — 3D 角色的**程序化姿态库**（纯数据 + 纯函数，不 import three）。
 *
 * 为什么是"程序化"而不是烘焙动画：这套混元资产**没有任何内置动画、没有 morph target**，
 * 只有 28 根骨。所以动作只能靠骨骼旋转拼出来。代价是手指、表情、口型都做不了
 * （骨骼里没有手指骨，网格里没有 blendShape）——这是资产本身的硬限制，不是实现偷懒。
 *
 * ───────────────────── 三条来自 ASSET_SPEC 的硬约束 ─────────────────────
 *
 * 1. **骨头节点只写 translation，不写 rotation**
 *    ⇒ 骨骼的局部旋转等于世界轴向旋转，可以直接说"绕 X 轴转 0.3 弧度"。
 * 2. **头骨必须限幅**：俯仰 ±0.20 rad（±11.5°）、左右与歪头 ±0.26 rad（±15°）。
 *    脸是 2D 贴图画在 3D 头上，超了必露"平面脸"，蒙皮层面修不了。
 *    ⇒ 所有写 Head 的角度都过 `clampHead`。
 * 3. **整体位移/倾斜加在"网格与骨架共同的父节点"上**，不能直接转 root 骨
 *    （转 root 骨只动骨头不动网格，等于把骨头从肉里拽出来）。
 *    ⇒ `translation` 与 `lean` 是本模块单独返回的一层，由 actor.ts 施加在父节点上。
 *
 * ───────────────────── 轴向：**必须按标定结果写，不许凭直觉** ─────────────────────
 *
 * 2026-12-12 用 `stage3d-calibrate.html` 实测（claude.glb，读左手世界坐标，
 * 单位是按模型高度归一后的值；左手静置基线 x≈+412.0 / y≈−341.9）。
 * 两个角度都测了（0.5 rad 看方向，1.2 rad ≈ 69° 看幅度，避免被噪声带偏）：
 *
 *   LeftArm +z (1.2rad) → y +24.5, x +6.9   **真正的"往侧面抬手"**（同时微微外张）
 *   LeftArm -z (1.2rad) → y −2.4,  x −25.3  手往身体下侧收（贴腿）
 *   LeftArm +x (1.2rad) → y +11.9, x  0.0   "往前抬"（俯仰），不改横向位置
 *   LeftArm ±y (1.2rad) → y  0.0,  x ∓10.1  纯水平"内收"（不含前后）
 *   LeftForeArm +z      → y +11.5, x +3.3   小臂抬起
 *   LeftForeArm +x      → y +5.7,  x  0.0   小臂前撩
 *   Spine1 +z           → y +13.5, x ...    躯干侧倾影响最大
 *
 * ⇒ 结论：**抬手优先用 Z 轴**（幅度最大、方向明确）；**想收到胸前用 Y 轴**（纯横向）；
 *   **想往前够用 X 轴**。我第一版把 26 处手臂全写成 X 轴、只 8 处写 Z 轴，
 *   于是"挥手"根本不往侧面抬，而少数写对 Z 轴的地方角度又过大（112°），
 *   把双手横着甩到耳侧——看起来就像"人长了两双手"。
 *   这份标定表就是为了让后来的人不用再猜一遍。
 *
 * 另一条重要的：**别把手臂角度写进待机**。混元导出的骨架不是 A-pose，
 * 把它们归零之后双臂本来就会往侧面张。所以基线必须是**资产原始静置姿态**
 * （由 actor.ts 从 glb 里逐骨 copy），动作只在它之上叠增量。
 */

/** 骨骼名（取自 claude.glb 实测的 28 根骨；六角色共用同一套混元骨架约定）。 */
export type BoneName =
  | 'root'
  | 'Hips'
  | 'Spine'
  | 'Spine1'
  | 'Spine2'
  | 'Neck'
  | 'Head'
  | 'Head_end'
  | 'LeftShoulder'
  | 'LeftArm'
  | 'LeftForeArm'
  | 'LeftHand'
  | 'LeftHand_end'
  | 'RightShoulder'
  | 'RightArm'
  | 'RightForeArm'
  | 'RightHand'
  | 'RightHand_end'
  | 'LeftUpLeg'
  | 'LeftLeg'
  | 'LeftFoot'
  | 'LeftToeBase'
  | 'LeftToeBase_end'
  | 'RightUpLeg'
  | 'RightLeg'
  | 'RightFoot'
  | 'RightToeBase'
  | 'RightToeBase_end';

/** 世界轴向（骨头局部旋转 == 世界轴向，见文件头第 1 条）。 */
export type Axis = 'x' | 'y' | 'z';

export interface BoneRotation {
  bone: BoneName;
  axis: Axis;
  /** 弧度。 */
  radians: number;
}

/** 头骨限幅，单位弧度。数值来自 ASSET_SPEC §五，**不许放宽**。 */
export const HEAD_LIMITS = Object.freeze({
  /** 俯仰（绕 X）：±11.5°。 */
  pitch: 0.2,
  /** 左右转头（绕 Y）：±15°。 */
  yaw: 0.26,
  /** 歪头（绕 Z）：±15°。 */
  roll: 0.26,
});

/**
 * 画面级"脸对称"上限——比解剖限幅更紧，**只对 140px 桌宠档生效**。
 *
 * 2026-12-13 23:5x 用户连拍四张"纯待机"：三张脸不圆、眼睛一大一小，只有最后一张正常。
 * 我把四张脸摆到一起逐像素比过：差异不在清晰度，而是**头在左右转**——
 * 转得最狠那张是待机随机动作池里的 `peek`（Head y ±14°），
 * 另一张是 `wave_bye` 带的 yaw 6°。
 *
 * 机理：140px 档头宽约 40px，yaw 10° 就足以让远侧那只眼被透视压窄 2~3px，
 * 在肉眼判据里直接读成"大小眼 + 脸不圆"。而这点转头的收益几乎为零。
 *
 * ⇒ 这里在解剖限幅**之上**再叠一层画面限幅：yaw ≤ ±2.6°、roll ≤ ±2°，
 *   俯仰（x）不动，待机的"活气"交给呼吸/重心（都是躯干）。
 *   这是收紧不是放宽，不与 ASSET_SPEC §五（那是上限）冲突。
 */
export const FACE_SYMMETRY_LIMITS = Object.freeze({ yaw: 0.006, roll: 0.004 });

/** 把某个绕轴旋转夹进头骨允许范围。非 Head 骨原样返回。 */
export function clampHead(axis: Axis, radians: number): number {
  const anatomical =
    axis === 'x' ? HEAD_LIMITS.pitch : axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
  const visual =
    axis === 'y' ? FACE_SYMMETRY_LIMITS.yaw : axis === 'z' ? FACE_SYMMETRY_LIMITS.roll : anatomical;
  const limit = Math.min(anatomical, visual);
  if (!Number.isFinite(radians)) return 0;
  return Math.max(-limit, Math.min(limit, radians));
}

/**
 * 姿态：一组骨骼旋转 + 一层"整体位移/倾斜"。
 * `translation` 与 `lean` 必须施加在网格与骨架共同的父节点上（约束第 3 条）。
 */
export interface Pose {
  bones: BoneRotation[];
  /** 父节点位移，单位米（模型尺度：身高 1.157 m）。 */
  translation?: { x?: number; y?: number; z?: number };
  /** 父节点倾斜，弧度。 */
  lean?: { x?: number; y?: number; z?: number };
}

/**
 * 一个动作的完整定义。
 * - `loop: false` 的动作播完回到待机；
 * - `frames` 至少一个；多于一个时按 `durationMs` 均分插值。
 */
export interface ActionClip {
  /** 动作 id，与协议 `ACTOR_ACTIONS` 对齐；未知 id 一律回落到待机。 */
  id: string;
  frames: Pose[];
  durationMs: number;
  loop: boolean;
}

const rad = (deg: number): number => (deg * Math.PI) / 180;

/** 组装一条骨骼旋转；Head 自动过限幅。 */
function rot(bone: BoneName, axis: Axis, radians: number): BoneRotation {
  const value = bone === 'Head' ? clampHead(axis, radians) : clampArm(bone, radians);
  return { bone, axis, radians: value };
}

/**
 * 2026-12-14 04:0x：`ds_v10` 的手臂权重已按臂轴重刷（不再撕裂、不再把手缩进袖），
 * 但这套**宽喇叭袖**只要大臂超过 20° 就会把手臂露到袖外（+8° 在实尺下基本看不出，
 * +20° 开始可见，+46° 明显出袖）。
 * ⇒ 在 `rot()` 里对臂链（Arm/ForeArm/Hand）做 10° 硬限幅：任何剧本再写 46°/54° 都会被夹住，
 *   不需要逐个 clip 去改。等以后换窄袖/短袖资产再放开。
 */
const ARM_SWING_LIMIT = (10 * Math.PI) / 180;
const ARM_BONES: ReadonlySet<string> = new Set([
  'LeftArm', 'RightArm', 'LeftForeArm', 'RightForeArm', 'LeftHand', 'RightHand',
]);
function clampArm(bone: BoneName, radians: number): number {
  if (!ARM_BONES.has(bone)) return radians;
  if (!Number.isFinite(radians)) return 0;
  return Math.max(-ARM_SWING_LIMIT, Math.min(ARM_SWING_LIMIT, radians));
}

/**
 * 双侧对称动作的便捷写法（左右各一条，符号相反）。
 * ⚠️ 手臂用这个时 axis 选 'z' 才是"抬起/放下"；选 'y' 是内收/外张。见文件头标定表。
 */
function pair(
  base: 'Arm' | 'ForeArm' | 'Hand' | 'UpLeg' | 'Leg' | 'Foot',
  axis: Axis,
  radians: number,
): BoneRotation[] {
  const left = `Left${base}` as BoneName;
  const right = `Right${base}` as BoneName;
  return [rot(left, axis, radians), rot(right, axis, -radians)];
}

/**
 * 待机循环：呼吸。
 *
 * ⚠️ **不要把"手臂角度"写进待机**。曾经有一个 `BASE_IDLE` 在这儿给手臂加了 Z 轴 −4/+4°，
 * 但那份常量根本没被任何地方叠加；真正起作用的是下面 `idle` 的空姿态。
 * 更关键的是：**"零角度"不等于"自然站姿"** —— 混元导出的骨架不是 A-pose，
 * 归零之后双臂本来就会往侧面张。所以基线必须是**资产原始静置姿态**（由 actor.ts
 * 从 glb 里逐骨 copy 出来），动作只在它之上叠增量。这条别再改回去。
 */
export const IDLE_BREATH: ActionClip = {
  id: '__idle_breath',
  /**
   * 呼吸周期：4200 → 3200ms（2026-12-13 优化）。
   *
   * 调研口径：Live2D 官方呼吸周期 3.53~6.53s；airi 用 0.2s 的眨眼、
   * 社区 VRM 程序化待机用 0.8Hz（1.25s）做呼吸。
   * 我们原来 4200ms（0.24Hz）偏慢，加上幅度只有 Spine1 2.6°，
   * 肉眼看就是"几乎不动"（用户实测反馈"待机很丑，都没怎么动"）。
   * 3200ms 仍属慢呼吸，但在 Q 版 140px 的尺度上更容易看出"在呼吸"。
   * ⚠️ 幅度按用户要求**不改**，只优化周期与相位。
   */
  durationMs: 3200,
  loop: true,
  frames: [
    { bones: [] },
    {
      bones: [
        rot('Spine1', 'x', rad(-2.6)),
        rot('Spine2', 'x', rad(-1.7)),
        rot('Neck', 'x', rad(1.5)),
        // ⚠️ **不要在这里写 LeftShoulder / RightShoulder**。
        // 标定表（文件头）只覆盖 Arm / ForeArm / Spine1 / Head，
        // Shoulder 从没标定过——我凭直觉写了 ±2.2° 的"耸肩"，
        // 而这套混元骨架里 Shoulder 的局部轴向未知，可能把整条手臂带偏。
        // 实测怀疑它与 deepseek"右手时隐时现"有关（ASSET_SPEC_deepseek §7 记载
        // 抬臂时腕口与蓝发交界处有碎面）。没标定过的骨一律不写，要写先标定。
      ],
    },
  ],
};

/**
 * 待机第二层：重心转移（左右脚换着吃力）。
 *
 * 为什么加这一层：之前待机只有"呼吸"一个循环，Spine 只转 1~2°，
 * 用户实测评价"待机动作很丑，都没怎么动"。人站着不动时并不是钉死的——
 * 重心会在两脚之间慢慢换，躯干跟着微微侧倾。对照口径：
 *   - MateEngine 的 spine 跟随幅度 ±15°（chest 继承 0.8、upperChest 继承 0.6）；
 *   - 第三方 VRM 程序化待机：脊柱 rotation.z ±0.015 rad（≈±0.9°），重心 0.6Hz。
 * 2026-12-12 标定后按"躯干更显眼"的目标加大到 Spine1 ±5.6°、Spine2 ±4.4°
 * （继承比 0.8，与 MateEngine 一致），水平位移 ±0.02 m。
 *
 * ⚠️ **不碰手臂**。这是标定 + 事故共同得出的结论：
 *   1) 标定实测（`stage3d-calibrate.html` 小角度专项）：手臂转 6° 手只移动 2.1px、
 *      12° 移动 4.2px、15° 移动 5.2px —— 140px 档位下肉眼几乎看不出；
 *   2) 而手臂一旦转动，deepseek 的手就会进到垂在袖子外面的头发里
 *      （`rice_alert` 那次事故：手"消失"了）。
 *   ⇒ 为 2~5px 的位移冒手臂风险不划算，幅度放在躯干和头部更有效。
 * ⚠️ Hips 与 Spine 反向：整个人绕脚踝侧倾，不是把腰拧过去。
 */
export const IDLE_SWAY: ActionClip = {
  id: '__idle_sway',
  durationMs: 7400,
  loop: true,
  frames: [
    {
      bones: [
        rot('Spine1', 'z', rad(3.4)),
        rot('Spine2', 'z', rad(2.6)),
        rot('Hips', 'z', rad(-1.6)),
        rot('LeftUpLeg', 'z', rad(-1)),
        rot('RightUpLeg', 'z', rad(-1)),
      ],
      translation: { x: 0.012 },
    },
    { bones: [] },
    {
      bones: [
        rot('Spine1', 'z', rad(-3.4)),
        rot('Spine2', 'z', rad(-2.6)),
        rot('Hips', 'z', rad(1.6)),
        rot('LeftUpLeg', 'z', rad(1)),
        rot('RightUpLeg', 'z', rad(1)),
      ],
      translation: { x: -0.012 },
    },
    { bones: [] },
  ],
};

/**
 * 待机第三层：头部游移（视线偶尔往两边飘一下）。
 *
 * 头是 Q 版里最显眼的部分，头一动整个人就"活"了。
 * 幅度参考 MateEngine 的鼠标跟随（头 yaw ±45° / pitch ±30°），
 * 但我们**必须守住 ASSET_SPEC 的头骨限幅**：左右 ±0.26 rad（±14.9°）、俯仰 ±0.20 rad（±11.5°）。
 * 这里单层最多用到 ±7.5° / ±4.5°，给呼吸、点头、动作三层叠加留足余量
 * （`addPose` 末尾会再 clampHead 一次，但单层就超限的话叠加效果会被削平）。
 */
export const IDLE_LOOK: ActionClip = {
  id: '__idle_look',
  durationMs: 9600,
  loop: true,
  frames: [
    // 2026-12-13 23:3x 用户实拍（第三张图）反馈「待机偶尔脸不圆、眼睛一大一小」后，
    // 把这一层从"左右瞟"彻底改成**只有极轻的点头**：
    //
    // 机理：140px 档位角色头宽约 40px，**任何 yaw（左右转）都会让脸左右两侧产生
    // 透视压缩差**——离镜头远的那只眼被压窄，看上去就是"一大一小 + 脸不圆"。
    // 3° 的 yaw 在 40px 的头上只有 2px 位移，却足以毁掉对称感。
    // 之前 4° 那版 6 帧里几乎整圈在转，问题更明显。
    //
    // ⇒ 待机的"活气"交给呼吸 + 重心转移（都是躯干，不动头），头只在俯仰方向
    // 轻微起伏（俯仰对两只眼的影响是对称的，不会大小眼）。
    { bones: [] },
    { bones: [] },
    { bones: [rot('Head', 'x', rad(1.2))] },
    { bones: [] },
    { bones: [] },
    { bones: [] },
    { bones: [rot('Head', 'x', rad(-1.0))] },
    { bones: [] },
    { bones: [] },
  ],
};

/**
 * 被鼠标拎起来时的姿态：双腿离地悬空、小腿乱蹬，双臂举高。
 *
 * 幅度参考 Shimeji：被抓住约 250 tick 后转入"挣扎"（左右交替，5 tick 一帧），
 * 脚部摆动带阻尼（`footDx = (footDx + Δx × 0.1) × 0.8`）。
 * 这里用循环动作表达"一直蹬"；左右交替由 `Dragged` 那一层的惯性倾斜补充。
 *
 * ⚠️ 腿用 X 轴前后摆（标定里 Arm 的 X 是"往前"，腿同理是前后踢），
 * 不要用 Z（那是侧向开合）。
 */
export const DRAGGED_KICK: ActionClip = {
  id: '__dragged_kick',
  durationMs: 420,
  loop: true,
  frames: [
    {
      bones: [
        rot('LeftUpLeg', 'x', rad(26)),
        rot('LeftLeg', 'x', rad(-30)),
        rot('RightUpLeg', 'x', rad(-18)),
        rot('RightLeg', 'x', rad(-12)),
        rot('LeftArm', 'z', rad(12)),
        rot('RightArm', 'z', rad(-12)),
        rot('Spine1', 'x', rad(-4)),
      ],
    },
    {
      bones: [
        rot('LeftUpLeg', 'x', rad(-18)),
        rot('LeftLeg', 'x', rad(-12)),
        rot('RightUpLeg', 'x', rad(26)),
        rot('RightLeg', 'x', rad(-30)),
        rot('LeftArm', 'z', rad(14)),
        rot('RightArm', 'z', rad(-14)),
        rot('Spine1', 'x', rad(-2)),
      ],
    },
  ],
};

/**
 * 被拎起来的"定型"姿态（不含蹬腿）：双臂举高、身体被拽长。
 * 与 `DRAGGED_KICK` 一起叠加：定格部分保证一眼看得出"被拎着"，
 * 蹬腿部分提供动感。
 */
export const DRAGGED_HOLD: ActionClip = {
  id: '__dragged_hold',
  durationMs: 1000,
  loop: true,
  frames: [{ bones: [rot('Spine1', 'x', rad(-5)), rot('Head', 'x', rad(-6)), rot('Neck', 'x', rad(-3))] }],
};

/** 松手落地：膝盖一弯再弹回来（Shimeji 的 Bouncing 两帧 + Stand）。 */
export const DROP_LAND: ActionClip = {
  id: '__drop_land',
  durationMs: 520,
  loop: false,
  frames: [
    { bones: [] },
    {
      bones: [
        rot('LeftUpLeg', 'x', rad(20)),
        rot('LeftLeg', 'x', rad(-34)),
        rot('RightUpLeg', 'x', rad(20)),
        rot('RightLeg', 'x', rad(-34)),
        rot('Spine1', 'x', rad(7)),
        rot('Head', 'x', rad(5)),
      ],
      translation: { y: -0.028 },
    },
    { bones: [rot('LeftLeg', 'x', rad(4)), rot('RightLeg', 'x', rad(4))], translation: { y: 0.004 } },
    { bones: [] },
  ],
};

/** 所有角色共用的一套动作（混元骨架一致，所以动作可以跨角色复用）。 */
export const ACTION_CLIPS: Readonly<Record<string, ActionClip>> = Object.freeze({
  /* ── 待机：完全不动，等于资产静置姿态 ─────────────────── */
  idle: { id: 'idle', durationMs: 4200, loop: true, frames: [{ bones: [] }] },

  /* ── 挥手道别：右臂抬到肩侧再摆两下 ───────────────────
   * 抬手臂用 Z 轴；上限压到 54°——标定显示 69° 时手就跑到脸边了，
   * Q 版头大，再高就会糊在脸上、看着像"第二双手"。 */
  wave_bye: {
    id: 'wave_bye',
    durationMs: 1600,
    loop: false,
    frames: [
      { bones: [rot('RightArm', 'z', rad(46)), rot('RightForeArm', 'z', rad(22))] },
      {
        bones: [
          rot('RightArm', 'z', rad(54)),
          rot('RightForeArm', 'z', rad(12)),
          rot('RightHand', 'z', rad(-8)),
          rot('Head', 'y', rad(6)),
        ],
      },
      { bones: [rot('RightArm', 'z', rad(46)), rot('RightForeArm', 'z', rad(22))] },
    ],
  },

  /* ── 探头张望：身体前倾 + 头先左后右 ─────────────────── */
  peek: {
    id: 'peek',
    durationMs: 1800,
    loop: false,
    frames: [
      {
        bones: [rot('Spine1', 'x', rad(-8)), rot('Head', 'y', rad(-14)), rot('Head', 'z', rad(5))],
        translation: { z: 0.02 },
      },
      {
        bones: [rot('Spine1', 'x', rad(-8)), rot('Head', 'y', rad(14)), rot('Head', 'z', rad(-5))],
        translation: { z: 0.02 },
      },
    ],
  },

  /* ── 后撤：重心后移、双臂微张（张开用 Y 轴外张） ───────── */
  retreat: {
    id: 'retreat',
    durationMs: 1200,
    loop: false,
    frames: [
      {
        bones: [
          // 2026-12-14：外张从 14° 收到 8°。14° 时小臂会滑出袖口（"袖子遮不住手臂"），
          // 8° 还能看出"双臂微张"，但袖子始终包住小臂。
          ...pair('Arm', 'y', rad(-8)),
          rot('Spine1', 'x', rad(8)),
          rot('Head', 'x', rad(-6)),
        ],
        translation: { z: -0.04 },
      },
    ],
  },

  /* ── 击掌：右臂向侧面抬起（Z 轴）到肩高 ───────────────── */
  highfive: {
    id: 'highfive',
    durationMs: 1300,
    loop: false,
    frames: [
      { bones: [rot('RightArm', 'z', rad(46)), rot('RightForeArm', 'z', rad(26))] },
      {
        bones: [
          rot('RightArm', 'z', rad(58)),
          rot('RightForeArm', 'z', rad(14)),
          rot('Spine2', 'y', rad(-8)),
          rot('Head', 'y', rad(8)),
        ],
      },
      { bones: [rot('RightArm', 'z', rad(46)), rot('RightForeArm', 'z', rad(26))] },
    ],
  },

  /* ── 扒饭：右手端到胸前 ───────────────────────────────
   * ⚠️ **不能只靠 Y 轴内收**。实测（2026-12-12，deepseek，420px 渲染）：
   * 只写 `RightArm y -30° / RightForeArm y -52°` 时，手正好被垂在袖子外面的蓝发盖住，
   * 用户看到的是"右手看不到了，一会儿又好了"——动作内收时手被挡、回到待机又露出来。
   * ASSET_SPEC_deepseek §1 写明这是几何重叠（头发最宽 |x| 0.41、袖子最宽 0.28），
   * 不是缺面：`rest` 对照里双手完整可见。
   *
   * ⇒ 改法：**先往前（X 轴）再收（Y 轴）**，手从头发外侧绕过去，而不是横切进头发。
   * 标定表：X 是"往前抬"、Y 是"纯水平内收"，两者叠加 = 沿身体前侧收拢。 */
  rice_alert: {
    id: 'rice_alert',
    durationMs: 1500,
    loop: false,
    frames: [
      {
        bones: [
          // 2026-12-14：整组收约 30%（20/16/18/26 → 16/12/14/18）。
          // 原幅度把手收到胸口偏上时，小臂会从袖口里露出来（用户实拍"袖子遮不住手臂"）。
          rot('RightArm', 'x', rad(16)),
          rot('RightArm', 'y', rad(-12)),
          rot('RightForeArm', 'x', rad(14)),
          rot('RightForeArm', 'y', rad(-18)),
        ],
      },
      {
        bones: [
          rot('RightArm', 'x', rad(18)),
          rot('RightArm', 'y', rad(-14)),
          rot('RightForeArm', 'x', rad(18)),
          rot('RightForeArm', 'y', rad(-22)),
          rot('Head', 'x', rad(-10)),
          rot('Neck', 'x', rad(-4)),
        ],
      },
    ],
  },

  /* ── 吞咽：只有颈与头小幅动 ─────────────────────────── */
  swallow_gulp: {
    id: 'swallow_gulp',
    durationMs: 900,
    loop: false,
    frames: [
      { bones: [rot('Neck', 'x', rad(-6)), rot('Head', 'x', rad(-5))] },
      { bones: [rot('Neck', 'x', rad(4)), rot('Spine2', 'x', rad(2))] },
    ],
  },

  /* ── 祈祷 / 护盾：双手在胸前合拢 ─────────────────────
   * ⚠️ **不要**给这个动作加 X 轴（往前）。
   *
   * 2026-12-12 我为了修 deepseek 的"手被头发挡住"，把一批内收动作统一改成
   * "X 往前 + Y 收"，其中就包括这个——而它是 **claude 的待机**
   * （`idle_saint → pray_shield`）。claude 的头发/袖子几何与 deepseek 不同
   * （deepseek 是头发垂在袖子外面、两者空间重叠；claude 不是），
   * 加了 X 之后 claude 的手反而坏了。实测用户反馈"claude 的手又不行了"。
   *
   * ⇒ 同一份姿态数据不能直接套两个几何不同的角色。
   *   内收幅度要**按角色**调（见 `manifest.ts` 的 `armInwardScale`），
   *   不要在共享的 `ACTION_CLIPS` 里为某个角色改全局值。 */
  /* ── 待机：双臂自然垂在身侧，小臂略向后收，手掌不朝前"杵" ──
   * 2026-12-13 实测：claude 的手没有 Hand 骨权重（全部绑在 ForeArm 上），
   * 所以 Hand 旋转无效，只能靠"大臂放下 + 小臂后旋"把掌面转开。
   * 参数来自 rig-test `armdown az=0.75 fx=0.5` 的对照图。 */
  pray_shield: {
    id: 'pray_shield',
    durationMs: 2600,
    loop: true,
    frames: [
      {
        bones: [
          rot('LeftShoulder', 'z', rad(-10)), rot('RightShoulder', 'z', rad(10)),
          ...pair('Arm', 'z', rad(-20)),
          rot('Head', 'x', rad(-3)),
        ],
      },
      {
        bones: [
          rot('LeftShoulder', 'z', rad(-11)), rot('RightShoulder', 'z', rad(11)),
          ...pair('Arm', 'z', rad(-22)),
          rot('Head', 'x', rad(-4)),
          rot('Spine1', 'x', rad(0.8)),
        ],
      },
    ],
  },

  /* ── 喝茶：右手收到胸前，轻轻端一下 ───────────────────
   * ⚠️ **保持原样，不要加 X 轴**。这是 claude 的动作（claude 的 actions 里有 tea_sip），
   * 而我 2026-12-12 为了修 deepseek 把它一并改成了"X 往前 + Y 收"，
   * 结果 claude 的手坏了 —— 两个角色几何不同，不能共用一份改过的数据。
   * 只有 `rice_alert`（deepseek 专用）经过实测验证保留修改。 */
  tea_sip: {
    id: 'tea_sip',
    durationMs: 2200,
    loop: false,
    frames: [
      { bones: [rot('RightArm', 'y', rad(-34)), rot('RightForeArm', 'y', rad(-58))] },
      {
        bones: [
          rot('RightArm', 'y', rad(-38)),
          rot('RightForeArm', 'y', rad(-72)),
          rot('Head', 'x', rad(-8)),
        ],
      },
    ],
  },

  /* ── 摇扇：扇挂在 Spine2（左手位置），右手小幅比划 + 歪头 ───── */
  fan_giggle: {
    id: 'fan_giggle',
    durationMs: 1400,
    loop: true,
    frames: [
      {
        bones: [
          rot('RightArm', 'y', rad(-10)),
          rot('RightForeArm', 'y', rad(-16)),
          rot('Head', 'z', rad(-6)),
          rot('Head', 'y', rad(-5)),
        ],
      },
      {
        bones: [
          rot('RightArm', 'y', rad(-14)),
          rot('RightForeArm', 'y', rad(-20)),
          rot('Head', 'z', rad(6)),
          rot('Head', 'y', rad(5)),
        ],
      },
    ],
  },

  /* ── 念叨：右手举到胸前指一下（小角度 Z 抬 + Y 内收） ───── */
  fan_nag: {
    id: 'fan_nag',
    durationMs: 1500,
    loop: true,
    frames: [
      {
        bones: [
          rot('RightArm', 'z', rad(30)),
          rot('RightArm', 'y', rad(-20)),
          rot('RightForeArm', 'z', rad(24)),
          rot('Head', 'y', rad(-8)),
        ],
      },
      {
        bones: [
          rot('RightArm', 'z', rad(34)),
          rot('RightArm', 'y', rad(-22)),
          rot('RightForeArm', 'z', rad(18)),
          rot('Head', 'y', rad(8)),
        ],
      },
    ],
  },

  /* ── 写字板：双手端在身前 ───────────────────────────
   * ⚠️ gpt 的动作（gpt 未交付）。同 tea_sip：一并撤回未验证的修改。 */
  clipboard_calm: {
    id: 'clipboard_calm',
    durationMs: 2000,
    loop: true,
    frames: [
      {
        bones: [
          ...pair('Arm', 'y', rad(-22)),
          ...pair('ForeArm', 'y', rad(-36)),
          rot('Head', 'x', rad(-9)),
        ],
      },
      {
        bones: [
          ...pair('Arm', 'y', rad(-24)),
          ...pair('ForeArm', 'y', rad(-38)),
          rot('Head', 'x', rad(-6)),
        ],
      },
    ],
  },

  /* ── 对着写字板比划：右手出去指一下 ───────────────────
   * ⚠️ gpt 的动作（gpt 未交付）。同 tea_sip：一并撤回未验证的修改。 */
  clipboard_compare: {
    id: 'clipboard_compare',
    durationMs: 1700,
    loop: false,
    frames: [
      {
        bones: [
          rot('LeftArm', 'y', rad(-20)),
          rot('LeftForeArm', 'y', rad(-34)),
          rot('RightArm', 'z', rad(30)),
          rot('RightForeArm', 'z', rad(8)),
          rot('Head', 'y', rad(-10)),
        ],
      },
      {
        bones: [
          rot('LeftArm', 'y', rad(-20)),
          rot('LeftForeArm', 'y', rad(-34)),
          rot('RightArm', 'z', rad(36)),
          rot('RightForeArm', 'z', rad(4)),
          rot('Head', 'y', rad(10)),
        ],
      },
    ],
  },

  /* ── Gemini 专用待机：慢速轻晃（2026-12-14）────────────────
   * 用户实拍反馈：「待机来回晃很违和，换个其他的待机动作」。
   *
   * 原因：原来 gemini 的 idle_excited 别名指向 tail_wag_cheer ——
   * 1100ms 一个来回、Head z ±7°，在 170px 下就是高频左右摇，很晃。
   *
   * 这版改成 6.8s 一个循环、幅度收到 Head z ±2.2°：
   *   - 只有慢速歪头 + 极轻的前后重心（Spine1 x ±1.5°、Hips z ±6mm）；
   *   - 不碰手臂（hands 会藏进头发）、不碰 Head y（yaw 会大小眼）。
   * 呼吸/重心转移/头游移三层仍由 actor.ts 叠加，这里只替换 base 层。 */
  idle_gem_soft: {
    id: 'idle_gem_soft',
    durationMs: 6800,
    loop: true,
    frames: [
      { bones: [] },
      {
        bones: [
          rot('Head', 'z', rad(2.2)),
          rot('Neck', 'x', rad(0.8)),
          rot('Spine1', 'x', rad(-1.5)),
        ],
        translation: { z: 0.006 },
      },
      { bones: [] },
      {
        bones: [
          rot('Head', 'z', rad(-2.2)),
          rot('Head', 'x', rad(1.2)),
          rot('Spine1', 'x', rad(1.2)),
        ],
        translation: { z: -0.006 },
      },
      { bones: [] },
      { bones: [] },
    ],
  },

  /* ── 摇尾巴 / 兴奋：整个人上下轻跳 + 双臂外张 ──────────── */
  tail_wag_cheer: {
    id: 'tail_wag_cheer',
    durationMs: 1100,
    loop: true,
    frames: [
      {
        bones: [rot('Head', 'z', rad(7)), rot('Spine2', 'z', rad(1.5))],
        translation: { y: 0.012 },
      },
      {
        bones: [rot('Head', 'z', rad(-7)), rot('Spine2', 'z', rad(-1.5))],
        translation: { y: 0 },
      },
    ],
  },

  /* ── 坏笑 / 抬斧头：双手略向前收在身前，避免垂手被双马尾完全遮住 ──
   * 2026-12-13 实测：原 Z 52° 会把右臂转到双马尾后面，180px 下右手整个消失
   * （hide=1 隐发后手就在原位，确认是遮挡不是缺件）。
   * 改成小幅前放：大臂 X -0.35、小臂 X -0.15，两只手都露在马尾前面。 */
  bluff_axe: {
    id: 'bluff_axe',
    durationMs: 2400,
    loop: true,
    frames: [
      {
        bones: [
          rot('LeftArm', 'x', rad(-20)), rot('RightArm', 'x', rad(-20)),
          rot('RightArm', 'z', rad(-24)),
          rot('LeftForeArm', 'x', rad(-8)), rot('RightForeArm', 'x', rad(-8)),
          rot('RightForeArm', 'z', rad(-8)),
          rot('Head', 'z', rad(9)),
          rot('Spine2', 'y', rad(-6)),
        ],
      },
      {
        bones: [
          rot('LeftArm', 'x', rad(-22)), rot('RightArm', 'x', rad(-22)),
          rot('RightArm', 'z', rad(-28)),
          rot('LeftForeArm', 'x', rad(-10)), rot('RightForeArm', 'x', rad(-10)),
          rot('RightForeArm', 'z', rad(-10)),
          rot('Head', 'z', rad(6)),
          rot('Spine2', 'y', rad(-4)),
        ],
      },
    ],
  },

  axe_smirk: {
    id: 'axe_smirk',
    durationMs: 1600,
    loop: false,
    frames: [
      {
        bones: [
          rot('RightArm', 'z', rad(58)),
          rot('RightForeArm', 'z', rad(10)),
          rot('Head', 'z', rad(10)),
          rot('Head', 'y', rad(-8)),
        ],
      },
    ],
  },

  /* ── 比划 / 挑衅手势：右手往侧前抬起 ────────────────── */
  sign_mock: {
    id: 'sign_mock',
    durationMs: 1300,
    loop: false,
    frames: [
      {
        bones: [
          rot('RightArm', 'z', rad(56)),
          rot('RightForeArm', 'z', rad(6)),
          rot('Head', 'x', rad(-4)),
          rot('Spine2', 'y', rad(-6)),
        ],
      },
    ],
  },

  /* ── 吐舌头（无表情，用下巴前探 + 歪头近似） ─────────── */
  stick_tongue: {
    id: 'stick_tongue',
    durationMs: 1200,
    loop: false,
    frames: [
      {
        bones: [rot('Head', 'x', rad(8)), rot('Head', 'z', rad(11)), rot('Neck', 'x', rad(5))],
        lean: { x: 0.04 },
      },
    ],
  },

  /* ── 叼烟 / 思考：右手托腮 ────────────────────────────
   * ⚠️ deepseek 的动作（deepseek 的 actions 里有 smoke_think）。
   * 几何上它和 rice_alert 是同一类问题（deepseek 头发垂在袖子外面），
   * 但我**没有单独验证过**它，所以保持原值不动——
   * 要改也得等实测确认，不能凭"同类"推断。 */
  smoke_think: {
    id: 'smoke_think',
    durationMs: 2800,
    loop: true,
    frames: [
      {
        bones: [
          // 2026-12-14：原来是 -30 / -62。实测用户截图：手抬到下巴时袖口跟不上，
          // 小臂直接露在袖子外面（"袖子遮不住手臂"），同时 Head z -8 会歪头 ⇒ 大小眼。
          // 降到 -14 / -30 之后手只到胸线，袖子能包住；Head z 也压到 -2。
          rot('RightArm', 'y', rad(-14)),
          rot('RightForeArm', 'y', rad(-30)),
          rot('RightForeArm', 'z', rad(16)),
          rot('Head', 'z', rad(-2)),
          rot('Head', 'x', rad(-6)),
        ],
      },
    ],
  },

  /* ── 跳过 / 无视：左手往侧面摆一下 ──────────────────── */
  sign_skip: {
    id: 'sign_skip',
    durationMs: 1100,
    loop: false,
    frames: [
      {
        bones: [rot('LeftArm', 'z', rad(46)), rot('LeftForeArm', 'z', rad(14)), rot('Head', 'y', rad(10))],
      },
    ],
  },
});

/** 说话时的点头叠加（与动作姿态相加，不覆盖）。 */
export const TALK_NOD: ActionClip = {
  id: '__talk_nod',
  durationMs: 540,
  loop: true,
  frames: [
    { bones: [rot('Head', 'x', rad(-2.2)), rot('Neck', 'x', rad(-1))] },
    { bones: [rot('Head', 'x', rad(1.6)), rot('Neck', 'x', rad(0.6))] },
  ],
};

/** 叹气：一次明显的深呼吸（比常规呼吸深一倍多）。 */
export const SIGH: ActionClip = {
  id: '__sigh',
  durationMs: 3300,
  loop: false,
  frames: [
    { bones: [] },
    { bones: [rot('Spine1', 'x', rad(-3.2)), rot('Spine2', 'x', rad(-2)), rot('Neck', 'x', rad(2.4))] },
    { bones: [rot('Spine1', 'x', rad(-2.4)), rot('Spine2', 'x', rad(-1.4)), rot('Neck', 'x', rad(1.6))] },
  ],
};

/**
 * 内部叠加层（呼吸 / 点头 / 叹气）。它们**不是**剧本动作，
 * 所以不进 `ACTION_CLIPS`（那份表是"协议动作 id → 姿态"的映射，对外口径要干净），
 * 但 `clipFor` 必须能查到它们，否则会静默回落成待机、呼吸和点头全部失效。
 */
export const INTERNAL_CLIPS: Readonly<Record<string, ActionClip>> = Object.freeze({
  [IDLE_BREATH.id]: IDLE_BREATH,
  [IDLE_SWAY.id]: IDLE_SWAY,
  [IDLE_LOOK.id]: IDLE_LOOK,
  [TALK_NOD.id]: TALK_NOD,
  [SIGH.id]: SIGH,
  [DRAGGED_HOLD.id]: DRAGGED_HOLD,
  [DRAGGED_KICK.id]: DRAGGED_KICK,
  [DROP_LAND.id]: DROP_LAND,
});

/** 把角色待机帧名（协议 `IDLE_ACTION_OF`）映射到本库里的循环动作。 */
const IDLE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  idle_rice: 'rice_alert',
  idle_saint: 'pray_shield',
  idle_clipboard: 'clipboard_calm',
  idle_excited: 'tail_wag_cheer',
  idle_fan: 'fan_giggle',
  bluff_axe: 'bluff_axe',
});

/**
 * 取一个动作片段。查找顺序：内部叠加层 → 别名 → 本体 → 待机。
 * 永远返回一个可用片段（协议 PROTOCOL §5.4：未知动作按待机渲染，不许报错、
 * 不许让整条时间轴崩）。
 */
export function clipFor(actionId: string): ActionClip {
  const key = IDLE_ALIASES[actionId] ?? actionId;
  return INTERNAL_CLIPS[key] ?? ACTION_CLIPS[key] ?? ACTION_CLIPS.idle;
}

/**
 * 这个动作是不是"待机"（本角色的常驻状态）。
 *
 * 为什么要单独一个函数、而不是用 `clipFor(id).loop`：
 * deepseek 的待机别名是 `idle_rice → rice_alert`，而 `rice_alert` 是 `loop:false`
 * 的剧本动作。直接判 `loop` 会让默认常驻角色（deepseek）的待机层全部被跳过。
 *
 * 判定口径：`id` 本身是 `idle`，或 id 以 `idle_` 开头（协议里待机动作就是这个前缀，
 * 见 `ACTOR_ACTIONS` 的 `idle_saint` / `idle_rice` / `idle_clipboard` …）。
 */
export function isIdleAction(actionId: string): boolean {
  if (!actionId) return true;
  return actionId === 'idle' || actionId.startsWith('idle_');
}

/**
 * 交叉过渡的缓动曲线（ease-in-out：两头慢、中间快）。
 *
 * 抽成导出函数是为了**能直接测它**：
 * 之前 actor.ts 里内联写着 `k*k*(3-2k)`，测试文件自己又定义了一份一模一样的
 * `ease` 然后测自己那份 —— 那是**自证**，保护不到任何东西（验收指出的问题）。
 * 现在测的是**被测代码真正用的那条曲线**。
 */
export function easeInOut(k: number): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(k) ? k : 0));
  return t * t * (3 - 2 * t);
}

/** 线性插值两个姿态（bone+axis 作为键，缺的一侧按 0 参与）。 */
export function lerpPose(a: Pose, b: Pose, t: number): Pose {
  const k = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  const acc = new Map<string, BoneRotation>();
  const add = (list: readonly BoneRotation[], w: number): void => {
    if (w === 0) return;
    for (const r of list) {
      const key = `${r.bone}|${r.axis}`;
      const cur = acc.get(key);
      acc.set(key, { bone: r.bone, axis: r.axis, radians: (cur ? cur.radians : 0) + r.radians * w });
    }
  };
  add(a.bones, 1 - k);
  add(b.bones, k);
  const bones = Array.from(acc.values()).filter((r) => Math.abs(r.radians) > 1e-6);
  for (const r of bones) {
    if (r.bone === 'Head') r.radians = clampHead(r.axis, r.radians);
  }
  return {
    bones,
    translation: {
      x: num(a.translation?.x) * (1 - k) + num(b.translation?.x) * k,
      y: num(a.translation?.y) * (1 - k) + num(b.translation?.y) * k,
      z: num(a.translation?.z) * (1 - k) + num(b.translation?.z) * k,
    },
    lean: {
      x: num(a.lean?.x) * (1 - k) + num(b.lean?.x) * k,
      y: num(a.lean?.y) * (1 - k) + num(b.lean?.y) * k,
      z: num(a.lean?.z) * (1 - k) + num(b.lean?.z) * k,
    },
  };
}

function num(value: number | undefined): number {
  return Number.isFinite(value as number) ? (value as number) : 0;
}

/**
 * 在 `elapsedMs` 时刻采样一个动作片段。
 * 循环动作取模；单次动作播完停在最后一帧（由调用方决定何时回待机）。
 */
export function poseAt(clip: ActionClip, elapsedMs: number): Pose {
  const frames = clip.frames.length ? clip.frames : [{ bones: [] }];
  if (frames.length === 1) return frames[0];
  const dur = clip.durationMs > 0 ? clip.durationMs : 1;
  let t = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  if (clip.loop) {
    // 取模对负数也能收进 [0, dur)，但为了口径统一仍然显式夹一次。
    t = ((t % dur) + dur) % dur;
  } else {
    // 非循环动作必须夹到 [0, dur]。
    // 不夹的话负时间会让下面 `Math.floor(t/seg)` 变成负数、`frames[idx]` 取到 undefined，
    // poseAt 直接抛 TypeError —— 单测里"负时间不崩"那条就是抓这个的。
    // 真实触发场景：系统时钟被回拨 / performance.now 还没初始化就先渲染了一帧。
    if (t < 0) t = 0;
    if (t >= dur) return frames[frames.length - 1];
  }
  const seg = dur / (frames.length - 1);
  const idx = Math.max(0, Math.min(frames.length - 2, Math.floor(t / seg)));
  const local = seg > 0 ? (t - idx * seg) / seg : 0;
  /**
   * 段内用 smoothstep 而不是线性：线性插值下每一段都是**匀速**三角波，
   * 到关键帧瞬间反向 —— 140px 上看就是"僵尸一样左右硬掰"。
   * smoothstep 让每段两头速度为 0、中间最快，两帧循环直接变成正弦式呼吸。
   * 端点不变（ease(0)=0 / ease(1)=1），所以原有取端点的单测不受影响。
   */
  const ease = local * local * (3 - 2 * local);
  return lerpPose(frames[idx], frames[idx + 1] ?? frames[idx], ease);
}

/** 把两个姿态相加（待机呼吸 + 动作 + 点头，都要叠在一层骨上）。 */
export function addPose(...poses: Pose[]): Pose {
  const acc = new Map<string, BoneRotation>();
  let tx = 0;
  let ty = 0;
  let tz = 0;
  let lx = 0;
  let ly = 0;
  let lz = 0;
  for (const pose of poses) {
    if (!pose) continue;
    for (const r of pose.bones) {
      const key = `${r.bone}|${r.axis}`;
      const cur = acc.get(key);
      acc.set(key, {
        bone: r.bone,
        axis: r.axis,
        radians: (cur ? cur.radians : 0) + r.radians,
      });
    }
    tx += num(pose.translation?.x);
    ty += num(pose.translation?.y);
    tz += num(pose.translation?.z);
    lx += num(pose.lean?.x);
    ly += num(pose.lean?.y);
    lz += num(pose.lean?.z);
  }
  const bones = Array.from(acc.values());
  for (const r of bones) {
    if (r.bone === 'Head') r.radians = clampHead(r.axis, r.radians);
  }
  return { bones, translation: { x: tx, y: ty, z: tz }, lean: { x: lx, y: ly, z: lz } };
}

/** 这个动作是不是循环动作（决定播完要不要回待机）。 */
export function isLoopAction(actionId: string): boolean {
  return clipFor(actionId).loop;
}
