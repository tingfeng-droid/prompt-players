/**
 * stage3d/actor.ts — 单个 3D 角色的运行时（three 装配 + 骨骼驱动 + 屏幕换算）。
 *
 * 关键设计决定与原因：
 *
 * 1. **骨架直接吃旋转，不手算 LBS**。资产的 IBM 与骨架自洽
 *    （ASSET_SPEC：静置蒙皮误差 0.07 µm），交给 three 的 GPU skinning 即可。
 *    这套资产**没有内置动画、没有 morph target**，所以动作全部由 `pose.ts` 给角度。
 *
 * 2. **位移与倾斜施加在"父节点"上，不碰 root 骨**。
 *    ASSET_SPEC §五 的约束：转 root 骨只动骨不动网格，等于把骨头从肉里拽出来。
 *    ⇒ 每个角色是 `group > (mesh, root骨)`，只动 `group`。
 *
 * 3. **同一根骨的多轴旋转要先合成再赋值**。姿态库里 `Head` 常同时带 Y（转头）与
 *    Z（歪头），如果逐个 axis 直接 `quaternion.copy(...)`，后一个会把前一个冲掉——
 *    表现是"歪头没了"这种静默 bug。⇒ 先按骨聚合，再用 `setFromEuler` 一次生成。
 *
 * 4. **屏幕像素 ↔ 世界单位由摄像机统一换算**，与 `stage.ts` 的正交相机口径一致（见该文件）。
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';

import type { ActorId } from '@dsh-stage/protocol';

import type { Actor3DAsset } from './manifest';
import { modelUrlOf, propUrlOf } from './manifest';
import { addPose, clipFor, easeInOut, isIdleAction, lerpPose, poseAt, type BoneRotation, type Pose } from './pose';

export interface Actor3DOptions {
  asset: Actor3DAsset;
  /** 场景根（由 stage.ts 建立，多人共用一份）。 */
  scene: THREE.Scene;
  /** 详细日志（诊断用）。 */
  verbose?: boolean;
}

/** 舞台给一个角色分配的几何信息（单位：CSS px）。 */
export interface StageRect {
  /** 角色框左边缘相对舞台左边缘。 */
  left: number;
  /** 角色框宽高（正方形）。 */
  size: number;
  /** 舞台可视高度。 */
  stageHeight: number;
  /** 舞台可视宽度（用于把屏幕 x 换算成世界 x）。 */
  stageWidth: number;
  /** 世界单位 / CSS px。由 stage.ts 的相机按画布高度算出来。 */
  worldPerPx: number;
}

/** 自检用的度量快照。数值口径不对时靠它定位，不靠猜。 */
export interface ActorMetrics {
  modelHeightM: number;
  modelMinY: number;
  modelCenterX: number;
  scale: number;
  worldX: number;
  worldY: number;
  stageHeight: number;
  boxTopPx: number;
  /** 若干关键骨当前四元数（自检判断"骨骼到底动没动"）。 */
  bones: Record<string, [number, number, number, number]>;
  /**
   * 关键骨的**世界坐标**（米）。这是判断"手有没有跑到头上去"的客观依据：
   * 只看四元数看不出手在哪，只看图片又容易看错（我先看错过一次）。
   */
  boneWorld: Record<string, [number, number, number]>;
  /**
   * glTF 根节点（`gltf.scene`）自带的变换。
   *
   * 查"角色被画了两遍"时必须看它：多出来的那一层就是 glb 自带的根 Group，
   * 它带自己的 position/scale，叠在我的 group 上就变成两个身影。
   */
  gltfRoot: {
    px: number;
    py: number;
    pz: number;
    rx: number;
    ry: number;
    rz: number;
    sx: number;
    sy: number;
    sz: number;
  };
}

export interface Actor3D {
  readonly actor: ActorId;
  readonly asset: Actor3DAsset;
  /** 资产是否真的加载成功（false 时画占位）。 */
  readonly loaded: boolean;
  /** 加载错误消息（正常为 null）。 */
  readonly error: string | null;

  /** 按舞台几何摆位（换尺寸、换人数都会重调）。 */
  setStageRect(rect: StageRect): void;

  /** 播一个动作。未知 id 已由 manifest 过滤，仍会回落待机（永不抛）。 */
  play(actionId: string): void;
  currentAction(): string;
  /** 说话开关（叠加点头）。 */
  setTalking(on: boolean): void;
  /** 叹气开关（3D 层叠 `__sigh`；2D 用 CSS 动画）。 */
  setSigh(on: boolean): void;
  /** 自检用：头发淡出状态（分件资产才有）。 */
  hairState(): {
    hasHair: boolean;
    material: string;
    fade: number;
    hit: boolean;
    opacity: number;
    hasBox: boolean;
    box?: { min: number[]; max: number[] };
    hands?: Record<string, number[]>;
  };

  /**
   * 被鼠标拎起来：true 时叠加"悬空 + 蹬腿"，并接收窗口速度驱动的惯性倾斜。
   *
   * 惯性按 MateEngine 的弹簧口径（`AvatarSwayController`）：
   * 水平速度 × 0.25 → Z 倾斜、上限 25°；垂直速度 × 0.15 → X 倾斜、上限 12°；
   * 弹簧频率 2.6Hz、阻尼比 0.35（欠阻尼，所以松手后会回弹几下）。
   * `vx` / `vy` 是**窗口速度**（CSS px/s），由窗口层在拖动时逐帧喂进来。
   */
  setDragged(on: boolean): void;
  /** 光标方向（-1..1，相对舞台中心），用于"角色看向光标"。 */
  setCursorDir(x: number, y: number): void;
  /** 喂拖动惯性（窗口速度，CSS px/s）。不拖时传 0 或不调。 */
  feedDragVelocity(vx: number, vy: number): void;
  /** 松手：播一次落地缓冲（不循环，播完回待机）。 */
  land(): void;

  /** 每帧推进。时间由调用方给，便于测试与暂停。 */
  update(nowMs: number): void;

  /** 命中判定：(localX, localY) 是相对角色框左上角的 CSS px。 */
  hitTestLocal(localX: number, localY: number): boolean;

  /** 自检用的度量快照（包围盒、缩放、世界坐标、关键骨四元数）。 */
  metrics(): ActorMetrics;

  /**
   * 标定用：把指定骨绕某轴转给定弧度，然后读关键骨的世界坐标。
   *
   * 为什么要这个入口：混元导出的骨架里，每根骨的局部坐标系朝向不一定与世界轴一致，
   * "绕 X 转 = 抬手"这种直觉在这套资产上是否成立**必须实测**。
   * 我此前凭直觉把手臂写成绕 Z 轴，结果手被横着甩到了耳侧——
   * 这类错误光看代码看不出来，只能量。
   */
  probeBone(
    boneName: string,
    axis: 'x' | 'y' | 'z',
    radians: number,
  ): Record<string, [number, number, number]> | null;

  /** 自检用：跳过姿态驱动，直接把骨架留成资产原始静置姿态（连呼吸都不叠）。 */
  freezeRest(on: boolean): void;
  /**
   * 自检用：这一组实体在场景里的世界坐标与可见性。
   * 查"角色被画了两遍/位置不对"时能一眼看出它到底在哪儿。
   */
  debugGroup(): {
    name: string;
    visible: boolean;
    x: number;
    y: number;
    z: number;
    scale: number;
    rectLeft: number;
    rectSize: number;
    stageWidth: number;
    stageHeight: number;
    loaded: boolean;
  } | null;
  setVisible(on: boolean): void;
  /** 当前是否可见（隐藏的角色不参与命中）。 */
  isVisible(): boolean;
  dispose(): void;
}

const UNIT_X = new THREE.Vector3(1, 0, 0);
const UNIT_Y = new THREE.Vector3(0, 1, 0);
const UNIT_Z = new THREE.Vector3(0, 0, 1);

/**
 * 动作交叉过渡时长（毫秒）。
 *
 * 调研口径：MateEngine 切待机 3 秒（`IDLE_TRANSITION_TIME = 3f`）、
 * three-vrm-utils 的 `fadeTime` 默认 0.3 秒。
 * 取 0.9 秒：3 秒对 140px 的小角色太慢（看着像卡住而不是在过渡），
 * 0.3 秒又短到几乎看不出来（等于没做）。
 */
