/**
 * 光标相对某个参考点的观看方向（-1..1）。
 *
 * 抽成导出函数是为了**能直接测它**：
 * 这段换算是"角色看向光标"的核心口径（曾经因为按窗口中心归一化而算错，
 * 验收发现），如果只内联在 stage.ts 里，测试就只能复制一份算法自证。
 *
 * @param cursorX 光标在舞台内的 x（CSS px）
 * @param refX 参考点的 x（CSS px）—— 横向是角色的中心
 * @param stageWidth 舞台宽（CSS px）
 */
export function cursorDirFor(
  cursorX: number,
  refX: number,
  stageWidth: number,
): number {
  const halfW = Math.max(1, stageWidth / 2);
  const raw = (cursorX - refX) / halfW;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-1, Math.min(1, raw));
}

/**
 * 注视的**纵向参考点**：角色的头在舞台里的 y（CSS px，从顶往下）。
 *
 * ⚠️ 抽成导出函数是为了**能直接测它**：
 * 之前这个公式内联在 `applyCursorTo` 里，单测自己在测试文件里重算了一遍
 * ⇒ **变异测试存活**（把生产代码改回旧公式，单测照样全绿）。
 * 现在测的是被测代码真正用的那条。
 *
 * @param stageHeight 舞台高（CSS px）
 * @param actorSize 角色框边长（CSS px）
 */
export function headReferenceY(stageHeight: number, actorSize: number): number {
  const h = Number.isFinite(stageHeight) ? stageHeight : 0;
  const s = Number.isFinite(actorSize) && actorSize > 0 ? actorSize : 0;
  // 角色框贴舞台**底边** ⇒ 框顶 = stageHeight − size；头的位置在框内偏上（约 25%）。
  return Math.max(0, h - s * 0.75);
}

/**
 * stage3d/stage.ts — 整个舞台**共用一份** WebGL 画布（六人同台只开一个上下文）。
 *
 * 为什么必须共用：`开工说明.md` §10 的路线决策写明"六个角色合成**一个** WebGL 画布，
 * 不能一人一窗"；而且 WebView2 对同时存在的 WebGL 上下文数量有限制，
 * 一人一个 canvas 在六人同台时极容易触发 context lost（整台黑掉、且不报错）。
 *
 * 相机用**正交**而不是透视：桌宠是"贴在屏幕上的立牌"，透视会让靠边的角色被拉伸变形。
 * 正交相机的好处是「1 CSS px ↔ 固定世界单位」是线性关系，
 * 角色摆位、命中判定、气泡对位都能用一条乘除法算出来，不用解投影。
 *
 * 画布本身 `pointer-events: none`：命中判定不走 WebGL 的 DOM 事件，
 * 而是由窗口层 50ms 轮询 + `hitTestLocal` 决定是否穿透（沿用 2D 那套，契约 §5.3）。
 */

import * as THREE from 'three';

import type { ActorId } from '@dsh-stage/protocol';

import { createActor3D, disposeModelCache, type Actor3D, type ActorMetrics } from './actor';
import { ACTOR3D_ASSETS, type Actor3DAsset } from './manifest';

/** 一个角色在舞台上的位置（CSS px）。 */
export interface StageSlot {
  actor: ActorId;
  /** 左边缘相对舞台左边缘。 */
  left: number;
  /** 角色框边长。 */
  size: number;
}

export interface Stage3DOptions {
  /** 挂载容器（由播放器的 layer 提供）。 */
  container: any;
  /** 渲染尺寸变化时回调，用于让外部重算布局。 */
  onResize?: (size: { width: number; height: number }) => void;
  verbose?: boolean;
}

export interface Stage3D {
  /** 摆位（每次布局变化调一次）。 */
  setSlots(slots: readonly StageSlot[], stageWidth: number, stageHeight: number): void;
  /** 播动作。 */
  play(actor: ActorId, actionId: string): void;
  /** 说话开关（点头）。 */
  setTalking(actor: ActorId | null): void;
  /** 叹气开关（3D 层叠 `__sigh`；2D 用 CSS 动画）。 */
  setSigh(actor: ActorId | null): void;
  /** 被鼠标拎起来：叠加悬空 + 蹬腿，并接收惯性。 */
  setDragged(on: boolean): void;
  /** 喂拖动惯性（窗口速度，CSS px/s）。 */
  feedDragVelocity(vx: number, vy: number): void;
  /** 松手：播一次落地缓冲。 */
  land(): void;
  /**
   * 光标位置（舞台局部 CSS 坐标），用于"角色看向光标"。
   *
   * ⚠️ 传的是**位置**不是方向：方向必须相对**每个角色自己的中心**算，
   * 而角色站在哪一侧是舞台层才知道的（`setSlots` 里有每个角色的 left）。
   *
   * 舞台层收到后按角色逐个换算方向，再调各自的 `setCursorDir`。
   */
  setCursorPos(x: number, y: number): void;
  /** 显示/隐藏某个角色（不销毁，保留加载状态）。 */
  setVisible(actor: ActorId, on: boolean): void;
  /** 命中判定：(x, y) 是舞台局部 CSS 坐标。 */
  hitTest(x: number, y: number): ActorId | null;
  /** 某角色当前动作 id。 */
  currentAction(actor: ActorId): string;
  /** 正在渲染的 actor 列表。 */
  actors(): ActorId[];
  /**
   * 自检用：场景里到底有几个实体在渲染。
   *
   * 用途：查"同一个角色被画了两遍"——如果 actors() 只有 2 个、
   * 而场景里可渲染的 group 有 4 个，说明有 Actor3D 实例没被登记进 map
   * （重复创建 / dispose 没移出场景）。
   */
  debugSceneCounts(): { actors: number; groups: number; meshes: number };
  /**
   * 自检用：场景里**所有** group（含 glb 自带的根 Group）的名字与坐标。
   * 不做前缀过滤——前缀过滤会漏掉"多出来的那一套"，实测踩过。
   */
  debugAllGroups(): Array<{
    name: string;
    type: string;
    visible: boolean;
    x: number;
    y: number;
    z: number;
    scale: number;
    parent: string;
    childMeshes: number;
  }>;
  /**
   * 自检用：每个角色此刻的世界坐标、可见性与角色框位置。
   *
   * ⚠️ 光看 `debugSceneCounts` 的个数会误判——`gltf.scene` 本身就是 Group，
   * 全场景 traverse 计数天然翻倍。真正的判据是**坐标**：
   * 两个 group 的 x 相同 = 同一模型被画了两次；x 不同 = 摆位算错了两套。
   */
  debugGroups(): Array<{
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
  }>;
  /** 自检用：每个角色的头发淡出状态（分件资产才有）。 */
  debugHair(): Record<string, unknown>;
  /** 每个角色的加载状态（调试/自检用）。 */
  status(): Array<{ actor: ActorId; loaded: boolean; ready: boolean; error: string | null }>;
  /** 自检用：跳过姿态驱动，把骨架钉在资产原始静置姿态（连呼吸都不叠）。 */
  freezeRest(on: boolean): void;
  /**
   * 标定用：把某根骨绕某轴转给定弧度后，读关键骨的世界坐标（按模型高度归一）。
   * 用来实测"这套资产的骨架里，哪个轴才是抬手"——别凭直觉写轴。
   */
  probeBone(
    actor: ActorId,
    boneName: string,
    axis: 'x' | 'y' | 'z',
    radians: number,
  ): Record<string, [number, number, number]> | null;
  /** 自检用：某个角色的摆位度量（没建好返回 null）。 */
  metrics(actor: ActorId): ActorMetrics | null;
  /** 首帧渲染完成的 Promise（自检截图用，避免截到空白）。 */
  whenReady(): Promise<void>;
  dispose(): void;
}

/** 画布 z 序：在角色 DOM 之下（气泡/菜单要盖在 3D 之上）。 */
const CANVAS_Z = '1';