const TRANSITION_MS = 900;

const loader = new GLTFLoader();
/** 已加载的 glb 源场景缓存：URL → 场景。六个角色共用一份时只解析一次。 */
const sourceCache = new Map<string, Promise<THREE.Object3D>>();

/**
 * 卡通描边开关 + 外壳材质工厂（反向外壳 / inverted hull）。
 *
 * 2026-12-14 00:1x 用户连续三轮"还是虚"。真机原件和他给的截图我都放大到 7 倍逐像素看过：
 * 边缘是硬的，不是糊；问题在**140px 上信息量太少**（脸 36px、眼 11px），
 * 而人眼判断"清不清楚"在这个尺度上主要看**轮廓**。
 * 所以给角色套一圈深藏青细描边——Q 版的通行做法，轮廓变硬，观感立刻"清楚"，
 * 不动贴图、不动尺寸、不动资产。
 *
 * 厚度 0.0065（模型单位，身高 1.157 m ↔ 屏幕约 128px ⇒ 1px≈0.009m）≈0.7 CSS px，
 * 2 倍超采样后约 1.4 设备像素，刚好是一条线而不是一圈黑边。
 */
const OUTLINE_ENABLED = true;
const OUTLINE_THICKNESS_M = 0.0065;

/**
 * 拖动时的"被拎起来"造型（双臂举高 + 蹬腿）也一并关掉。
 *
 * 2026-12-14 用户口径：这套资产**没有配套动画**，所有靠 `pose.ts` 硬摆角度的姿势
 * 都会把袖口从手臂上撕开（袖口是独立网格）。拖拽只保留位移本身，
 * 不再做任何造型，免得"一拖就崩"。
 */