export async function createStage3D(options: Stage3DOptions): Promise<Stage3D> {
  const doc = (globalThis as any).document;
  const container = options.container;
  const verbose = options.verbose === true;

  const canvas = doc.createElement('canvas');
  canvas.className = 'dsh-3d-canvas';
  canvas.dataset.stageHitIgnore = 'true';
  canvas.style.cssText = [
    'position:absolute',
    'left:0',
    'top:0',
    'width:100%',
    'height:100%',
    `z-index:${CANVAS_Z}`,
    'pointer-events:none',
    'display:block',
  ].join(';');
  container.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    // preserveDrawingBuffer: 自检要能 canvas.toDataURL() 截到非空内容。
    // 代价是一点点显存，桌宠这个量级完全可接受。
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setClearAlpha(0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  // 2026-12-14：自检时发现角色像"发白的一张纸"——没有 tone mapping 时，
  // 半球光 2.2 + 主光 2.0 会把浅色部分（脸/白裙）直接顶到 255 削平，
  // 高光一片死白、对比度全丢，再叠在浅色壁纸上就显得"虚、糊、不立体"。
  // ACES 把高光压回收一点层次，观感会立刻"实"。
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  const scene = new THREE.Scene();

  /**
   * 正交相机：`平方` 视野直接按 CSS px 对齐。
   * 我们让"垂直可视高度 = stageHeight CSS px"，则 worldPerPx = frustumHeight / canvasH。
   * 这里 frustum 用像素单位（而不是米），角色缩放再按 wpp 折算，避免两套单位打架。
   */
  let vw = 460;
  let vh = 400;
  const camera = new THREE.OrthographicCamera(-vw / 2, vw / 2, vh / 2, -vh / 2, -100, 100);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);

  // 光照：跟 rig-test 的口径接近（半球 + 双平行光），保证和美术验收时看到的一致。
  scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 2.2));
  const key = new THREE.DirectionalLight(0xffffff, 2.0);
  key.position.set(1.2, 2.4, 2.6);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xbfd4ff, 1.0);
  rim.position.set(-2, 1.2, 1.4);
  scene.add(rim);

  const actors = new Map<ActorId, Actor3D>();
  const pending = new Map<ActorId, Promise<void>>();
  let destroyed = false;
  /** 对照实验：新进场的角色也要继承"钉在静置姿态"的设置。 */
  let frozen = false;

  /** 相机口径：1 px = 1 世界单位（这样 pose.ts 里的"米"其实是"像素级的缩放后单位"）。
   *  为了让 pose 里的米仍然有意义，角色缩放按"角色框高 / 模型高"折算，
   *  所以 0.02 这种位移相当于模型自身高度的 2%——这正是我们想要的观感。 */
  let worldPerPx = 1;

  /** 首帧闸门：自检截图要等它。 */
  let firstFrameResolve: (() => void) | null = null;
  const firstFrame = new Promise<void>((resolve) => {
    firstFrameResolve = resolve;
  });

  function resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    /**
     * ⚠️ 这里曾经只比对 `w===vw && h===vh` 就 return —— **这是"重启后角色是
     * 虚化的像素风、改一下窗口大小才恢复"的真凶**（2026-12-13 夜，实测证据
     * 见 gcu_diag_boot.png：窗口 460×400、画布 300×150、CSS 100%）。
     *
     * 机理：`let vw = 460; let vh = 400;`（初始值），而 Tauri 窗口**启动时正好
     * 是 460×400**（先小后放大）。第一次 `resize(460,400)` 与初值完全相等 ⇒
     * 直接 return，`renderer.setSize()` 一次没调 ⇒ 画布停在 three 的默认
     * 300×150，被 CSS `width:100%;height:100%` 硬拉成 460×400 显示 ⇒ 整个角色
     * 被最近邻插值放大，看着"又虚又像素风"。手动拖一下窗口 ⇒ 尺寸变了 ⇒
     * resize 真正执行 ⇒ 立刻恢复。
     *
     * 修法：**判据改成"尺寸没变 且 画布内部像素数已经对得上"**。
     * 只要缓冲区和 dpr×CSS 尺寸不符，就重设一次 —— 幂等，且能治这类"初值撞车"。
     */
    const dprNow = Math.min(3, Math.max(2.5, Number((globalThis as any).devicePixelRatio) || 1));
    const needW = Math.round(w * dprNow);
    const needH = Math.round(h * dprNow);
    const buf = renderer.domElement as any;
    if (w === vw && h === vh && buf?.width === needW && buf?.height === needH) return;
    vw = w;
    vh = h;
    // 像素单位正交：视野 = 画布尺寸。角色缩放再按自身换算。
    camera.left = -vw / 2;
    camera.right = vw / 2;
    camera.top = vh / 2;
    camera.bottom = -vh / 2;
    camera.updateProjectionMatrix();
    worldPerPx = 1;
    // 2026-12-13 用户实测反馈："deepseek 的脸直接爆炸、眼睛扭曲"。
    // 根因之一是 140 CSS px 的角色在 100% 缩放的 Windows 上按 dpr=1 渲染：
    // 头只有 ~40 物理像素、刘海发丝 1~2px，缩小后整片糊成黑条并且随动作闪烁。
    // ⇒ 不管系统 dpr 多少，至少按 2 倍渲染（超采样），让 140px 档位有 280px 的像素信息再降采样。
    // 上限 2.5 是为了 200% 缩放的高分屏不至于再乘一倍显存。
    const dpr = Math.min(3, Math.max(2.5, Number((globalThis as any).devicePixelRatio) || 1));
    renderer.setPixelRatio(dpr);
    renderer.setSize(vw, vh, false);
    canvas.style.width = `${vw}px`;
    canvas.style.height = `${vh}px`;
    // ⚠️ 这里**不要**顺手再摆一次位。
    //
    // 早期版本在这里 `for (a of actors) a.setStageRect(...)`，而 `setSlots` 调用 `resize`
    // 之后**又会**对同一批角色再 `setStageRect` 一次 —— 同一帧里摆两遍。
    // 两遍用的 `stageWidth` 如果一旧一新（resize 里记的是旧的 vw，setSlots 用的是新参数），
    // 角色就会在两个位置之间来回跳，肉眼看就是"人在抖"。
    //
    // 正确做法：resize 只负责画布与相机；**摆位统一由 setSlots 的那一次循环做完**，
    // 保证一帧只有一个权威位置。
  }

  /** 上一次 setSlots 的结果，resize 时复用（避免调用方还得记一遍）。 */
  /**
   * 当前台上每个角色的 `left`。**保留 Map 本身**（不只是取值的函数），
   * 因为异步加载完成的角色要用 `.has()` 判断"我现在该不该可见"。
   */
  let lastLefts = new Map<ActorId, number>();
  let lastLeftOf: (actor: ActorId) => number = () => 0;
  let lastSize = 140;
  /** 当前光标位置（舞台局部 CSS 坐标）；给"角色看向光标"用。 */
  let cursorPosX = 0;
  let cursorPosY = 0;

  /**
   * 把光标位置换算成**某个角色**的观看方向，并喂给它。
   *
   * 为什么要按角色各算一次：光标相对哪个角色 ⇒ 对谁就是哪个方向。
   * 全体共用一个方向 ⇒ 光标落在角色身上时他反而歪头看自己。
   */
  function applyCursorTo(actorId: ActorId): void {
    const a = actors.get(actorId);
    if (!a) return;
    const left = lastLefts.get(actorId);
    if (left === undefined) return;
    const center = left + lastSize / 2;
    const dirX = cursorDirFor(cursorPosX, center, vw);
    /**
     * 纵向参考点是**角色的头**（角色框顶边往下一点），不是舞台中心。
     *
     * ⚠️ 角色框贴舞台底边（`boxTopPx = stageHeight - size`），
     * 所以角色的"眼睛"大约在舞台下方 3/4 处；而舞台中心在正中。
     * 用舞台中心当零点 ⇒ 光标明明在角色正上方，dirY 仍然是负的（偏大），
     * 角色会莫名抬头。复验把这条列为观察项，这里一并修掉。
     */
    const headY = headReferenceY(vh, lastSize);
    const dirY = cursorDirFor(cursorPosY, headY, vh);
    a.setCursorDir(dirX, dirY);
  }

  function ensureActor(asset: Actor3DAsset): Promise<void> {
    if (actors.has(asset.actor)) return Promise.resolve();
    const inflight = pending.get(asset.actor);
    if (inflight) return inflight;
    const task = createActor3D({ asset, scene, verbose })
      .then((actor) => {
        if (destroyed) {
          actor.dispose();
          return;
        }
        actors.set(asset.actor, actor);
        if (frozen) actor.freezeRest(true);
        actor.setStageRect({
          left: lastLeftOf(asset.actor),
          size: lastSize,
          stageHeight: vh,
          stageWidth: vw,
          worldPerPx,
        });
        // ⚠️ **必须按"当前台上是谁"设可见性**，不能默认可见。
        // 审查发现（2026-12-13）：本函数是异步的（要等 glb 下载）。
        // 若 load 期间台上的人已经变了（剧本 B 顶掉剧本 A、或 PANIC_CLEAR），
        // 这里只调 setStageRect 不调 setVisible ⇒ 新角色以 `visible=true` 落在
        // `lastLeftOf=0`（窗口最左）变成"幽灵角色"，一直站着直到下次 relayout；
        // 而 `clear()` 遍历 `actors` 看不到还挂在 `pending` 里的它，拦不住。
        actor.setVisible(lastLefts.has(asset.actor));
        // ⚠️ **必须补发一次光标方向**（验收发现，2026-12-13）。
        //
        // 异步加载完成的角色，它的 `cursorX/cursorY` 还停在初值 0 ⇒
        // `gazePose(0,0)` 落在死区 ⇒ 这个角色**永远不歪头看光标**，
        // 而舞台上早已就位的角色是跟着光标的 ⇒ 同一画面里两个角色表现不一致。
        // 启动场景（只有一个角色且他是异步加载进来的）100% 必现。
        applyCursorTo(asset.actor);
        if (verbose) {
          const note = actor.loaded ? 'ok' : `FALLBACK(${actor.error ?? 'unknown'})`;
          // eslint-disable-next-line no-console
          console.info(`[stage3d] ${asset.actor} ${note}`);
        }
      })
      .catch((err) => {
        // createActor3D 自己吞了加载错误（会画占位），走到这里基本是代码问题。
        // eslint-disable-next-line no-console
        console.error('[stage3d] create failed:', asset.actor, err);
      })
      .finally(() => {
        pending.delete(asset.actor);
      });
    pending.set(asset.actor, task);
    return task;
  }

  /* ───────────────────────── 渲染循环 ───────────────────────── */

  const clock = new THREE.Clock();
  let rafId: any = null;
  let frame = 0;

  function loop(): void {
    if (destroyed) return;
    rafId = (globalThis as any).requestAnimationFrame(loop);
    const t = clock.getElapsedTime() * 1000;
    for (const a of actors.values()) a.update(t);
    renderer.render(scene, camera);
    frame += 1;
    if (frame === 1) {
      firstFrameResolve?.();
      firstFrameResolve = null;
    }
  }

  // 先给个初始尺寸，等 setSlots 时再按真实舞台校正。
  resize(vw, vh);
  loop();

  const stage: Stage3D = {
    setSlots(slots, stageWidth, stageHeight) {
      lastSize = slots.length > 0 ? Math.max(1, slots[0].size) : lastSize;
      const leftMap = new Map<ActorId, number>();
      for (const s of slots) leftMap.set(s.actor, s.left);
      lastLefts = leftMap;
      lastLeftOf = (actor) => leftMap.get(actor) ?? 0;

      resize(stageWidth, stageHeight);

      for (const s of slots) {
        const asset = ACTOR3D_ASSETS[s.actor];
        if (!asset) continue;
        // ⚠️ **未交付资产的角色不上台**（2026-12-13）。
        //
        // 未交付 ⇒ glb 不存在 ⇒ 加载失败 ⇒ 画一个灰色占位胶囊。
        // 真机实测六人同台时，台上是 2 个真人 + 4 个灰胶囊，用户根本认不出谁是谁
        // （"我好像只能看到一个"）。
        //
        // 这一道是**防御性**：玩家层已经过滤过一次（避免位置留洞），
        // 这里再挡一道，防止别的调用方绕过过滤。
        if (!asset.ready) {
          if (verbose) {
            // eslint-disable-next-line no-console
            console.info(`[stage3d] ${s.actor} 未交付，跳过（不画占位）`);
          }
          continue;
        }
        // 先按占位框摆好，资产到了再被 ensureActor 校正。
        void ensureActor(asset);
        const existing = actors.get(s.actor);
        if (existing) {
          existing.setStageRect({
            left: s.left,
            size: s.size,
            stageHeight: vh,
            stageWidth: vw,
            worldPerPx,
          });
          existing.setVisible(true);
        }
      }
      // 不在台上的收起来（不销毁：还要记住它停在哪个动作上）。
      for (const [actorId, a] of actors) {
        if (!leftMap.has(actorId)) a.setVisible(false);
      }
    },

    play(actor, actionId) {
      const a = actors.get(actor);
      if (!a) return;
      // 只播 manifest 里登记过的动作 + 中性的 'idle'（姿态库里明确定义的中立站立）。
      // 其他未知 id 一律回落待机，防止把角色拧成麻花。
      const allowed = ACTOR3D_ASSETS[actor]?.actions ?? [];
      const wanted =
        actionId === 'idle' || allowed.includes(actionId)
          ? actionId
          : (ACTOR3D_ASSETS[actor]?.idle ?? 'idle');
      a.play(wanted);
    },

    setTalking(actor) {
      for (const [id, a] of actors) a.setTalking(actor !== null && id === actor);
    },

    setSigh(actor) {
      for (const [id, a] of actors) a.setSigh(actor !== null && id === actor);
    },

    setDragged(on) {
      for (const a of actors.values()) a.setDragged(on);
    },

    feedDragVelocity(vx, vy) {
      for (const a of actors.values()) a.feedDragVelocity(vx, vy);
    },

    land() {
      for (const a of actors.values()) a.land();
    },

    setCursorPos(x, y) {
      cursorPosX = Number.isFinite(x) ? x : 0;
      cursorPosY = Number.isFinite(y) ? y : 0;
      // ⚠️ 方向必须**按角色各自**算：光标相对哪个角色 ⇒ 对谁就是哪个方向。
      // 全体共用一个"相对窗口中心"的方向 ⇒ 光标落在角色身上时他反而歪头看自己
      // （这是第一版写错的地方，验收也指出来了）。
      for (const id of Array.from(actors.keys())) applyCursorTo(id);
    },

    setVisible(actor, on) {
      actors.get(actor)?.setVisible(on);
    },

    hitTest(x, y) {
      // ⚠️ 这里是舞台局部坐标 → **角色框局部**坐标，两步都必须做：
      //   1) 横向上减角色框左边缘；
      //   2) 纵向上减角色框顶边（角色框贴舞台底边，顶边 = stageHeight - size）。
      // 只做第 1 步的话，点在屏幕下半部分永远算"压在角色上"，
      // 判据表现为"躯干中心实测 pass"——这是我自己第一版踩的坑，别退回去。
      const top = Math.max(0, vh - lastSize);
      for (const a of Array.from(actors.values()).reverse()) {
        if (!a.isVisible()) continue;
        if (a.hitTestLocal(x - lastLeftOf(a.actor), y - top)) return a.actor;
      }
      return null;
    },

    currentAction(actor) {
      return actors.get(actor)?.currentAction() ?? ACTOR3D_ASSETS[actor]?.idle ?? 'idle';
    },

    actors() {
      return Array.from(actors.keys());
    },

    /**
     * 自检用：场景里到底有几个实体在渲染。
     *
     * ⚠️ 计数口径：**只数产品方建的 group**（名字 `actor:<id>`），
     * 不数 glb 自带的根 Group —— `gltf.scene` 本身就是一个 Group，
     * 每个角色实际是 `group(我建的) → inst(= gltf.scene) → mesh`，
     * 全场景 traverse 会把两个都算进去，数字翻倍、看着像"角色被画了两遍"。
     *
     * meshes 也只数 SkinnedMesh（真人模型），占位胶囊是普通 Mesh，不算。
     */
    debugSceneCounts() {
      let groups = 0;
      let meshes = 0;
      scene.traverse((o: any) => {
        if (typeof o?.name === 'string' && o.name.startsWith('actor:')) groups += 1;
        if (o?.isSkinnedMesh) meshes += 1;
      });
      return { actors: actors.size, groups, meshes };
    },

    /**
     * 自检用：**场景里所有** group 的名字与坐标（不限名字前缀）。
     *
     * ⚠️ `debugSceneCounts` 只数 `actor:` 前缀，会漏掉"多出来的那一套"——
     * 实测踩过：画面上每个角色画了两遍（下方正常大小、上方一个小），
     * 但前缀计数说"数量一致"，于是误判成没问题。
     * 真正的判据是**画面里的人数 vs 场景里的实体数**，所以这里不做前缀过滤。
     */
    debugAllGroups() {
      const out: Array<{
        name: string;
        type: string;
        visible: boolean;
        x: number;
        y: number;
        z: number;
        scale: number;
        parent: string;
        childMeshes: number;
      }> = [];
      scene.traverse((o: any) => {
        if (!o?.isGroup) return;
        let childMeshes = 0;
        o.traverse((c: any) => {
          if (c?.isMesh || c?.isSkinnedMesh) childMeshes += 1;
        });
        out.push({
          name: typeof o.name === 'string' ? o.name : '(无名)',
          type: o.type,
          visible: o.visible === true,
          x: Number((o.position?.x ?? 0).toFixed(2)),
          y: Number((o.position?.y ?? 0).toFixed(2)),
          z: Number((o.position?.z ?? 0).toFixed(2)),
          scale: Number((o.scale?.x ?? 1).toFixed(3)),
          parent: typeof o.parent?.name === 'string' ? o.parent.name : '(无名)',
          childMeshes,
        });
      });
      return out;
    },

    debugGroups() {
      // `debugGroup()` 的返回类型可空，这里滤掉 null —— 正常的 actor 一定有值，
      // 出现 null 说明 Actor3D 实现有问题，宁可少报也不要给自检页塞一个空对象。
      return Array.from(actors.values())
        .map((a) => a.debugGroup())
        .filter((g): g is NonNullable<typeof g> => g !== null);
    },

    /** 自检用：每个角色的头发淡出状态。 */
    debugHair() {
      const out: Record<string, unknown> = {};
      for (const [id, a] of actors) out[id] = a.hairState();
      return out;
    },

    status() {
      return Object.values(ACTOR3D_ASSETS).map((asset) => {
        const a = actors.get(asset.actor);
        return {
          actor: asset.actor,
          loaded: Boolean(a?.loaded),
          ready: asset.ready,
          error: a?.error ?? null,
        };
      });
    },

    whenReady() {
      return firstFrame;
    },

    metrics(actor) {
      const a = actors.get(actor);
      if (!a) return null;
      return a.metrics();
    },

    freezeRest(on) {
      frozen = on;
      for (const a of actors.values()) a.freezeRest(on);
    },

    probeBone(actor, boneName, axis, radians) {
      const a = actors.get(actor);
      if (!a) return null;
      return a.probeBone(boneName, axis, radians);
    },

    dispose() {
      destroyed = true;
      if (rafId !== null) {
        (globalThis as any).cancelAnimationFrame?.(rafId);
        rafId = null;
      }
      for (const a of actors.values()) a.dispose();
      actors.clear();
      pending.clear();
      disposeModelCache();
      try {
        renderer.dispose();
      } catch {
        /* ignore */
      }
      if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    },
  };

  return stage;
}

/** 供自检：判断当前环境能不能开 WebGL（不能就整层降级到老路径，不许白屏）。 */
export function webglAvailable(): boolean {
  try {
    const doc = (globalThis as any).document;
    if (!doc?.createElement) return false;
    const c = doc.createElement('canvas');
    return Boolean(c.getContext?.('webgl2') ?? c.getContext?.('webgl'));
  } catch {
    return false;
  }
}

/**
 * 供自检页：**不建 3D 层**就报出每个角色的资产登记状态。
 *
 * 为什么不复用 `stage.status()`：那个要先 await 建层，而且只会报"画上了没有"；
 * 自检想区分的是「登记为未就绪」与「登记就绪但加载失败」两种情况——
 * 前者是美术还没交付（预期），后者是路径写错或文件坏了（要查）。
 */
/**
 * 供自检页：报出每个角色的**资产登记**状态（ready/file）。
 *
 * ⚠️ 这里的 `loaded` 恒为 false，它**不代表加载结果**——要看真实加载状态必须走
 * `Stage3D.status()`（那需要先建层）。早期版本把这两个概念混在一起，
 * 自检页因此显示出"claude loaded=false 但画面上有人"的自相矛盾结论，
 * 差点被当成加载失败去查。保留这条注释，防止下一个人再改回去。
 */
export function actorAssetDiag(): Array<{
  actor: ActorId;
  ready: boolean;
  file: string;
}> {
  return Object.values(ACTOR3D_ASSETS).map((asset) => ({
    actor: asset.actor,
    ready: asset.ready,
    file: asset.file,
  }));
}