const DRAG_POSE_ENABLED = false;
function makeOutlineMaterial(): THREE.Material {
  const mat = new THREE.MeshBasicMaterial({
    color: 0x1b2440,
    side: THREE.BackSide,
    // 外壳只画背面，不能写入深度，否则会啃掉主体边缘。
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  mat.onBeforeCompile = (shader) => {
    // `normal` 是内置 attribute；在 begin_vertex 之后加偏移，
    // 后面的 <skinning_vertex> 会把它按骨骼一起蒙皮，所以动作时描边跟着走。
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\n  transformed += normalize(normal) * ${OUTLINE_THICKNESS_M.toFixed(4)};`,
    );
  };
  return mat;
}

function loadOnce(url: string): Promise<THREE.Object3D> {
  const hit = sourceCache.get(url);
  if (hit) return hit;
  const task = new Promise<THREE.Object3D>((resolve, reject) => {
    loader.load(
      url,
      (gltf) => resolve(gltf.scene),
      undefined,
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });
  sourceCache.set(url, task);
  // 失败的不留缓存，下次还有机会重试（网络抖动不该永久废掉一个角色）。
  task.catch(() => sourceCache.delete(url));
  return task;
}

/**
 * ⚠️ 本文件**不再有** nowMs() / performance.now()。
 *
 * 以前这里用它记动作起点，而 stage 传进来的是 THREE.Clock 的相对时间，
 * 两套时钟差一整个起点，于是 elapsed = t - startedAt 永远是负数、被夹成 0，
 * **每个动作都卡在首帧**（骨骼在转，但时间永远不动）。
 * 现在所有起点一律用 update(t) 传进来的 t（见 startedAt 处的说明）。
 * 以后若又要"按墙上时钟做点什么"，先想清楚它和渲染时钟是不是同一个。
 */

/**
 * 按光标方向算"注视姿态"（歪头看过去）。
 *
 * ## 为什么是歪头而不是转头
 *
 * 混元骨架的骨轴朝向**与世界轴不对齐**。真机标定（2026-12-13，claude.glb，
 * 量 `Head_end` 的世界坐标变化，1.2 rad）结论：
 *
 * | 骨+轴 | Δx | Δy | 判定 |
 * |---|---|---|---|
 * | `Head +y` | −2.69 | 0 | 真正的偏航（左右转头）—— **幅度只有 2.7（约 3px），140px 尺寸下看不出来** |
 * | `Head +x` | 0 | −18.5 | 俯仰（前后倾） |
 * | `Head +z` | −30.9 | −21.2 | 横滚（歪头）—— **幅度最大** |
 * | `Spine1 +z` | −30.0 | −7.7 | 歪腰 |
 *
 * ⇒ 只能靠 Z 轴的歪头表达"看向一边"。Q 版角色歪头看过去恰好是呆萌的效果。
 *
 * ## 幅度
 *
 * 头歪 6°、腰跟 2.5°、俯仰 2.5°，是硬约束（头骨限幅 ±0.26 rad ≈ ±14.9°，
 * 还要给呼吸/点头/剧本动作留叠加余量）。
 *
 * ## 死区
 *
 * 光标在角色正上方附近（|x| 小）时不歪头——那时候歪头看很别扭。
 *
 * ## 坐标口径
 *
 * `dirX` / `dirY` 都是**相对该角色中心**的方向（-1..1），
 * 且 `dirY` 用的是 **CSS 坐标口径**（y 向下增长）：
 * 光标在角色**上方** ⇒ `dirY` 为**负**。
 */
export function gazePose(dirX: number, dirY: number): Pose {
  const bones: BoneRotation[] = [];
  // ⚠️ NaN 会**穿过** Math.min/Math.max（结果是 NaN），所以必须先判有限性。
  // 不判的话 NaN 会一路进骨骼四元数 ⇒ 整只角色消失。
  const clampDir = (v: number): number => {
    if (!Number.isFinite(v)) return 0;
    return Math.max(-1, Math.min(1, v));
  };
  const tilt = clampDir(dirX);
  const lean = clampDir(dirY);
  const dead = 0.30;
  const x = Math.abs(tilt) < dead ? 0 : (tilt - Math.sign(tilt) * dead) / (1 - dead);
  /**
   * ⚠️ 2026-12-13 23:3x 起**不再用 Head/Neck/Spine 的 z 轴**（歪头跟随）。
   *
   * 原因（用户第三张实拍 + 我自己放大核验）：z 轴是**画面内的歪头**，
   * 头一转，两只眼睛就不在一条水平线上、透视也变 ⇒ 看着"脸扭曲、眼睛一大一小"。
   * 140px 档位这点幅度（4.5°）换不来"在看你"的收益，代价是对称脸。
   * 现在只保留俯仰（x，点头/抬头），它对左右眼的影响是对称的。
   */
  if (x !== 0) {
    // 只留一点"脖子略往前探"的反馈，不再歪头。
    bones.push({ bone: 'Neck', axis: 'x', radians: (-0.8 * x * Math.PI) / 180 });
  }
  /**
   * 上下：光标在**上方** ⇒ 轻微抬头。
   *
   * ⚠️ 符号推导（两处约定要对上，错一个就是"抬头变低头"）：
   *   1. `dirY` 的口径是 **CSS 坐标**（y 向下增长）：光标在角色上方 ⇒
   *      `cursorPosY < 舞台中心` ⇒ **dirY 为负**。
   *   2. 标定实测：`Head +x` 让头**往下/往后**（`Head_end` 的 Δy = −18.5），
   *      所以**抬头 = `Head −x`**（角度为负）。
   * ⇒ 光标在上方（dirY<0）要抬头 ⇒ 角度必须为负 ⇒ `radians = +2.5° × dirY`。
   *
   * （之前写成 `-2.5° × dirY`，效果正好反过来：光标在上方反而低头。）
   */
  if (Math.abs(lean) >= dead) {
    const y = (lean - Math.sign(lean) * dead) / (1 - dead);
    // 幅度只给 2.5°：俯仰在这个骨架上是"前后倾"，给多了会像鞠躬。
    bones.push({ bone: 'Head', axis: 'x', radians: (2.5 * y * Math.PI) / 180 });
  }
  return { bones };
}

/** 把一组姿态折算成"每根骨一个欧拉角"。同一根骨多轴要合成，不能逐轴覆盖。 */
function toEulers(pose: Pose): Map<string, THREE.Euler> {
  const acc = new Map<string, THREE.Euler>();
  for (const r of pose.bones) {
    if (!Number.isFinite(r.radians)) continue;
    let e = acc.get(r.bone);
    if (!e) {
      e = new THREE.Euler(0, 0, 0, 'XYZ');
      acc.set(r.bone, e);
    }
    if (r.axis === 'x') e.x += r.radians;
    else if (r.axis === 'y') e.y += r.radians;
    else e.z += r.radians;
  }
  return acc;
}

export async function createActor3D(options: Actor3DOptions): Promise<Actor3D> {
  const { asset, scene, verbose } = options;

  // 父节点：位移与倾斜都加在它身上（约束 2）。模型挂它下面，脚底在 y=0。
  const group = new THREE.Group();
  group.name = `actor:${asset.actor}`;
  scene.add(group);

  let loaded = false;
  let error: string | null = null;
  const bones = new Map<string, THREE.Bone>();
  const restQuat = new Map<string, THREE.Quaternion>();
  /** 载入后算出来的"绕前臂轴扭转"（见 load 里 limbTwistDeg 段），applyPose 每帧都要叠。 */
  const twists: Array<{ bone: THREE.Bone; q: THREE.Quaternion }> = [];
  /** 模型自然高度（米），用于按角色框尺寸换算缩放。 */
  let modelHeightM = asset.heightM;
  /** 模型包围盒最低点（米）。混元资产脚底不一定正好在 y=0，摆位要减掉它，否则悬空。 */
  let modelMinY = 0;
  /** 模型水平中心偏移（米）：混元资产不一定严格居中，摆位时补偿掉。 */
  let modelCenterX = 0;
  /**
   * glTF 根节点（`gltf.scene`）自带的变换。
   *
   * 查"角色被画了两遍"时必须看它：多出来的那一层身影就是 glb 自带的根 Group
   * 叠在我的 group 上造成的。加载失败时保持全零（占位胶囊没有根节点）。
   */
  let gltfRoot: ActorMetrics['gltfRoot'] = {
    px: 0, py: 0, pz: 0,
    rx: 0, ry: 0, rz: 0,
    sx: 1, sy: 1, sz: 1,
  };

  let rect: StageRect = { left: 0, size: 140, stageHeight: 400, stageWidth: 460, worldPerPx: 1 / 400 };
  /** 角色框基位（世界 x），applyLayout 写、applyPose 读，避免每帧累加漂移。 */
  let baseX = 0;
  /** 角色框基位（世界 y）：模型包围盒最低点对齐舞台底边后的位置。 */
  let baseY = 0;
  let visible = true;
  /** 对照实验用：钉死在资产原始静置姿态。 */
  let frozen = false;
  let talking = false;
  /** 正在叹气（3D 层叠 `__sigh`；2D 用 CSS 动画）。 */
  let sighing = false;
  /** 叹气开始时刻（stage 时钟 ms）；null = 没在叹。 */
  let sighAt: number | null = null;
  /** 光标方向（-1..1，相对舞台中心）；驱动"角色看向光标"。 */
  let cursorX = 0;
  let cursorY = 0;
  /**
   * 光标方向的**低通平滑值**。
   *
   * 原来 `gazePose()` 直接吃 `cursorX/Y` 的瞬时值 ⇒ 鼠标一动头立刻甩到新角度，
   * 帧与帧之间是硬跳变（140px 上非常显眼，用户描述"脑袋左右晃像僵尸"）。
   * 这里用一阶低通（时间常数 0.45s）跟过去，相当于人头转动的惯性。
   */
  let gazeXSm = 0;
  let gazeYSm = 0;
  let actionId = asset.idle;
  /**
   * 头发材质（分件资产才有：同一个 mesh 的两个 primitive，M_body / M_hair）。
   *
   * ## 这是什么
   *
   * 资产方 2026-12-13 的答复：把**头发壳**从身体网格里整块分离成独立
   * primitive（`M_hair`），几何与权重完全不动（三角数不变 ⇒ 外观逐像素不变），
   * 于是运行时终于有了"一个可以单独改 alpha 的头发对象"。
   *
   * ## 为什么需要它
   *
   * 此前"手看不见"的根因是：手转到某个位置时**真的在头发后面**（空间重叠），
   * 代码侧只能靠"让手别转进去"绕开，但绕不开所有动作。
   * 有独立头发壳之后 ⇒ **按需淡出头发**，手就从半透的头发里透出来。
   *
   * 淡出不是常驻（会有"玻璃感"），只在手进到发里那段时间淡出。
   */
  let hairMaterial: THREE.MeshStandardMaterial | null = null;
  /** 头发的包围盒（模型局部坐标，米），用来判断手是否落在发区。 */
  let hairBox: THREE.Box3 | null = null;
  /** 当前淡出程度 0..1（0 = 完全不透明，1 = 完全淡出）。 */
  let hairFade = 0;
  /** 淡出目标（0 或 1）；实际值每帧向它逼近 ⇒ 平滑过渡，不是硬切。 */
  let hairFadeTarget = 0;
  /**
   * 头发淡出**总开关**（2026-12-13 夜：关掉）。
   *
   * 关掉的原因（实测，不是猜的）：判据是"手离 Head 骨 ≤ 0.3×身高"，
   * 而 Q 版头身比下手垂在身侧/摆臂时经常就在这个半径内 ⇒ 刘海被淡到 45% 不透明，
   * 半透的刘海盖在脸上，肉眼就是"脸罩了一层灰纱 + 眼睛重影"，而且随手臂摆动时有时无
   * （用户原话"非常非常虚、时好时坏"）。
   * 要恢复这个功能，必须先把判据改成"手**在脸前面**（z 朝向镜头）且落在刘海片附近"，
   * 只在真正"手被头发挡住"的帧才淡，而不是按离头的距离。
   */
  const HAIR_FADE_ENABLED = false;
  /** 头发淡出时的不透明度（当前停用，保留给上面说的精确判据复用）。 */
  const HAIR_FADED_OPACITY = 0.45;
  /** 淡出/淡入的速度（每秒多少）。慢一点才自然。 */
  const HAIR_FADE_SPEED = 4;
  /**
   * ⚠️ 时间口径：**全部用 stage 传进来的 `t`**，不许再调 `nowMs()`。
   *
   * stage.ts 传的是 `THREE.Clock.getElapsedTime() * 1000`（从 0 起的相对毫秒），
   * 而 `performance.now()` 是绝对毫秒，两者差一整个时钟起点。
   * 早期这里用 `nowMs()` 记 `startedAt` / `bornAt`，于是
   * `elapsed = t - startedAt` 永远是负数、被 `Math.max(0, …)` 夹成 0 ——
   * **每个动作都卡在首帧**，呼吸/待机/动作看起来"完全不动"。
   * 这个 bug 特别隐蔽：加载成功、骨骼也在转、只是时间永远是 0。
   *
   * 现在 `startedAt` / `bornAt` 初值用 `null`，第一次 `update(t)` 时按 `t` 初始化，
   * 之后 `play()` / `land()` 用**最近一次 update 的 `t`** 记起点。
   */
  let startedAt: number | null = null;
  let bornAt: number | null = null;
  /** 最近一次 update 收到的 t；play()/land() 用它当起点，保证与渲染时钟同源。 */
  let lastT = 0;
  /**
   * 待机三层的**相位偏移**（毫秒），每个角色随机。
   *
   * 为什么需要：三层待机（呼吸 / 重心转移 / 头部游移）都用 `sinceBorn` 起算，
   * 周期虽互质（4200 / 7400 / 9600）但**起点完全相同** ⇒ 每次呼吸到顶时
   * 三层同时到顶，看起来像"整个人在整体晃"，而不是自然的呼吸。
   *
   * 调研口径：clawd-on-desk 的 idle 池每条带**不同的时长**
   * （idle-look 6500ms / idle-bubble 13500ms / idle-reading 14000ms），
   * 目的正是打散这种整齐感。
   */
  const idlePhaseOffset = Math.random() * 9000;
  /**
   * 交叉过渡（调研项 2）：切换动作前的旧动作 id 与切换时刻。
   *
   * 过渡期内把旧动作的姿态与新动作的姿态按比例混合，
   * 否则动作与动作之间是**硬切**——看着像"啪"地一下换人，很生硬。
   */
  let transitionFrom: string | null = null;
  let transitionFromAt = 0;
  /** 旧动作在切换那一刻的播放位置（ms）；过渡起点用它，避免旧动作"从头再播一遍"。 */
  let transitionFromElapsed = 0;

  /* ── 拖动惯性弹簧（MateEngine AvatarSwayController 口径） ─────────
   * 窗口速度 → 目标倾斜角，过一个欠阻尼弹簧，所以松手后会回弹几下。
   * 数值全部取自 MateEngine 源码：水平系数 0.25 / 上限 25°、垂直系数 0.15 / 上限 12°、
   * springFrequency 2.6Hz、dampingRatio 0.35。 */
  let dragged = false;
  let dragVx = 0;
  let dragVy = 0;
  /** 弹簧状态：当前倾斜角与其角速度（rad、rad/s）。 */
  let springZ = 0;
  let springZv = 0;
  let springX = 0;
  let springXv = 0;
  /** 上一次 update 的 t（ms）。null = 还没更新过，第一次不做弹簧步进。 */
  let lastUpdateAt: number | null = null;
  /** 松手落地缓冲的起始时间（stage 时钟 ms）；null 表示没在播。 */
  let landedAt: number | null = null;

  const SPRING_HZ = 2.6;
  const SPRING_ZETA = 0.35;
  const SWAY_GAIN_X = 0.15; // 垂直速度 → X 倾斜
  const SWAY_GAIN_Z = 0.25; // 水平速度 → Z 倾斜
  const SWAY_MAX_Z = (25 * Math.PI) / 180;
  const SWAY_MAX_X = (12 * Math.PI) / 180;

  const url = modelUrlOf(asset);
  /**
   * 模型实例（gltf.scene 的克隆）。
   *
   * 提到外层是因为头发淡出每帧要用它的世界矩阵（`updateHairFade`），
   * 而它在 try 块里加载、失败就没有 —— 所以初值 null。
   */
  let inst: THREE.Object3D | null = null;
  try {
    const src = await loadOnce(url);
    // **必须用 SkeletonUtils.clone**，不能用 `.clone(true)`：
    // Object3D.clone 会原样复制 SkinnedMesh 的 skeleton 引用，克隆体仍然听**原骨架**摆布，
    // 于是自己新建的那份骨架怎么转都影响不到它，蒙皮矩阵对不上，整只塌成一个点。
    // 实测症状：画布上只有 2 个不透明像素（一个孤零零的白点），而 loaded=true ——
    // 也就是说"加载成功"完全骗过了只看布尔值的自检。踩过一次，别再改回去。
    const instLocal = cloneSkinned(src) as THREE.Object3D;
    inst = instLocal;
    // ⚠️ `inst` 是 `gltf.scene` 的克隆，而 `gltf.scene` 是 glTF 的**根节点**，
    // 自带 position / rotation / scale。先量清楚它带了什么，再决定怎么处理。
    //
    // 背景（2026-12-13）：画布上每个角色出现**两个**身影（下方正常大小、
    // 上方一个小），用户看到的"只看到一个"就是这个。但 `actor:` 前缀计数说
    // "数量一致"——多出来的那一层是 glb 自带的根 Group，不叫 `actor:`。
    // 所以查这个 bug 必须列"场景里所有 group"，不能只数自己建的。
    const srcT = {
      px: Number(instLocal.position.x.toFixed(4)),
      py: Number(instLocal.position.y.toFixed(4)),
      pz: Number(instLocal.position.z.toFixed(4)),
      rx: Number(instLocal.rotation.x.toFixed(4)),
      ry: Number(instLocal.rotation.y.toFixed(4)),
      rz: Number(instLocal.rotation.z.toFixed(4)),
      sx: Number(instLocal.scale.x.toFixed(4)),
      sy: Number(instLocal.scale.y.toFixed(4)),
      sz: Number(instLocal.scale.z.toFixed(4)),
    };
    /** glTF 根节点自带的变换（存下来供 metrics 自检）。 */
    gltfRoot = srcT;
    /**
     * 卡通描边（反向外壳）。
     *
     * 2026-12-14 00:1x：用户连着三轮说"还是虚"。我把真机原件 1:1 和他给的截图都放大到
     * 7 倍逐像素看过——**不是糊成一团**，边缘是硬的；真正的问题是 140px 上"信息量太少"：
     * 脸 36px、眼 11px，人眼在这种尺寸下判断"清楚"主要靠**轮廓**，不靠内部细节。
     *
     * 所以给角色加一圈很细的深藏青描边（Q 版标准做法），轮廓立刻变硬，
     * 视觉上"清楚"而不需要放大角色、也不动贴图。
     * 厚度按模型单位算：身高 1.157 m ↔ 128 px ⇒ 1 px ≈ 0.009 m，
     * 取 0.0065 m（约 0.7px，2 倍超采样后约 1.4 设备像素）。
     */
    if (OUTLINE_ENABLED) {
      const outlineTargets: any[] = [];
      instLocal.traverse((o) => {
        const any = o as any;
        if (any.isSkinnedMesh || any.isMesh) outlineTargets.push(any);
      });
      for (const src of outlineTargets) {
        try {
          const shell = src.clone() as any;
          shell.material = makeOutlineMaterial();
          shell.renderOrder = -1;
          shell.frustumCulled = false;
          shell.name = `outline:${String(src.name ?? '')}`;
          src.parent?.add(shell);
        } catch (err) {
          console.warn('[stage3d] 描边外壳创建失败（跳过，不影响主体）', err);
        }
      }
    }
    instLocal.traverse((o) => {
      const any = o as any;
      if (any.isMesh || any.isSkinnedMesh) {
        // 描边外壳的材质不能参与下面的克隆/改参：Material.clone() **不复制**
        // onBeforeCompile，外壳会被换成一个没有顶点外扩的材质 ⇒ 与主体完全重合 ⇒ 什么都看不见。
        // （2026-12-14 实测：0.15m 厚度 + 红色 + 关深度测试都渲染不出来，就是被这段覆盖掉的。）
        if (String(any.name ?? '').startsWith('outline:')) return;
        // WebView2 里骨骼包围盒算不准会整块消失；桌宠不能有偶发。
        any.frustumCulled = false;
        // 材质必须各自一份，否则同一个角色的双面/透明度设置会串到别人身上。
        if (Array.isArray(any.material)) {
          any.material = any.material.map((m: any) => m?.clone?.() ?? m);
        } else if (any.material?.clone) {
          any.material = any.material.clone();
        }
        const mats = Array.isArray(any.material) ? any.material : [any.material];
        for (const m of mats) {
          if (!m) continue;
          // 混元导出的材质是单面；裙子/长发从背面看会露空。
          m.side = THREE.DoubleSide;
          /**
           * 贴图各向异性拉满（2026-12-13）。
           *
           * 140px 档位下角色是**斜着缩小**的：贴图在屏幕上被压成 1~2px 的斜线，
           * 三线性过滤会把这些细节糊成一团（用户看到的"脸爆炸/眼睛扭曲"）。
           * 各向异性过滤按视角方向多采样，能明显减少这种斜向糊化。
           * 上限用 8：WebView2 一般支持 16，但 8 已经够用且不吃太多采样开销。
           */
          for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap'] as const) {
            const tex = (m as any)[key] as THREE.Texture | null | undefined;
            if (tex) tex.anisotropy = 8;
          }
          m.needsUpdate = true;
        }
        /**
         * 找头发材质（分件资产：同一个 mesh 的两个 primitive，M_body / M_hair）。
         *
         * ⚠️ 匹配**材质名**而不是 mesh 名：实测分件件是 `meshes=1 / prims=2`
         * （两个 primitive 共用一个 SkinnedMesh），所以"头发 mesh"并不存在，
         * 只有"头发材质的那个 primitive"。
         */
        for (let i = 0; i < mats.length; i += 1) {
          const m = mats[i];
          const mname = typeof m?.name === 'string' ? m.name : '';
          if (/hair/i.test(mname) && !hairMaterial) {
            hairMaterial = m as THREE.MeshStandardMaterial;
            // 淡出需要 transparent=true；否则 opacity 改了也不生效。
            m.transparent = true;
            m.depthWrite = true;
          }
        }
      }
      if (any.isBone) {
        bones.set(any.name, any as THREE.Bone);
        restQuat.set(any.name, (any as THREE.Bone).quaternion.clone());
      }
    });
    group.add(instLocal);

    /**
     * 手掌朝向矫正（`const limbTwistDeg` 的兑现）。
     *
     * 本套骨架的手几何**全权重在 ForeArm**、Hand 骨上一个顶点都没有，
     * 所以扭 Hand 骨等于没扭。唯一能改掌心朝向的办法是绕**前臂自身轴**
     * 扭 ForeArm —— 位置不动、只有手（和袖口贴图）绕轴转。
     * 轴取"本骨→子骨"的局部方向（rest 下即前臂方向），post-multiply
     * 保证扭的是骨头自己的轴，和当前播放到哪一帧无关。
     */
    for (const [name, deg] of Object.entries(asset.limbTwistDeg ?? {})) {
      const b = bones.get(name);
      if (!b || !deg) continue;
      const child = b.children.find((c) => (c as THREE.Bone).isBone) as THREE.Bone | undefined;
      const axis = (child ? child.position.clone() : new THREE.Vector3(0, 1, 0)).normalize();
      twists.push({ bone: b, q: new THREE.Quaternion().setFromAxisAngle(axis, (deg * Math.PI) / 180) });
    }

    /**
     * 头发包围盒（模型局部坐标，米）。
     *
     * 只取"头发那个 primitive"的顶点算包围盒——用整体包围盒的话，
     * 身体（手在身体附近）也会被判成"在发区"，头发会莫名其妙一直淡出。
     */
    if (hairMaterial) {
      instLocal.updateMatrixWorld(true);
      const hairBoxLocal = new THREE.Box3();
      let hairVerts = 0;
      instLocal.traverse((o: any) => {
        if (!o?.isMesh) return;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        const groups = Array.isArray(o.geometry?.groups) ? o.geometry.groups : [];
        // 没分组信息 ⇒ 整个 mesh 都算（保守：宁可少淡出，不要一直淡出）。
        if (groups.length === 0) {
          o.geometry.computeBoundingBox?.();
          const b = o.geometry.boundingBox;
          if (b) hairBoxLocal.union(b);
          hairVerts += o.geometry?.attributes?.position?.count ?? 0;
          return;
        }
        for (const grp of groups) {
          const m = mats[grp.materialIndex];
          if (m !== hairMaterial) continue;
          const pos = o.geometry?.attributes?.position;
          if (!pos) continue;
          for (let i = grp.start; i < grp.start + grp.count; i += 1) {
            hairBoxLocal.expandByPoint(
              new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)),
            );
          }
          hairVerts += grp.count;
        }
      });
      if (!hairBoxLocal.isEmpty() && hairVerts > 0) {
        // 变换到模型局部（inst 的矩阵），再留给世界坐标比较。
        hairBox = hairBoxLocal;
      }
      if (verbose) {
        // ⚠️ 用局部变量读：TS 的控制流分析在闭包里会把 `hairMaterial` 收窄成 `never`
        // （它看不到 traverse 回调里的赋值）。
        const hm = hairMaterial as THREE.MeshStandardMaterial | null;
        const hb = hairBox as THREE.Box3 | null;
        // eslint-disable-next-line no-console
        console.info(
          `[stage3d] ${asset.actor} hair material=${hm?.name ?? '-'} verts=${hairVerts} ` +
            `box=${hb ? hb.min.toArray().map((v) => v.toFixed(3)).join(',') + ' → ' + hb.max.toArray().map((v) => v.toFixed(3)).join(',') : '(无)'}`,
        );
      }
    }

    // 实测包围盒：用来换算缩放与水平居中，别信常量。
    instLocal.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(instLocal);
    if (!box.isEmpty()) {
      const size = box.getSize(new THREE.Vector3());
      if (size.y > 0.01) modelHeightM = size.y;
      const center = box.getCenter(new THREE.Vector3());
      modelCenterX = center.x;
      modelMinY = box.min.y;
    }

    /**
     * 道具：把 prop glb 挂到指定手骨上，跟着动作一起走。
     *
     * ⚠️ 必须放在**角色包围盒量完之后**：战斧会伸出角色轮廓，
     * 若先挂再量，包围盒被道具撑大 ⇒ 角色按错误高度缩放，整个人变小。
     * 道具已在离线阶段把握点归一化到原点（米），这里只给相对手骨的变换。
     */
    for (const prop of asset.props ?? []) {
      const bone = bones.get(prop.hand);
      if (!bone) {
        // eslint-disable-next-line no-console
        console.warn(`[stage3d] ${asset.actor} prop ${prop.file}: 找不到骨 ${prop.hand}`);
        continue;
      }
      try {
        const propSrc = await loadOnce(propUrlOf(prop.file));
        const obj = propSrc.clone(true) as THREE.Object3D;
        obj.name = `prop:${asset.actor}:${prop.file}`;
        obj.position.set(prop.position[0], prop.position[1], prop.position[2]);
        obj.rotation.set(
          (prop.rotationDeg[0] * Math.PI) / 180,
          (prop.rotationDeg[1] * Math.PI) / 180,
          (prop.rotationDeg[2] * Math.PI) / 180,
        );
        obj.scale.setScalar(prop.scale);
        obj.traverse((o: any) => {
          if (o?.isMesh) {
            o.frustumCulled = false;
            o.material = Array.isArray(o.material)
              ? o.material.map((m: any) => m?.clone?.() ?? m)
              : o.material?.clone?.() ?? o.material;
            const mats = Array.isArray(o.material) ? o.material : [o.material];
            for (const m of mats) {
              if (!m) continue;
              m.side = THREE.DoubleSide;
              m.needsUpdate = true;
            }
          }
        });
        bone.add(obj);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[stage3d] ${asset.actor} prop ${prop.file} 加载失败`, err);
      }
    }

    loaded = true;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    // 占位：一个半透明胶囊，肉眼能看出"这个人还没资产"，并且照样能被点到。
    const geo = new THREE.CapsuleGeometry(0.12, 0.55, 6, 12);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x8a93a8,
      transparent: true,
      opacity: 0.5,
      roughness: 0.9,
      depthWrite: false,
    });
    const placeholder = new THREE.Mesh(geo, mat);
    placeholder.position.y = 0.62;
    placeholder.name = `placeholder:${asset.actor}`;
    group.add(placeholder);
    modelHeightM = 1.24;
    modelCenterX = 0;
  }

  /**
   * 角色框顶边在舞台里的 y（CSS px，从顶往下的口径）。
   * 3D 与 2D 共用同一个"底部对齐"的口径：角色框贴舞台底边，所以框高就是角色可视高度。
   */
  function boxTopPx(): number {
    return Math.max(0, rect.stageHeight - rect.size);
  }

  function applyLayout(): void {
    const wpp = rect.worldPerPx > 0 ? rect.worldPerPx : 1 / 400;
    // 正交相机：世界 y=0 在画布**垂直中心**，画布高 stageHeight px。
    // 所以舞台底边对应世界 y = -stageHeight/2。
    // 角色框底边贴舞台底边，于是模型最低点应落在 worldBottom。
    const worldBottom = -rect.stageHeight / 2;
    // 水平：世界 x = -stageWidth/2 + 屏幕 px（原点在画布中心）。
    const worldHalfW = (rect.stageWidth * wpp) / 2;
    const centerXpx = rect.left + rect.size / 2;

    // 缩放：让"角色框高"正好等于模型包围盒高度（这样 110~180 六档都是等比变化）。
    // 乘 0.92 留一点余量：包围盒含头顶发饰与鞋底，眼睛看着"贴顶"时会显得顶头，
    // 而且在 140px 这种小尺寸下，脚趾尖被框底裁掉 1~2px 会被读成"没有脚"。
    const targetWorldH = rect.size * wpp * 0.92;
    const scale = targetWorldH > 0 ? targetWorldH / Math.max(0.01, modelHeightM) : 1;
    group.scale.setScalar(scale);

    // 基位：水平按框中心减去模型自身中心偏移；垂直把包围盒最低点对齐到舞台底边。
    // 两处都必须乘 scale——包围盒是模型空间的值，摆位是缩放后的世界值。
    // 垂直再往上抬一点点（box 的 2%），让脚底不紧贴窗口下沿。
    baseX = -worldHalfW + centerXpx * wpp - modelCenterX * scale;
    baseY = worldBottom - modelMinY * scale + rect.size * wpp * 0.02;
    group.position.set(baseX, baseY, 0);
  }

  /**
   * 头发淡出：手离头足够近时，把头发压到半透。
   *
   * ## 判据（真机标定后定的口径）
   *
   * **手离头骨的距离 ≤ 头身比 × 0.30（模型高 1.157 m ⇒ 约 0.35 m）** 就淡出。
   *
   * ## 为什么不用头发包围盒（我第一版踩了）
   *
   * 第一版判"手在头发 primitive 的包围盒内"，但实测 three 加载这个 glb 时
   * **没有保留 `geometry.groups`** ⇒ 算出来的是**整具身体**的盒
   * （deepseek 发盒实测世界 y −197..−68 = 模型 y 0..1.157）。
   * 而手垂在身侧时**一直**在这个盒里 ⇒ 头发常驻半透（实测 63 帧 fade 恒为 1），
   * 正是资产方明说"不能常驻"的那种玻璃感。
   *
   * ⇒ 改用"离头多远"这个**只与骨架有关、与几何无关**的判据：
   * - 手垂在身侧 ⇒ 离头远（Q 版身高 1.157 m，手垂着离头约 0.5 m）⇒ 不淡出；
   * - 手抬到头边/脑后 ⇒ 离头近（< 0.35 m）⇒ 淡出。
   * 这正是"手被头发挡住"的场景。
   *
   * 系数 0.30 的来历：头身比 ⇒ 头高约 0.25 m，取 0.30 留一点余量，
   * 又不至于大到"手在胸前也算进发区"。
   *
   * ⚠️ 资产方的提醒：淡出不能常驻（会有"玻璃感"），
   * 所以这里只在**命中时**才淡出，且淡出/淡入都有速度（不是硬切）。
   */
  function updateHairFade(t: number): void {
    if (!HAIR_FADE_ENABLED) return;
    if (!hairMaterial || !inst) return;
    const dt = lastUpdateAt === null ? 0 : Math.max(0, Math.min(0.05, (t - lastUpdateAt) / 1000));

    const v = new THREE.Vector3();
    const headV = new THREE.Vector3();
    const headBone = bones.get('Head');
    if (!headBone) return;
    headBone.getWorldPosition(headV);
    /**
     * 头身比阈值（**米**）：模型高 1.157 m ⇒ 头高约 0.25 m，取 0.30 留余量。
     *
     * ⚠️ **必须换算成世界单位**再比：世界坐标是**像素**尺度
     * （scale ≈ 角色框高×0.92/模型高 ≈ 111，模型 1.157 m ⇒ 128 px）。
     * 直接拿 0.3 去比世界距离 ⇒ 阈值只有 0.3 **像素** ⇒ 永远不命中
     * （实测 fade 恒为 0）。这就是我踩的那一版。
     */
    const headReachM = 0.3;
    const headReach = headReachM * Math.max(1, group.scale.x);
    let hit = false;
    for (const name of ['LeftHand', 'RightHand']) {
      const b = bones.get(name);
      if (!b) continue;
      b.getWorldPosition(v);
      if (v.distanceTo(headV) <= headReach) {
        hit = true;
        break;
      }
    }
    hairFadeTarget = hit ? 1 : 0;

    // 平滑逼近（不是硬切）。
    if (dt > 0) {
      const step = HAIR_FADE_SPEED * dt;
      if (hairFade < hairFadeTarget) hairFade = Math.min(hairFadeTarget, hairFade + step);
      else if (hairFade > hairFadeTarget) hairFade = Math.max(hairFadeTarget, hairFade - step);
    } else if (hairFade !== hairFadeTarget) {
      hairFade = hairFadeTarget;
    }

    const opacity = 1 - (1 - HAIR_FADED_OPACITY) * hairFade;
    hairMaterial.opacity = opacity;
    hairMaterial.transparent = hairFade > 0.001;
    hairMaterial.depthWrite = hairFade < 0.5;
  }

  function applyPose(pose: Pose): void {
    // 先回静置姿态，否则动作会一层层攒起来（绝对姿态，不是增量）。
    for (const [name, q] of restQuat) {
      const b = bones.get(name);
      if (b) b.quaternion.copy(q);
    }
    // 再按"每根骨一个欧拉角"一次合成（见文件头第 3 条）。
    for (const [name, euler] of toEulers(pose)) {
      const b = bones.get(name);
      if (!b) continue;
      const q = new THREE.Quaternion().setFromEuler(euler);
      b.quaternion.multiply(q);
    }
    // 掌心朝向矫正必须放在动作之后：扭的是骨头**自己的轴**，
    // 先叠动作再扭 = 无论播到哪一帧，手都保持同一个"掌心朝内"的姿态。
    for (const { bone, q } of twists) bone.quaternion.multiply(q);
    // 位移/倾斜叠加到父节点。translation 的口径统一是**米**（世界单位），
    // 与 pose.ts 里的取值一致（0.02m 之类），不做 px 换算。
    const t = pose.translation ?? {};
    const l = pose.lean ?? {};
    group.position.set(baseX + num(t.x), baseY + num(t.y), num(t.z));
    group.rotation.set(num(l.x) + springX, num(l.y), num(l.z) + springZ);
  }

  /**
   * 推进一步拖动惯性弹簧。
   *
   * 用半隐式欧拉而不是解析解：dt 可能因为标签页切后台而很大，
   * 解析解要分段、欧拉只要把 dt 夹住就够稳（桌宠不是物理仿真）。
   */
  function stepSpring(dtSec: number): void {
    const omega = 2 * Math.PI * SPRING_HZ;
    const clamp = (v: number, lim: number): number => Math.max(-lim, Math.min(lim, v));

    const targetZ = dragged ? clamp(-dragVx * SWAY_GAIN_Z * 0.01, SWAY_MAX_Z) : 0;
    const targetX = dragged ? clamp(dragVy * SWAY_GAIN_X * 0.01, SWAY_MAX_X) : 0;

    // a = ω²·(target − x) − 2ζω·v
    springZv += (omega * omega * (targetZ - springZ) - 2 * SPRING_ZETA * omega * springZv) * dtSec;
    springZ += springZv * dtSec;
    springXv += (omega * omega * (targetX - springX) - 2 * SPRING_ZETA * omega * springXv) * dtSec;
    springX += springXv * dtSec;

    // 兜底：任何异常输入都不许把角色甩出画面。
    springZ = clamp(springZ, SWAY_MAX_Z * 1.4);
    springX = clamp(springX, SWAY_MAX_X * 1.4);
  }

  const actor: Actor3D = {
    actor: asset.actor,
    asset,
    get loaded() {
      return loaded;
    },
    get error() {
      return error;
    },

    setStageRect(next: StageRect): void {
      rect = { ...next };
      applyLayout();
      group.visible = visible;
    },

    play(nextActionId: string): void {
      if (!nextActionId) return;
      // ⚠️ 不能"同 id 就早退"。审查发现（2026-12-13）：
      // 连点两次同一动作、或连续两拍同 action 时，`startedAt` 不刷新
      // ⇒ 非循环动作停在上一轮末帧，"第二次点击没反应"。
      // 正确做法：同 id 也要重启计时；只有**待机类**动作才允许早退
      // （待机是常驻状态，每帧重设起点会让它永远停在首帧）。
      if (nextActionId === actionId && isIdleAction(nextActionId)) return;
      // 交叉过渡（调研项 2）：记住旧动作，从它平滑过渡到新动作。
      //
      // 调研口径：MateEngine 切待机时用 3 秒交叉淡入（`IDLE_TRANSITION_TIME = 3f`），
      // three-vrm-utils 的默认 `fadeTime` 是 0.3 秒。
      // 我们取 0.9 秒：3 秒对 140px 的小角色太慢（看着像卡住而不是在过渡），
      // 0.3 秒又太短（几乎看不出来，等于没做）。
      if (nextActionId !== actionId) {
        transitionFrom = actionId;
        transitionFromAt = lastT;
        // 旧动作**当时的播放位置**：过渡起点要用它，而不是从头播。
        // 用 `since`（距切换时刻）会让旧动作从第 0 帧开始 ⇒ 过渡第一帧就跳一下。
        transitionFromElapsed = Math.max(0, lastT - (startedAt ?? lastT));
      }
      actionId = nextActionId;
      // 用 stage 时钟（lastT），不用 performance.now()——见上面时间口径的说明。
      startedAt = lastT;
    },

    currentAction(): string {
      return actionId;
    },

    setTalking(on: boolean): void {
      talking = on;
    },

    /**
     * 叹气（一次明显的深呼吸）。
     *
     * ⚠️ 2D 用 CSS 动画做（`styles.ts` 的 `.dsh-actor[data-sigh="true"]`），
     * 3D 下 CSS 不管用 ⇒ 必须由姿态层叠 `__sigh`。
     *
     * 之前 `SIGH` 只在 pose.ts 定义并注册进 `INTERNAL_CLIPS`，**3D 层从不引用**
     * ⇒ 3D 模式下角色永远不会叹气（复验发现的同类死数据）。
     */
    setSigh(on: boolean): void {
      if (on === sighing) return;
      sighing = on;
      sighAt = on ? lastT : null;
    },

    setDragged(on: boolean): void {
      if (on === dragged) return;
      dragged = on;
      if (!on) {
        dragVx = 0;
        dragVy = 0;
      }
    },

    /**
     * 光标方向（-1..1，相对舞台中心）→ 角色"看向那边"。
     *
     * ⚠️ 用 **Z 轴的歪头/歪腰**表达"看向一边"，不是 Y 轴的正经偏航。
     * 真机标定（2026-12-13，claude.glb，量 `Head_end` 世界坐标）：
     *   `Head +y`（偏航）Δx 只有 −2.69（约 3px）—— 140px 尺寸下**看不出来**；
     *   `Head +z`（歪头）Δx −30.9 —— 幅度够大。
     * Q 版角色歪头看过去正好是呆萌的效果。
     */
    setCursorDir(x: number, y: number): void {
      const nx = Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0;
      const ny = Number.isFinite(y) ? Math.max(-1, Math.min(1, y)) : 0;
      cursorX = nx;
      cursorY = ny;
    },

    feedDragVelocity(vx: number, vy: number): void {
      dragVx = Number.isFinite(vx) ? vx : 0;
      dragVy = Number.isFinite(vy) ? vy : 0;
    },

    land(): void {
      landedAt = lastT;
    },

    update(t: number): void {
      if (!loaded) return;
      // 第一次 update：按 stage 时钟初始化各个起点。
      if (bornAt === null) {
        bornAt = t;
        startedAt = t;
      }
      lastT = t;

      // 弹簧步长：夹在 [0, 50ms]，避免切后台回来时一步跨太远把角色甩飞。
      // 第一帧没有"上一次"，dt 取 0（只初始化，不步进）。
      const dt = lastUpdateAt === null ? 0 : Math.max(0, Math.min(0.05, (t - lastUpdateAt) / 1000));
      lastUpdateAt = t;
      stepSpring(dt);

      if (frozen) {
        // 对照实验：把骨架钉在资产原始静置姿态，一个角度都不改。
        // 这是判断"怪相是资产自己的还是我摆坏的"的唯一干净基线。
        for (const [name, q] of restQuat) {
          const b = bones.get(name);
          if (b) b.quaternion.copy(q);
        }
        group.position.set(baseX, baseY, 0);
        group.rotation.set(0, 0, 0);
        group.visible = visible;
        return;
      }
      const elapsed = Math.max(0, t - (startedAt ?? t));
      const sinceBorn = t - (bornAt ?? t);
      let base = poseAt(clipFor(actionId), elapsed);

      /**
       * 交叉过渡（调研项 2）：动作切换时不是硬切，而是从旧动作平滑过渡到新动作。
       *
       * 调研口径：MateEngine 切待机 3 秒交叉淡入、three-vrm-utils 默认 0.3 秒。
       * 我们取 0.9 秒（3 秒对 140px 的小角色太慢，看着像卡住）。
       *
       * ⚠️ 过渡只混合**主姿态**（base），待机层/呼吸层不参与——
       * 那些是常驻的，混进去会让呼吸在过渡期间忽快忽慢。
       */
      if (transitionFrom !== null) {
        const since = t - transitionFromAt;
        if (since < TRANSITION_MS) {
          const k = since / TRANSITION_MS;
          // ease-in-out：两头慢中间快，比线性自然。
          // ⚠️ 用 pose.ts 导出的 `easeInOut`，别在这里内联写一份 ——
          // 内联的那份测试测不到（验收指出的"自证"问题）。
          const eased = easeInOut(k);
          // 旧动作从**它当时的播放位置**接着走（不是从头），否则过渡第一帧会跳。
          const prev = poseAt(clipFor(transitionFrom), transitionFromElapsed + since);
          base = lerpPose(prev, base, eased);
        } else {
          transitionFrom = null;
        }
      }
      // 呼吸用"出生以来"的时间，保证每个人的相位是随机的、不会同频。
      // ⚠️ 每层再加一点随机相位偏移：三层起点相同 ⇒ 呼吸到顶时三层同时到顶，
      // 看着像"整个人整体在晃"（见 idlePhaseOffset 的说明）。
      const breath = poseAt(clipFor('__idle_breath'), sinceBorn + idlePhaseOffset);
      const poses: Pose[] = [base, breath];
      // 重心转移 + 头部游移：只在"没被拎着、且当前是**待机状态**"时叠。
      //
      // ⚠️ 判据**不能**写成 `clipFor(actionId).loop`。审查发现（2026-12-13）：
      // deepseek 的待机别名是 `idle_rice → rice_alert`，而 `rice_alert` 是 `loop:false`
      // 的**剧本动作**。于是默认常驻角色（deepseek）的两层待机全被跳过，
      // 只剩呼吸——和另外五个角色不一致；而且非循环动作播完停在末帧
      // （右手端胸前、Head 前低 10°）永不回中，看起来像"卡住了"。
      //
      // 正确判据：**当前动作是不是待机**（actionId 等于本角色的待机 id 或别名解析后仍是待机）。
      // 待机动作无论标 loop 与否，都该叠待机层。
      if (!dragged && isIdleAction(actionId)) {
        // 三层各加不同的相位偏移（偏移量是层周期的分数 ⇒ 不会改变节奏，只错开时机）。
        const swayT = sinceBorn + idlePhaseOffset * 0.5;
        const lookT = sinceBorn + idlePhaseOffset * 1.5;
        poses.push(poseAt(clipFor('__idle_sway'), swayT));
        poses.push(poseAt(clipFor('__idle_look'), lookT));
        // 注视层：角色看向光标（调研项 1）。
        // 只在**光标离角色不太近**时才叠：光标就在角色身上时歪头看很怪。
        // 喂进去的是低通平滑值（见 gazeXSm 的注释），不是瞬时值。
        const gazeK = 1 - Math.exp(-dt / 0.45);
        gazeXSm += (cursorX - gazeXSm) * gazeK;
        gazeYSm += (cursorY - gazeYSm) * gazeK;
        poses.push(gazePose(gazeXSm, gazeYSm));
      }
      if (talking) poses.push(poseAt(clipFor('__talk_nod'), sinceBorn));
      /**
       * 叹气：一次明显的深呼吸（比常规呼吸深一倍多）。
       *
       * ⚠️ 2D 用 CSS 动画做，3D 必须由姿态层叠 —— 否则 3D 模式下角色永远不叹气
       * （`SIGH` 只定义不引用，是复验发现的死数据）。
       */
      if (sighing && sighAt !== null) {
        const since = t - sighAt;
        const sighClip = clipFor('__sigh');
        if (since >= 0 && since < sighClip.durationMs) {
          poses.push(poseAt(sighClip, since));
        } else {
          sighing = false;
          sighAt = null;
        }
      }
      if (dragged && DRAG_POSE_ENABLED) {
        poses.push(poseAt(clipFor('__dragged_hold'), sinceBorn));
        poses.push(poseAt(clipFor('__dragged_kick'), sinceBorn));
      }
      // 松手落地：只叠在播完之前（单次动作自己会停在最后一帧）。
      if (!dragged && landedAt !== null) {
        const since = t - landedAt;
        const landClip = clipFor('__drop_land');
        if (since >= 0 && since < landClip.durationMs) {
          poses.push(poseAt(landClip, since));
        } else {
          landedAt = null;
        }
      }
      applyPose(addPose(...poses));
      // 头发淡出：必须在 applyPose 之后（要用**当前帧**的手骨位置判断）。
      updateHairFade(t);
      group.visible = visible;
    },

    hitTestLocal(localX: number, localY: number): boolean {
      const size = rect.size;
      if (!(size > 0)) return true;
      if (localX < 0 || localY < 0 || localX >= size || localY >= size) return false;
      const nx = localX / size;
      const ny = 1 - localY / size; // 0 = 底边，1 = 顶边
      if (!loaded) {
        // 占位胶囊：中间一条竖直窄带。
        return Math.abs(nx - 0.5) < 0.18 && ny > 0.04;
      }
      // 真人轮廓：下宽上窄的躯干 + 头圆。
      // 不用逐像素读 WebGL（每 50ms 读一次整帧太贵），矩形四角那点空白用轮廓收掉就够。
      if (ny <= 0.03) return false; // 脚下投影
      if (ny < 0.78) {
        const halfBody = 0.2 + 0.12 * (1 - ny);
        return Math.abs(nx - 0.5) < halfBody;
      }
      const dx = nx - 0.5;
      const dy = (ny - 0.86) * 1.15;
      return Math.hypot(dx, dy) < 0.17;
    },

    metrics() {
      const sampled: Record<string, [number, number, number, number]> = {};
      const world: Record<string, [number, number, number]> = {};
      group.updateMatrixWorld(true);
      const v = new THREE.Vector3();
      for (const name of [
        'Head',
        'Spine1',
        'LeftArm',
        'LeftForeArm',
        'LeftHand',
        'RightArm',
        'RightForeArm',
        'RightHand',
      ]) {
        const b = bones.get(name);
        if (!b) continue;
        sampled[name] = [b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w];
        b.getWorldPosition(v);
        world[name] = [v.x, v.y, v.z];
      }
      return {
        modelHeightM,
        modelMinY,
        modelCenterX,
        scale: group.scale.x,
        worldX: group.position.x,
        worldY: group.position.y,
        stageHeight: rect.stageHeight,
        boxTopPx: boxTopPx(),
        bones: sampled,
        boneWorld: world,
        gltfRoot,
      };
    },

    freezeRest(on: boolean): void {
      frozen = on;
    },

    /**
     * 自检用：头发淡出状态（分件资产才有）。
     *
     * `fade` 是当前淡出程度 0..1，`hit` 是这一帧是否命中（手在发区）。
     * 用来验证"手进到头发里 ⇒ 头发淡出"这条链路真的通了。
     */
    hairState() {
      // 把头发包围盒与手骨的世界坐标一起报出来：
      // 只报 fade/opacity 看不出"为什么不命中"（是判据太严？还是手真不在发区？）。
      const hm = hairMaterial as THREE.MeshStandardMaterial | null;
      const hb = hairBox as THREE.Box3 | null;
      const out: {
        hasHair: boolean;
        material: string;
        fade: number;
        hit: boolean;
        opacity: number;
        hasBox: boolean;
        box?: { min: number[]; max: number[] };
        hands?: Record<string, number[]>;
      } = {
        hasHair: Boolean(hm),
        material: hm?.name ?? '',
        fade: Number(hairFade.toFixed(3)),
        hit: hairFadeTarget > 0,
        opacity: Number((hm?.opacity ?? 1).toFixed(3)),
        hasBox: Boolean(hb),
      };
      if (hb && inst) {
        const boxWorld = hb.clone().applyMatrix4(inst.matrixWorld);
        out.box = {
          min: boxWorld.min.toArray().map((v) => Number(v.toFixed(3))),
          max: boxWorld.max.toArray().map((v) => Number(v.toFixed(3))),
        };
        const hands: Record<string, number[]> = {};
        const v = new THREE.Vector3();
        for (const name of ['LeftHand', 'RightHand']) {
          const b = bones.get(name);
          if (!b) continue;
          b.getWorldPosition(v);
          hands[name] = [Number(v.x.toFixed(3)), Number(v.y.toFixed(3)), Number(v.z.toFixed(3))];
        }
        out.hands = hands;
      }
      return out;
    },

    debugGroup() {
      return {
        name: group.name,
        visible: group.visible,
        x: group.position.x,
        y: group.position.y,
        z: group.position.z,
        scale: group.scale.x,
        /** 角色框在舞台里的横向位置（CSS px）。和 x 对不上 ⇒ 摆位算错了。 */
        rectLeft: rect.left,
        rectSize: rect.size,
        stageWidth: rect.stageWidth,
        stageHeight: rect.stageHeight,
        loaded,
      };
    },

    probeBone(boneName: string, axis: 'x' | 'y' | 'z', radians: number) {
      if (!loaded) return null;
      for (const [name, q] of restQuat) {
        const b = bones.get(name);
        if (b) b.quaternion.copy(q);
      }
      const target = bones.get(boneName);
      if (!target) return null;
      const axisVec = axis === 'x' ? UNIT_X : axis === 'y' ? UNIT_Y : UNIT_Z;
      target.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(axisVec, radians));
      group.position.set(baseX, baseY, 0);
      group.rotation.set(0, 0, 0);
      group.updateMatrixWorld(true);
      const out: Record<string, [number, number, number]> = {};
      const v = new THREE.Vector3();
      // ⚠️ 归一用**模型自身高度**（米），不是缩放后的世界高度。
      // 世界坐标已经是 `group.scale` 缩放过的（scale ≈ 角色框高×0.92 / 模型高），
      // 再除以模型高 ⇒ 1 归一单位 = `scale` 个世界单位 = `scale` px（正交相机 1px=1 世界单位）。
      // 所以标定页里换算像素是 `Δ × scale`，不是 `Δ × 角色框高`。
      // 我在标定页按 140 算过一次，6° 报成 254.9px（实际约 202px），错了。
      for (const name of ['Head', 'Head_end', 'LeftHand', 'RightHand', 'LeftForeArm', 'RightForeArm']) {
        const b = bones.get(name);
        if (!b) continue;
        b.getWorldPosition(v);
        out[name] = [v.x / modelHeightM, v.y / modelHeightM, v.z / modelHeightM];
      }
      return out;
    },

    setVisible(on: boolean): void {
      visible = on;
      group.visible = on;
    },

    isVisible(): boolean {
      return visible;
    },

    dispose(): void {
      scene.remove(group);
      group.traverse((o: any) => {
        if (o.isMesh || o.isSkinnedMesh) {
          o.geometry?.dispose?.();
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) m?.dispose?.();
        }
      });
      bones.clear();
      restQuat.clear();
    },
  };

  function num(v: number | undefined): number {
    return Number.isFinite(v as number) ? (v as number) : 0;
  }

  applyLayout();
  return actor;
}

/** 释放全部已缓存的 glb（窗口关闭/热重载时调，避免 WebGL 上下文泄漏）。 */
export function disposeModelCache(): void {
  sourceCache.clear();
}

/** 调试用：当前缓存了几个模型。 */
export function modelCacheSize(): number {
  return sourceCache.size;
}

export { UNIT_X, UNIT_Y, UNIT_Z };
