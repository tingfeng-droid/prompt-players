/**
 * player/index.ts — 时间轴播放器 + 常驻层（满足 `./contract.ts` 的 `StagePlayer`）。
 *
 * 这一版针对实测反馈做的结构性修改：
 *
 * 1. **常驻**：剧本结束后不再"清空舞台"，而是回落到常驻角色待机。
 *    没有事件的时候屏幕上一直有一个角色，符合桌宠预期。
 * 2. **单人/多人两种布局**：solo 贴窗口右下，group 在窗口宽度内均分。
 *    不再拿协议槽位 1..6 去均分屏幕——单人时套槽位会让角色飘在 41.7% 的位置。
 * 3. **气泡脱离角色容器**：气泡是舞台层的直接子节点、宽度 max-content、
 *    位置按角色中心算完再夹回视口，长文本最多 6 行。
 * 4. **待机微动作**：呼吸由 CSS 常驻，另外每 6.5~12.5 秒随机换一张该角色的
 *    非待机帧播 1.5 秒，再切回待机，切帧走 180ms 交叉淡入。
 * 5. **像素级命中**：`isOpaqueAt` 给窗口层做 alpha 采样，透明像素直接穿透。
 * 6. **退场带原因**：SCRIPT_DISMISSED 区分 timeout / user / replaced / panic，
 *    后端才能分清"用户关的"和"自己超时的"。
 *
 * 播放器依旧**不碰** Tauri：窗口尺寸通过 `dsh-stage:layout` 自定义事件请求窗口层调整。
 */

import {
  DEFAULT_AUTO_DISMISS_MS,
  DEFAULT_SLOT_OF,
  DEFAULT_STAGE_SETTINGS,
  isActorId,
} from '@dsh-stage/protocol';
import type {
  ActorId,
  PlayScriptMessage,
  QuickAction,
  StageEventMessage,
  StageSettings,
  TimelineBeat,
} from '@dsh-stage/protocol';

import { DEFAULT_RENDER_SIZE_PX } from '../stage/actor-loader';
import type {
  StageContainerLike,
  StagePlayer,
  StagePlayerDiagnostics,
  StagePlayerHost,
} from './contract';
import { createStage3D, webglAvailable, type Stage3D } from '../stage3d/stage';
import { assetOf } from '../stage3d/manifest';
import { handoffActionFor, rewriteScriptForAssets } from './assets';
import { clipFor } from '../stage3d/pose';
import {
  allFrameUrls,
  frameAlphaAt,
  idleActionIdOf,
  idleFrameUrl,
  listActorActions,
  lookupFrame,
  warmAlpha,
} from './frames';
import { computeActorLefts, computeBubbleAnchor, BUBBLE_MAX_WIDTH_CSS_PX } from './layout';
import { createContextMenu, type ContextMenu, type MenuItem } from './menu';
import {
  ACTOR_LINES,
  FAKE_EVENTS,
  FEED_ACTION,
  FEED_FALLBACK,
  FEED_LINES,
  IDLE_ACTION_WEIGHT,
  LOCAL_SCRIPTS,
  pickLine,
  REACTION_LINES,
} from './lines';
import {
  autoDismissDelayMs,
  beatLockUntil,
  decidePreempt,
  enqueueCapped,
  normalizePreempt,
  sortTimelineIndices,
} from './preempt';
import { PLAYER_CSS, STYLE_ID } from './styles';
import { buildResidentChanged } from '../window/events';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyEl = any;

/** 自定义事件名：播放器请求窗口层把窗口调到能容纳 count 个角色。 */
export const STAGE_LAYOUT_EVENT = 'dsh-stage:layout';

/** 剧本退场原因。 */
export type DismissReason = 'timeout' | 'user' | 'replaced' | 'panic';

interface ActorView {
  actor: ActorId;
  el: AnyEl;
  frames: [AnyEl, AnyEl];
  activeIdx: 0 | 1;
  currentUrl: string;
  /**
   * 当前这一帧**代表的动作 id**（由调用方直接给）。
   * 必须记在视图上：3D 层晚于 2D 建好，建好时要靠它补同步；
   * 而"从 URL 反查动作"在缺帧时必然退化（claude 没有 wave_bye.png），
   * 会把挥手补成待机。实测踩过这个坑。
   */
  currentAction: string;
}

interface BubbleView {
  actor: ActorId;
  el: AnyEl;
}

interface ActiveScript {
  script: PlayScriptMessage;
  startedAt: number;
  lockedUntil: number;
  timers: any[];
  actors: ActorId[];
}

function getDoc(): AnyEl {
  return (globalThis as any).document ?? null;
}

function getWin(): AnyEl {
  return (globalThis as any).window ?? null;
}

function viewportWidth(): number {
  const w = getWin();
  const n = Number(w?.innerWidth);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RENDER_SIZE_PX * 2;
}

/**
 * 舞台可视高度（CSS px）。
 *
 * 为什么需要它：3D 层是**正交相机**，必须知道"画布有多高"才能把模型按像素摆准；
 * 高度取错会让角色要么悬空、要么半个身子在窗口外。窗口层会随人数/尺寸改窗口高，
 * 所以每次布局都现读，不缓存。
 */
function viewportHeight(): number {
  const w = getWin();
  const n = Number(w?.innerHeight);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RENDER_SIZE_PX * 2 + 260;
}

function warn(...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console.warn('[stage-player]', ...args);
}

/** 按协议槽位给角色排序，保证 group 布局下站位稳定。 */
function orderActors(actors: readonly ActorId[]): ActorId[] {
  const seen = new Set<string>();
  const unique = actors.filter((a) => {
    if (!a || seen.has(a)) return false;
    seen.add(a);
    return true;
  });
  return unique
    .map((actor, index) => ({
      actor,
      index,
      slot: (DEFAULT_SLOT_OF as unknown as Record<string, number>)[actor] ?? 99,
    }))
    .sort((a, b) => (a.slot === b.slot ? a.index - b.index : a.slot - b.slot))
    .map((x) => x.actor);
}

export interface CreateStagePlayerOptions {
  renderSize?: number;
  verbose?: boolean;
  /**
   * 3D 层工厂（**测试注入用**；不传则走真��� `createStage3D`）。
   *
   * 为什么要它：3D 是**产品主路径**（口型循环、点头、头发淡出都只在 3D 下发生），
   * 而 Node 测试环境里 `import.meta.glob` 为空 ⇒ 2D 帧图拿不到 URL ⇒
   * `startTalk` 的 2D 分支会提前 return ⇒ **3D 之外的口型循环永远注册不上**，
   * 于是"destroy 有没有停掉口型循环"这类断言在测试里恒真＝假绿（变异测试实测存活）。
   *
   * 注入一个假 3D 层 ⇒ `use3D()` 为真 ⇒ 3D 分支被覆盖 ⇒ 断言才有意义。
   */
  stage3dFactory?: () => Promise<Stage3D>;
}

/** 角色渲染尺寸的可调范围（CSS px）。下限保证五官还看得清，上限保证 256 素材不糊。 */
export const MIN_RENDER_SIZE_PX = 110;
export const MAX_RENDER_SIZE_PX = 180;
const RENDER_SIZE_KEY = 'dsh-stage:render-size';

/**
 * 待机随机动作黑名单（只影响"没事干时随机抽一个动作"，不影响剧本/对话里点名的动作）。
 *
 * 2026-12-13 深夜，用户连拍四张"纯待机"：三张眼睛一大一小、脸不圆，一张正常。
 * 逐一比对后确认变量不是清晰度，而是**抽到了带转头/抬臂的动作**：
 * - `peek`：Head yaw ±14°，远侧眼被透视压窄 2~3px ⇒ "大小眼 + 脸不圆"；
 * - `wave_bye` / `highfive`：RightArm z 抬到 54°/58°，Q 版头大，手会插进头发/袖子 ⇒ 穿模。
 * 这三条在 140px 档位上是纯亏：看不出"在挥手"，只看出"脸歪了、手穿模了"。
 * ⇒ 待机随机池排除它们；剧本里显式点名仍然可以播。
 */
const IDLE_MICRO_BLOCKED: ReadonlySet<string> = new Set(['peek', 'wave_bye', 'highfive']);

/**
 * 2026-12-14 用户决定：**整套姿态动作先全关**，只留基础待机（呼吸 / 重心 / 视线俯仰）。
 *
 * 原因（用户当面指出，我认）：
 * 这套 3D 资产**没有配套动画**——glb 里没有任何 anim clip，所谓"干饭 / 叼烟 / 后撤"
 * 全是 `pose.ts` 用固定骨骼角度硬摆出来的，角度还是 2D 帧图时代的旧口径。
 * 资产的手/袖口在网格上是**分离件**、蒙皮权重也粗，前臂一转 -62° 袖口就直接从手臂上撕开；
 * 头歪 8° 在 40px 的脸上就是"眼睛一大一小"。动作本身就不该存在，出了问题也是必然。
 *
 * ⇒ 一刀切：任何 actionId 进 `sync3DAction` 都被折回该角色的 idle；
 *   待机随机小动作的池子也直接不跑。等资产真的配了动画（或权重修好）再改回 true。
 */
const ACTION_POSES_ENABLED = false;

/**
 * 2026-12-14 03:5x：新资产 `ds_v9.glb` 把袖筒+手**刚性绑到 Spine2（躯干）**，手臂骨骼链不再参与任何动作
 * （手臂一转就撕袖、手缩进袖里，逐壳重刷权重也没救）。所以动作白名单只登记"躯干+头"能做到的：
 * 目前只放 `swallow_gulp`（Neck -6°/Head -5°/Neck +4°/Spine2 +2°，就是"咽一下"）。
 * 其余 wave_bye / highfive / rice_alert / tea_sip / pray_shield / fan_* 全走待机，靠台词交代。
 */
const SAFE_ACTION_IDS: ReadonlySet<string> = new Set(['swallow_gulp']);

function clampRenderSize(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_RENDER_SIZE_PX;
  return Math.min(MAX_RENDER_SIZE_PX, Math.max(MIN_RENDER_SIZE_PX, Math.round(n)));
}

function storedRenderSize(): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(RENDER_SIZE_KEY);
    if (raw === null || raw === undefined) return null;
    return clampRenderSize(raw);
  } catch {
    return null;
  }
}

export function createStagePlayer(
  options: CreateStagePlayerOptions = {},
): StagePlayer & StagePlayerDiagnostics {
  let renderSize = clampRenderSize(
    Number.isFinite(options.renderSize) ? options.renderSize : storedRenderSize() ?? DEFAULT_RENDER_SIZE_PX,
  );
  const verbose = options.verbose === true;

  let containerEl: AnyEl = null;
  let layerEl: AnyEl = null;
  let quickbarEl: AnyEl = null;
  let hostRef: StagePlayerHost | null = null;
  let settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };

  /* ── 3D 层（主渲染路径） ───────────────────────────────
   * 有 WebGL 就用 3D（`stage3d/stage.ts`）；没有就整层退回 2D 帧图。
   * 两条路径共用同一套布局/命中/气泡，所以降级只要"不创建 3D 层"就够了，
   * 不需要在下面每个函数里各写一个分支。
   */
  let stage3d: Stage3D | null = null;
  /** 3D 建起来是异步的（要等 glb），期间先用 2D 顶着，建好再收起来。 */
  let stage3dReady = false;
  /** 3D 模式下角色 <img> 只作为命中框与气泡锚点，不再显示图。 */
  const use3D = (): boolean => stage3dReady && stage3d !== null;

  /** 光标在舞台内的位置（CSS px）；窗口层上报，换算成方向是 3D 层的事。 */
  let cursorInStage: { x: number; y: number } | null = null;

  /**
   * 把光标位置转给 3D 层。
   *
   * ⚠️ 位置**不是方向**：方向必须相对每个角色自己的中心算，
   * 而角色站在窗口哪一侧是 3D 层（`setSlots` 里有每个角色的 left）才知道的。
   * 按窗口中心归一化会让"光标正好落在角色身上"也算成偏离 ⇒ 角色歪头看自己。
   */
  function sync3DCursor(): void {
    if (!stage3d || !cursorInStage) return;
    try {
      stage3d.setCursorPos(cursorInStage.x, cursorInStage.y);
    } catch {
      /* 3D 层还没建好就忽略 */
    }
  }

  const views = new Map<string, ActorView>();
  const bubbles = new Map<string, BubbleView>();
  /** 帧图 URL → 动作 id 的反查缓存（每个角色一份，manifest 不变就不重建）。 */
  const urlActionCache = new Map<string, Map<string, string>>();

  /** 常驻角色：没有剧本时一直站在台上。 */
  let resident: ActorId = 'deepseek';
  let residentManual = false;
  const RESIDENT_KEY = 'dsh-stage:resident';
  const RESIDENT_MANUAL_KEY = 'dsh-stage:resident-manual';
  let ctxMenu: ContextMenu | null = null;
  /** 当前该显示哪些角色（剧本期间 = cast，空闲 = [resident]）。 */
  let currentActors: ActorId[] = [];
  let active: ActiveScript | null = null;
  let queue: PlayScriptMessage[] = [];
  let pendingReplace: PlayScriptMessage | null = null;
  let pendingTimer: any = null;
  let idleTimer: any = null;
  let microTimer: any = null;
  let sighTimer: any = null;
  /**
   * 叹气**结束**的定时器（必须登记，否则 destroy 之后还会跑）。
   *
   * ⚠️ 时长口径：3D 侧的 `SIGH` 片段是 3300ms，这里留 100ms 余量
   * （3400ms）。两套时长若不一致，3D 会先自动复位、播放器再置 null，
   * 第二次调用会因"值没变"早退 —— 无害，但口径统一更好维护。
   */
  let sighHoldTimer: any = null;
  const SIGH_HOLD_MS = 3400;

  /**
   * 一次性延迟任务的登记表（destroy 时统一清）。
   *
   * ⚠️ 为什么需要它：播放器里有一批"说完话过一会儿隐藏气泡""动作做完切回待机"
   * 这类**裸 setTimeout**。它们各自有 `destroyed` 守卫（回调里不再改 DOM），
   * 但**定时器本身仍会触发**——第三轮验收实测：destroy 后仍有定时器存活并触发。
   *
   * ⇒ 统一登记，destroy 时一次清干净。
   */
  const pendingTimeouts = new Set<any>();

  /**
   * 连点计数的复位定时器。
   *
   * ⚠️ 放在**闭包层**而不是每个角色各一个：它是"全局的连点窗口"
   * （400ms 内的连击算一组），而且 destroy 时必须能被清掉
   * ——之前它在 `ensureActor` 里（局部变量），destroy 根本够不着。
   */
  let clickWindowTimer: any = null;

  /** 登记一个一次性延迟任务（destroy 时会被清掉）。 */
  function later(fn: () => void, ms: number): any {
    const id = globalThis.setTimeout(() => {
      pendingTimeouts.delete(id);
      fn();
    }, ms);
    pendingTimeouts.add(id);
    return id;
  }
  let blinkTimer: any = null;
  let talkTimer: any = null;
  /** 口型循环的结束定时器（必须登记，否则 destroy 之后还会跑）。 */
  let talkEndTimer: any = null;
  let talkActor: ActorId | null = null;
  /** 嘴型循环的"闭嘴帧"：做动作时是动作帧，平时是待机帧。 */
  let talkBaseUrl: string | null = null;
  /** 闭嘴帧对应的动作 id（给 3D 层用，避免靠 URL 反查）。 */
  let talkBaseAction: string | undefined;
  let chatTimer: any = null;
  let mounted = false;
  let destroyed = false;
  let currentScriptId: string | null = null;
  /** 当前剧本是否"无声 peek"（只有一拍 peek、没有台词），点击才需要上报后端展开。 */
  let currentScriptIsPeek = false;

  /* ───────────────────────── DOM ───────────────────────── */

  function ensureStyle(): void {
    const d = getDoc();
    if (!d || !d.head || d.getElementById(STYLE_ID)) return;
    const style = d.createElement('style');
    style.id = STYLE_ID;
    style.textContent = PLAYER_CSS;
    d.head.appendChild(style);
  }

  function buildDom(): void {
    const d = getDoc();
    if (!d || !containerEl) return;
    if (layerEl && layerEl.parentNode) layerEl.parentNode.removeChild(layerEl);
    views.clear();
    bubbles.clear();

    const layer = d.createElement('div');
    layer.className = 'dsh-layer';

    const bar = d.createElement('div');
    bar.className = 'dsh-quickbar';
    bar.dataset.show = 'false';
    layer.appendChild(bar);
    quickbarEl = bar;

    containerEl.appendChild(layer);
    layerEl = layer;
    applyRenderSizeVar();

    // 右键菜单挂在 body 上（position:fixed），跟着视口夹位，不参与舞台布局。
    if (!ctxMenu) {
      ctxMenu = createContextMenu(d);
      try {
        // 菜单自己会挂进 #dsh-stage-root，这里只保证它被创建。
      } catch {
        /* ignore */
      }
    }
    // 兜底：WebView2 自带的右键菜单（返回/刷新/另存为）出现在桌宠上非常违和，一律屏蔽。
    // 角色自己的 contextmenu 会 stopPropagation，所以不会走到这里。
    const guard: any = d as any;
    if (!guard.__dshCtxGuard) {
      guard.__dshCtxGuard = true;
      d.addEventListener('contextmenu', (event: any) => {
        event?.preventDefault?.();
        ctxMenu?.close();
      });
    }

    // 上次换的角色要记住，重启还是他。
    try {
      const saved = globalThis.localStorage?.getItem(RESIDENT_KEY);
      if (saved && (Object.keys(DEFAULT_SLOT_OF) as string[]).includes(saved)) {
        resident = saved as ActorId;
      }
      residentManual = globalThis.localStorage?.getItem(RESIDENT_MANUAL_KEY) === '1';
    } catch {
      /* 隐私模式下读不了，用默认 */
    }
  }

  function ensureActor(actor: ActorId): ActorView | null {
    const d = getDoc();
    if (!d || !layerEl) return null;
    const existing = views.get(actor);
    if (existing) return existing;

    const el = d.createElement('div');
    el.className = 'dsh-actor';
    el.dataset.stageHit = 'actor';
    el.dataset.actor = actor;
    el.dataset.visible = 'false';
    el.style.left = '0px';

    let downAt: { x: number; y: number } | null = null;
    el.addEventListener('pointerdown', (event: any) => {
      downAt = { x: Number(event?.screenX) || 0, y: Number(event?.screenY) || 0 };
    }, true);

    /**
     * 左键点击：**分区 + 连点分级**（调研项 3）。
     *
     * ## 原来的问题
     *
     * 旧实现是**纯随机**（55% 说话 / 45% 动作）。用户点两次得到两个不同反应，
     * 体验上"像是坏的"——调研里 clawd-on-desk 与 VPet 都是**确定性的**：
     * 点哪里、点几下，决定不同反应。
     *
     * ## 现在的口径（按调研事实）
     *
     * - **分区**：点**头部**（角色框上 45%）→ 摸头反应；点**身体** → 说话/动作。
     *   VPet 注册 `TouchHeadLocate/Size` 与 `TouchBodyLocate/Size` 两块区域，
     *   分别对应摸头与摸身体。
     * - **连点分级**（clawd-on-desk 口径）：`CLICK_WINDOW_MS = 400` 内连点
     *   ≥2 次 → 连点反应；≥4 次 → 更夸张的反应。
     *
     * ⚠️ 3D 模式下**没有真正的头部命中区**（立绘是隐藏的 <img>），
     * 所以用角色框的**相对高度**近似：Q 版角色头约占框高的上 45%。
     */
    let clickCount = 0;
    /** 连点窗口的复位定时器（每角色一份；用 `later` 登记，destroy 时会被清）。 */
    let clickWindowTimer: any = null;

    function handleClick(event: any): void {
      if (ctxMenu?.isOpen()) return;
      if (downAt) {
        const dx = (Number(event?.screenX) || 0) - downAt.x;
        const dy = (Number(event?.screenY) || 0) - downAt.y;
        downAt = null;
        if (Math.hypot(dx, dy) > 6) return; // 这是拖拽，不是点击
      }
      if (active) return; // 演剧本时不插嘴

      // 连点计数：400ms 内的连击算一组（clawd-on-desk 的 CLICK_WINDOW_MS）。
      clickCount += 1;
      if (clickWindowTimer) globalThis.clearTimeout(clickWindowTimer);
      // ⚠️ 用 `later` 登记：裸 setTimeout 的话，destroy 之后它还会触发
      // （第三轮验收实测：destroy 后仍有定时器存活并触发）。
      clickWindowTimer = later(() => {
        clickWindowTimer = null;
        clickCount = 0;
      }, 400);

      // 分区：点在角色框上 45% 算摸头。
      let isHead = false;
      try {
        const rect = el.getBoundingClientRect();
        if (rect.height > 0) {
          const rel = (Number(event?.clientY) || 0) - rect.top;
          isHead = rel >= 0 && rel <= rect.height * 0.45;
        }
      } catch {
        isHead = false;
      }

      if (clickCount >= 4) {
        // 连点 ≥4 次：夸张反应（clawd-on-desk 的 double 动画）。
        playRandomAction(actor);
        sayLine(actor, pickReactionLine(actor, 'many'));
        return;
      }
      if (clickCount === 2) {
        // 连点 2 次：换一个不同的反应（不再随机）。
        playRandomAction(actor);
        sayLine(actor, pickReactionLine(actor, 'double'));
        return;
      }
      // 单击：分区决定反应。
      if (isHead) {
        sayLine(actor, pickReactionLine(actor, 'head'));
        playRandomAction(actor);
      } else {
        sayLine(actor);
      }
    }

    el.addEventListener('click', handleClick);

    // 右键：功能菜单（参考伺か/Shimeji：右键是主入口，动作可直接选）。
    el.addEventListener('contextmenu', (event: any) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      // 再右键一次 = 关掉菜单（用户要的是"弹出/收起"同一个键）
      void openActorMenu(actor, Number(event?.clientX) || 0, Number(event?.clientY) || 0);
    });

    const sway = d.createElement('div');
    sway.className = 'dsh-sway';

    const breath = d.createElement('div');
    breath.className = 'dsh-breath';

    // 每个人的呼吸节奏错开：同频呼吸一眼就能看出是同一段动画在循环。
    const breathDur = 3.2 + Math.random() * 1.3;
    breath.style.setProperty('--dsh-breath-dur', `${breathDur.toFixed(2)}s`);
    breath.style.setProperty('--dsh-breath-delay', `-${(Math.random() * breathDur).toFixed(2)}s`);
    const swayDur = 6.5 + Math.random() * 3.5;
    sway.style.setProperty('--dsh-sway-dur', `${swayDur.toFixed(2)}s`);
    sway.style.setProperty('--dsh-sway-delay', `-${(Math.random() * swayDur).toFixed(2)}s`);

    const frameA = d.createElement('img');
    frameA.className = 'dsh-frame';
    frameA.width = renderSize;
    frameA.height = renderSize;
    frameA.draggable = false;
    frameA.alt = '';
    frameA.dataset.on = 'false';
    frameA.addEventListener('load', () => {
      alphaWarmOne(frameA.getAttribute('src'));
    });

    const frameB = d.createElement('img');
    frameB.className = 'dsh-frame';
    frameB.width = renderSize;
    frameB.height = renderSize;
    frameB.draggable = false;
    frameB.alt = '';
    frameB.dataset.on = 'false';

    breath.appendChild(frameA);
    breath.appendChild(frameB);
    sway.appendChild(breath);
    el.appendChild(sway);
    layerEl.appendChild(el);
    const view: ActorView = { actor, el, frames: [frameA, frameB], activeIdx: 0, currentUrl: '', currentAction: idleActionIdOf(actor) ?? 'idle' };
    views.set(actor, view);
    return view;
  }

  function alphaWarmOne(url: string | null): void {
    if (!url) return;
    try {
      warmAlpha([url]);
    } catch {
      /* ignore */
    }
  }

  function ensureBubble(actor: ActorId): BubbleView | null {
    const d = getDoc();
    if (!d || !layerEl) return null;
    const existing = bubbles.get(actor);
    if (existing) return existing;
    const el = d.createElement('div');
    el.className = 'dsh-bubble';
    el.dataset.stageHit = 'bubble';
    el.dataset.actor = actor;
    el.dataset.show = 'false';
    el.dataset.bluff = 'false';
    el.style.left = '0px';
    el.addEventListener('click', (event: any) => {
      event?.stopPropagation?.();
      dismissActive('user');
    });
    layerEl.appendChild(el);
    const view: BubbleView = { actor, el };
    bubbles.set(actor, view);
    return view;
  }

  /* ───────────────────────── 渲染 ───────────────────────── */

  /**
   * 2D → 3D 的动作同步诊断（最近 40 条）。
   * 这类"跨层传参丢失"的问题光看结果数值是查不出来的（表面上都像"动作没生效"），
   * 必须记录每一跳：setFrame 收到什么、当时 3D 层在不在、play 有没有被真的调用。
   */
  const syncLog: Array<{ at: number; actor: string; action: string; stage3d: boolean; note: string }> = [];
  function logSync(actor: string, action: string, note: string): void {
    syncLog.push({
      at: Math.round(Date.now() % 1_000_000),
      actor,
      action,
      stage3d: stage3d !== null,
      note,
    });
    if (syncLog.length > 40) syncLog.shift();
  }

  function setFrame(view: ActorView | null, url: string | null, instant = false, actionIdHint?: string): void {
    if (!view || !url) {
      logSync(view?.actor ?? '?', actionIdHint ?? '(none)', !view ? 'no-view' : 'no-url');
      return;
    }
    // 同一个 URL 视为"没换帧"，避免同一张图反复 set src 触发重绘。
    // 但 3D 层要按动作 id 判断：连续两次播同一个动作（例如连点两次"做个动作"）
    // 时 URL 相同、动作也相同，骨骼本来就不用重启；动作不同则必须让 3D 重新起播，
    // 所以 3D 的同步放在早退之前，不能跟着 2D 一起被跳过。
    if (view.currentUrl !== url) {
      const nextIdx: 0 | 1 = view.activeIdx === 0 ? 1 : 0;
      const next = view.frames[nextIdx];
      const prev = view.frames[view.activeIdx];
      if (next) {
        next.dataset.instant = instant ? 'true' : 'false';
        next.setAttribute('src', url);
        next.dataset.on = 'true';
        if (prev) {
          prev.dataset.instant = instant ? 'true' : 'false';
          prev.dataset.on = 'false';
        }
        view.activeIdx = nextIdx;
        view.currentUrl = url;
      }
    }
    // 3D 层不换图，而是播对应姿态。
    // ⚠️ 动作 id 必须**由调用方直接给**（actionIdHint），不能靠"从图片 URL 反查"：
    // 2D manifest 里并不是每个协议动作都有对应 PNG（例如 claude 没有 wave_bye.png），
    // `lookupFrame` 会回退到待机帧，反查出来自然还是待机——表现是"剧本说要挥手，3D 站着不动"。
    // 实测证据：动作驱动验证里 wave_bye 的骨转角只有 0.006 rad，而姿态库里是 0.9+ rad。
    const wanted = actionIdHint && actionIdHint.trim() ? actionIdHint.trim() : view.currentAction;
    view.currentAction = wanted;
    logSync(view.actor, wanted, 'setFrame');
    sync3DAction(view.actor, wanted);
  }

  /** 让 3D 层播某个动作 id（查不到就回落到该角色待机动作）。 */
  function sync3DAction(actor: ActorId, actionId?: string | null): void {
    if (!stage3d) return;
    const idle = assetOf(actor)?.idle ?? 'idle';
    // 姿态动作全关时只放行 SAFE_ACTION_IDS 里的"躯干+头"动作；改回 true 则全部放行（见常量处的说明）。
    const trimmed = actionId?.trim() ?? '';
    const wanted = trimmed && (ACTION_POSES_ENABLED || SAFE_ACTION_IDS.has(trimmed)) ? trimmed : idle;
    try {
      stage3d.play(actor, wanted);
    } catch (err) {
      warn('3d play failed:', err);
    }
  }

  function hideActor(actor: ActorId): void {
    const view = views.get(actor);
    if (view) view.el.dataset.visible = 'false';
    hideBubble(actor);
  }

  function hideBubble(actor: ActorId): void {
    const b = bubbles.get(actor);
    if (!b) return;
    b.el.dataset.show = 'false';
    b.el.dataset.bluff = 'false';
    b.el.textContent = '';
    // 隐藏后清掉位置缓存：下次显示时文本必然不同，缓存留着只会添乱。
    bubbleLastPos.delete(actor as string);
  }

  function hideAllBubbles(): void {
    for (const actor of Array.from(bubbles.keys())) hideBubble(actor as ActorId);
  }

/**
 * 窗口贴左屏边时常驻角色贴左，否则贴右（由窗口层写 data-stage-side）。
 *
 * ⚠️ 默认必须是 `'right'`，而且**只在窗口真的贴左边缘时才用 'left'**。
 * 这个值决定角色在窗口内的水平位置，solo 布局下 'left' 与 'right' 相差近整个窗口宽。
 * 早期窗口层在每次 onMoved 不贴边时就把 stageSide 删掉，导致这里在
 * 'left' ↔ 'right' 之间反复跳，角色看起来"左右大幅度地闪"。
 * 现在窗口层改成粘性（只在吸附侧真的变化时才改），这里保持"读不到就当 right"。
 */
function soloSide(): 'left' | 'right' {
  try {
    const doc = getDoc();
    const side = doc?.documentElement?.dataset?.stageSide;
    return side === 'left' ? 'left' : 'right';
  } catch {
    return 'right';
  }
}

/** 待机时探头出来说的话（贴边隐藏后偶尔出来一句）。 */
const PEEK_LINES = ['我在这儿呢', '还在忙吗？', '要不要歇一会儿', '我一直都在'];

/** 没人理它时自己嘟囔的两句（自主闲聊，不接剧本）。 */
const IDLE_LINES = ['今天也辛苦啦', '要不要喝口水', '还有一堆活没干呢', '歇一会儿也没关系', '我就在边上待着'];

/** 被鼠标拎起来时喊的话（拖动开始时说一句，不刷屏）。 */
const DRAG_LINES = ['喂——放我下来', '诶诶诶？', '别拎我呀', '要飞起来了！', '轻点轻点'];

/** 松手落地时说的话。 */
const DROP_LINES = ['落地。', '站稳了。', '呼——', '放好了？'];

/**
 * 右键菜单里动作 id 的中文名（只是为了菜单好读，不参与任何逻辑）。
 * 没列到的 id 直接显示原 id —— 宁可显示英文，也不要"猜一个中文名"糊过去。
 */
const ACTION_MENU_LABEL: Readonly<Record<string, string>> = Object.freeze({
  wave_bye: '挥挥手',
  highfive: '击个掌',
  peek: '探头看看',
  retreat: '往后缩一下',
  tea_sip: '喝口茶',
  rice_alert: '扒口饭',
  smoke_think: '托腮想想',
  pray_shield: '双手合十',
  clipboard_calm: '端写字板',
  clipboard_compare: '对着板子比划',
  fan_giggle: '摇扇笑',
  fan_nag: '摇扇念叨',
  tail_wag_cheer: '摇尾巴',
  bluff_axe: '抬斧头',
  axe_smirk: '坏笑',
  sign_mock: '比划两下',
  sign_skip: '摆摆手',
  stick_tongue: '吐舌头',
  swallow_gulp: '咽一下',
});

/** 是否正被鼠标拎着（`dsh-stage:drag` 事件驱动）。 */
let draggingNow = false;

/**
 * 某角色能演的动作清单。
 *
 * ⚠️ **按渲染模式取**：
 * - 3D 模式 ⇒ 3D 姿态库登记的动作（`stage3d/manifest.ts`）；
 * - 2D 模式 ⇒ 2D 帧图清单（`actors.manifest.json`）。
 *
 * 两套清单**不是同一套 id**（2D 的 claude 没有 `wave_bye`/`peek`/`retreat`），
 * 混用会让承接动作在某一侧回落到待机帧。
 *
 * ⚠️ **两处改写剧本的地方必须用同一个来源**（验收发现，2026-12-13）：
 * 后端剧本路径与本地剧本路径口径不一致 ⇒ "按语义挑相近动作"在一条路径上是死代码。
 * 抽成函数就是为了杜绝"改一处忘另一处"。
 */
function actionListOf(actor: ActorId): readonly string[] {
  if (use3D()) return assetOf(actor)?.actions ?? [];
  return listActorActions(actor).map((item) => item.actionId);
}

/**
 * 某个角色在当前渲染模式下是否"可用"（能被演出来）。
 *
 * - 2D 模式：所有角色都有 PNG 帧图 ⇒ 都可用。
 * - 3D 模式：只有**资产已交付**的角色可用（`ready=true`）。
 *   未交付 ⇒ glb 不存在 ⇒ 加载失败 ⇒ 画灰色占位胶囊，台词也会丢。
 */
function actorAvailable(actor: ActorId): boolean {
  if (!use3D()) return true;
  return assetOf(actor)?.ready === true;
}

/**
 * 「换个角色」菜单该列谁。
 *
 * 只列可用的（`actorAvailable`），否则菜单里会出现死选项——
 * 用户点了没反应（实测反馈"切换角色这个按钮没用了"）。
 */
function switchableActors(): ActorId[] {
  return allActors().filter((a) => actorAvailable(a));
}

/**
 * 交互反应台词（调研项 3）：摸头 / 连点 2 次 / 连点 ≥4 次。
 *
 * 角色没配就退回 `ACTOR_LINES` 随机一句（不至于没话说）。
 */
function pickReactionLine(actor: ActorId, kind: 'head' | 'double' | 'many'): string {
  const group = REACTION_LINES[actor]?.[kind];
  if (group && group.length > 0) {
    return group[Math.floor(Math.random() * group.length)];
  }
  return pickLine(ACTOR_LINES[actor], '嗯……');
}

/** 重新摆位：solo 按屏幕侧贴边，group 均分；顺序决定谁站第几个。 */
function relayout(actors: ActorId[]): void {
  // ⚠️ 3D 模式下只让**已交付资产**的角色上台（2026-12-13）。
  //
  // 实测症状：真机上六人同台，claude/deepseek 是真模型，另外四个是
  // "灰胶囊"占位（glb 没交付 → 加载失败 → 画占位）。用户看到的"只看到一个"
  // 就是这个：台上混着 2 个真人 + 4 个灰胶囊，视觉上根本认不出谁是谁。
  //
  // 关键：**在算位置之前**过滤，否���未交付的角色会留下空洞（位置按 6 人算，
  // 但只有 2 个人站在那儿，中间全是空）。
  //
  // 2D 模式不过滤：那边每个角色都有 PNG 帧图，都该上场。
  const available = use3D() ? actors.filter((a) => actorAvailable(a)) : actors;
  const list = available.slice(0, 6);
  currentActors = list;
  const vw = viewportWidth();
  const sideNow = soloSide();
  const lefts = computeActorLefts(list.length, vw, {
    actorSize: renderSize,
    side: sideNow,
  });

  // 诊断：把每次 relayout 的入参记下来。
  // "角色左右闪"这类问题光看结果代码是查不出来的——必须知道**每一次重排用的什么值**。
  // 实测判据：如果 vw 或 side 在同一段稳定状态下反复变，那就是重排被错误地反复触发。
  relayoutLog.push({
    at: Math.round(Date.now() % 1000000),
    n: list.length,
    vw: Math.round(vw),
    side: sideNow,
    lefts: lefts.map((x) => Math.round(x)),
    renderSize,
  });
  if (relayoutLog.length > 40) relayoutLog.shift();

  list.forEach((actor, i) => {
    const view = ensureActor(actor);
    if (!view) return;
    view.el.style.left = `${lefts[i]}px`;
    view.el.dataset.visible = 'true';
  });
  for (const actor of Array.from(views.keys())) {
    if (!list.includes(actor as ActorId)) hideActor(actor as ActorId);
  }
  sync3DLayout(list, lefts);
  for (const actor of list) positionBubble(actor);
}

/** 最近若干次 relayout 的入参快照（自检/排障用）。 */
const relayoutLog: Array<{
  at: number;
  n: number;
  vw: number;
  side: string;
  lefts: number[];
  renderSize: number;
}> = [];

/**
 * 把同一份摆位结果同步给 3D 层。
 *
 * 关键：**摆位只算一次**，2D 的 `left` 和 3D 的 `StageSlot.left` 必须来自同一个 `lefts`
 * 数组。各算各的迟早会因为取整/取窗口宽的时机不同而错开几个像素，
 * 表现为"气泡尾巴指着人的左边一点"，很难查。
 */
function sync3DLayout(list: readonly ActorId[], lefts: readonly number[]): void {
  if (!stage3d) return;
  const slots = list.map((actor, i) => ({
    actor,
    left: lefts[i] ?? 0,
    size: renderSize,
  }));
  try {
    stage3d.setSlots(slots, viewportWidth(), viewportHeight());
  } catch (err) {
    warn('3d setSlots failed:', err);
  }
  // 3D 上台就把 2D 帧图收起来（留着 <img> 只为命中框与气泡锚点，不再显示图）。
  apply3DVisibility();
}

/** 3D 可用时隐藏 2D 立绘；不可用（加载失败/降级）时重新显示。 */
function apply3DVisibility(): void {
  const on = use3D();
  for (const view of views.values()) {
    for (const frame of view.frames) {
      if (!frame?.style) continue;
      frame.style.visibility = on ? 'hidden' : '';
    }
  }
  try {
    const layer = layerEl as any;
    // 告诉 CSS：现在是 3D 渲染，停掉 sway/breath 那几层空转动画。
    if (layer?.dataset) layer.dataset.render = on ? '3d' : '2d';
    layer?.style?.setProperty?.('--dsh-actor-bg', on ? 'none' : '');
  } catch {
    /* ignore */
  }
}

/**
 * 按"2D 当前显示的动作"补一次 3D 动作同步。
 *
 * 用途只有一个：3D 层是异步建好的（要等 glb），建好之前的动作同步会被跳过。
 * 建好之后必须拿当前状态补一次，否则 3D 会一直停在初始待机。
 */
function resyncCurrentActors(): void {
  if (!stage3d) return;
  for (const [actor, view] of views) {
    if (view.el?.dataset?.visible !== 'true') continue;
    // 用视图上记的**动作 id**，不靠 URL 反查：URL 反查在缺帧时会退化成待机。
    sync3DAction(actor as ActorId, view.currentAction);
  }
}

/** 帧图 URL → 动作 id 的反查（只服务补同步；manifest 不变就复用缓存）。 */
function actionIdForUrl(actor: ActorId, url: string | null): string {
  const fallback = assetOf(actor)?.idle ?? 'idle';
  if (!url) return fallback;
  let map = urlActionCache.get(actor);
  if (!map) {
    map = new Map<string, string>();
    for (const item of listActorActions(actor)) map.set(item.url, item.actionId);
    urlActionCache.set(actor, map);
  }
  return map.get(url) ?? fallback;
}

/**
 * 起 3D 层。失败一律静默降级到 2D —— 桌宠不能因为 WebGL 不给就整个白屏，
 * 但降级原因要打日志，否则"为什么是纸片人"会变成玄学。
 */
/**
 * 启动后把窗口"抖一下"（+2px 再改回来）。
 *
 * ## 为什么需要（2026-12-13 夜，用户三次实拍反馈）
 * 症状：重启后角色是"虚化的像素风"——像被放大成马赛克；手动改一下窗口大小立刻恢复。
 *
 * 这条**不是我猜的**：用户每次重启都能复现，而手动改尺寸（= 触发一次真正的
 * WM_SIZE → WebView2 重新栅格化）就恢复正常。所以最可靠的修法不是继续猜
 * 画布内部分辨率，而是**在启动完成后主动做一次"用户手动做的那件事"**。
 *
 * 只在 Tauri 里生效；浏览器里 dynamic import 会抛，catch 掉即可。
 */
async function nudgeWindowAtBoot(reason: string): Promise<void> {
  try {
    const winMod = await import('@tauri-apps/api/window');
    const dpiMod = await import('@tauri-apps/api/dpi');
    const win = winMod.getCurrentWindow();
    const size = await win.innerSize();
    if (!size || !size.width || !size.height) return;
    await win.setSize(new dpiMod.PhysicalSize(size.width + 2, size.height));
    await new Promise((r) => setTimeout(r, 160));
    await win.setSize(new dpiMod.PhysicalSize(size.width, size.height));
    if (verbose) warn(`window nudge ok (${reason})`);
  } catch (err) {
    // 非 Tauri 环境（自检页/浏览器）会走到这里，正常。
    if (verbose) warn(`window nudge skipped (${reason})`, err);
  }
}

/**
 * 把"画布真实分辨率 vs 窗口尺寸"打到一个本机小服务（8765），落盘成文本。
 *
 * 用途：用户报"虚"，我在这个机器上看不到真机画布，只能靠这段数字定性——
 * `canvasW / innerWidth` 应该 ≈ devicePixelRatio×2（我们是 2 倍超采样），
 * 若明显小于 innerWidth ⇒ 画布确实被 CSS 拉伸（我们的锅）；
 * 若已达标而画面仍糊 ⇒ WebView2 合成层的问题（不是画布尺寸）。
 * 只在 dev 下用；POST 失败不影响运行。
 */
function reportCanvasDiag(tag: string): void {
  try {
    const g = globalThis as any;
    const doc = g.document as any;
    const c = doc?.querySelector?.('.dsh-3d-canvas') as any;
    const payload = JSON.stringify({
      tag,
      at: new Date().toISOString(),
      innerW: g.window?.innerWidth ?? null,
      innerH: g.window?.innerHeight ?? null,
      dpr: Number(g.devicePixelRatio) || 0,
      canvasW: c?.width ?? null,
      canvasH: c?.height ?? null,
      cssW: c?.style?.width ?? null,
      cssH: c?.style?.height ?? null,
      screenW: g.screen?.width ?? null,
      screenH: g.screen?.height ?? null,
    });
    const b64 = g.btoa(unescape(encodeURIComponent(payload)));
    // 8765 上的诊断服务不一定在跑；失败要吞掉，否则 dev 下会被
    // index.html 的 unhandledrejection 画成横幅，直接糊在舞台顶部。
    void g
      .fetch(`http://127.0.0.1:8765/?name=diag_${tag}`, { method: 'POST', body: b64 })
      .catch(() => {});
  } catch {
    /* ignore */
  }
}

async function boot3D(): Promise<void> {
  if (stage3d) return;
  // ⚠️ 注入了工厂时不查 WebGL：Node 测试环境没有 WebGL，
  // 而我们要覆盖的正是 **3D 主路径**（口型循环、点头这些只在 3D 下发生）。
  if (!options.stage3dFactory && !webglAvailable()) {
    warn('WebGL 不可用，保持 2D 帧图渲染');
    return;
  }
  try {
    // ⚠️ 测试注入的工厂优先（见 CreateStagePlayerOptions.stage3dFactory 的说明）。
    const created = options.stage3dFactory
      ? await options.stage3dFactory()
      : await createStage3D({
        container: layerEl,
        verbose,
        // ⚠️ 这里**不要**再调 sync3DLayout。
        //
        // 曾经写成"onResize → sync3DLayout → setSlots → resize → onResize"，
        // 是个自激循环：每一个窗口 resize 都会再触发一次 setSlots，
        // 而 setSlots 又会重设每个角色的 rect 并触发一次渲染，
        // 表现就是**角色在屏幕上来回小幅抖动**（用户实测反馈"人物会来回晃"）。
        //
        // 正确的分工：
        //   - 窗口尺寸变化由窗口层的 `resize` 事件驱动（那边已经调了 relayout + positionBubble）；
        //   - 3D 层自己只在 `setSlots` 里按新尺寸重排，不需要反向通知。
        // 所以 onResize 留空即可 —— 它只是给调试用的钩子。
        onResize: undefined,
      });
    // ⚠️ **await 回来要重新检查 destroyed**。审查发现（2026-12-13）：
    // `boot3D` 是异步的（要等 glb）。若在加载窗口内调了 destroy()，
    // destroy 已经把 `stage3d` 置 null，而这里随后又把它赋回去 ⇒
    // **rAF 循环与 WebGL 上下文在 destroy 之后继续跑**，画布留在已移除的 layer 里；
    // 之后再 mount 会因 `apply3DVisibility` 隐藏 2D 帧、而 3D 画布在旧 layer ⇒ 舞台空白。
    if (destroyed) {
      try {
        created.dispose();
      } catch {
        /* ignore */
      }
      return;
    }
    stage3d = created;
    await stage3d.whenReady();
    if (destroyed) {
      // whenReady 期间也可能被销毁。
      try {
        stage3d.dispose();
      } catch {
        /* ignore */
      }
      stage3d = null;
      stage3dReady = false;
      return;
    }
    stage3dReady = true;
    // 建好后立刻按当前布局摆一次，否则第一帧所有人都在 x=0 叠成一坨。
    const list = currentActors.length > 0 ? currentActors : [resident];
    const lefts = computeActorLefts(list.length, viewportWidth(), {
      actorSize: renderSize,
      side: soloSide(),
    });
    sync3DLayout(list, lefts);
    // 光标可能在 3D 层建好之前就动过了 ⇒ 补发一次当前位置。
    sync3DCursor();
    // ⚠️ 还必须补一次"当前该播什么动作"。
    // 3D 层是异步建好的，而 `enterIdle()` / `playScript()` 早在它建好之前就跑完了，
    // 那时 `stage3d` 还是 null，动作同步全被静默跳过 ——
    // 表现是"3D 永远站着播待机，剧本怎么喊都不动"。
    // 实测证据：动作驱动验证里 6 个动作 3D 全部报 `3D认为在播=idle_saint`。
    resyncCurrentActors();
    if (verbose) {
      // eslint-disable-next-line no-console
      console.info('[stage-player] 3D 就绪', stage3d.status());
    }
  } catch (err) {
    warn('3D 初始化失败，回退 2D 帧图:', err);
    stage3d = null;
    stage3dReady = false;
    apply3DVisibility();
  }
}

/** 把当前尺寸写进 CSS 变量：角色框、帧图、气泡高度都跟着它走。 */
function applyRenderSizeVar(): void {
  try {
    (layerEl as any)?.style?.setProperty?.('--dsh-actor-size', `${renderSize}px`);
  } catch {
    /* ignore */
  }
}

/**
 * 改角色尺寸。三件事一起做，少一件就会出现"图变大了但气泡还压在头上"：
 * 1) 改 CSS 变量与 <img> 的 width/height；2) 重新摆位；3) 请求窗口按新尺寸重算宽高。
 */
function setRenderSize(next: number): void {
  const size = clampRenderSize(next);
  if (size === renderSize) return;
  renderSize = size;
  try {
    globalThis.localStorage?.setItem(RENDER_SIZE_KEY, String(size));
  } catch {
    /* 隐私模式忽略 */
  }
  try {
    ctxMenu?.close();
  } catch {
    /* ignore */
  }
  applyRenderSizeVar();
  for (const view of views.values()) {
    for (const frame of view.frames) {
      frame.width = size;
      frame.height = size;
    }
  }
  const count = currentActors.length > 0 ? currentActors.length : 1;
  relayout(currentActors.length > 0 ? currentActors : [resident]);
  requestLayout(count);
}

function actorCenterX(actor: ActorId): number | null {
  const view = views.get(actor);
  if (!view) return null;
  const left = Number.parseFloat(String(view.el.style.left ?? '0'));
  return (Number.isFinite(left) ? left : 0) + renderSize / 2;
}

/**
 * 气泡定位：**锚定在角色身上，朝窗口内侧生长**（口径见 `layout.ts` 的 `computeBubbleAnchor`）。
 *
 * 为什么推翻上一版：上一版是"以角色中心居中 → 夹进窗口 → 尾巴反向补偿"。
 * 实测（460 宽窗口、角色贴右、气泡 300 宽）居中需要 214..514，右边超界 54px，
 * 被夹到 154..454 ⇒ 气泡中心偏离角色中心 60px；而且**窗口一变宽，同一个气泡就换位置**，
 * 这就是用户看到的"气泡左右互博 / 时好时坏"。
 *
 * 现在：偏移是设计值（只取决于 overlap 与宽度），窗口变宽变窄时气泡与角色一起平移，
 * 相对关系不变；尾巴永远等于"角色中心 − 气泡左边缘"，永远指着人。
 *
 * ⚠️ 幂等仍必须保留：算出来和上次一样就别再写 DOM。
 * 反复写 style 会触发重排，重排又让 ResizeObserver 回调 → 再调本函数 → 再写 style，
 * 是个自激循环；表现是气泡在几个像素之间抖，看着像"时好时坏"。
 */
function positionBubble(actor: ActorId): void {
  const b = bubbles.get(actor);
  const center = actorCenterX(actor);
  if (!b || center === null) return;
  const el = b.el;
  const vw = viewportWidth();

  // 气泡上限 240，与 `window/tauri-window.ts` 的 `BUBBLE_MAX_WIDTH_CSS_PX` 必须一致。
  // ⚠️ 曾经这里写 240、那里写 300，窗口按 300 留宽而气泡只用到 240，白多 60px。
  // 两边改一个就要改另一个；`window-width-bubble.test.ts` 有断言盯这个。
  const maxW = Math.max(120, Math.min(BUBBLE_MAX_WIDTH_CSS_PX, vw - 16));

  /**
   * ⚠️ **绝不写死 `width`**（2026-12-13 真机实测修掉）。
   *
   * 上一版为了"量自然宽度"会先 `el.style.width = ''` 再读 `offsetWidth`，
   * 量到 60 就把 60 写回去（`clamp(…, 60, maxW)` 的下限）。
   * 真机诊断里同一句话的气泡在 `width=240` 与 `width=60` 之间来回跳，
   * 位置也跟着在 `left=71` / `left=329` 之间跳 —— 就是用户说的"时好时坏"。
   *
   * 原因：清空 width 后浏览器**还没重排**，读到的 offsetWidth 是旧值或 0；
   * 一旦把量到的值写回 width，下一次又量到这个被写死的值 ⇒ 越量越小。
   *
   * 现在只写 `max-width`，让 CSS 的 `width:max-content` 自然撑开；
   * 定位时读实测宽度算锚点，但**不回写 width**。
   */
  el.style.maxWidth = `${maxW}px`;

  // 实测宽度：只读不改。`visibility:hidden` 不影响布局，所以量得到真实宽度。
  const measured = (el as any).getBoundingClientRect?.()?.width ?? 0;
  const natural = Math.min(maxW, Math.max(60, measured || maxW));

  const anchor = computeBubbleAnchor({
    actorCenterX: center,
    viewportWidth: vw,
    bubbleWidth: natural,
  });

  // ⚠️ **幂等**：算出来和上次一样就别再写 DOM。
  const last = bubbleLastPos.get(actor as string);
  const next = {
    left: Math.round(anchor.left),
    width: Math.round(anchor.width),
    tail: Math.round(anchor.tail),
    vw: Math.round(vw),
  };
  if (last && last.left === next.left && last.width === next.width && last.tail === next.tail && last.vw === next.vw) {
    attachBubbleObserver(actor, el);
    return;
  }
  bubbleLastPos.set(actor as string, next);

  el.style.left = `${anchor.left}px`;
  // ⚠️ **不写 `width`** —— 只写 max-width，让 CSS 自然撑开（理由见上面）。
  el.style.setProperty('--dsh-tail-x', `${Math.round(anchor.tail)}px`);
  el.dataset.facing = anchor.facing;

  // 宽度可能因为字体/换行在下一帧才稳定，挂一个 observer 兜底
  attachBubbleObserver(actor, el);
}

/** 上一次算出来的气泡位置（用于幂等判断，避免反复写 style 触发重排）。 */
const bubbleLastPos = new Map<string, { left: number; width: number; tail: number; vw: number }>();

const bubbleObservers = new Map<string, any>();

/** 气泡宽度变化（换行/字体加载/改尺寸）时重新夹一次位置。 */
function attachBubbleObserver(actor: ActorId, el: any): void {
  if (bubbleObservers.has(actor)) return;
  try {
    const RO = (globalThis as any).ResizeObserver;
    if (typeof RO !== 'function') return;
    const obs = new RO(() => {
      if (el?.dataset?.show !== 'true') return;
      // ⚠️ 不能直接调 positionBubble —— 那会写 style，写 style 又触发 observer，
      // 哪怕最终值一样也会形成"回调 → 写 → 回调"的环路（浏览器会警告
      // "ResizeObserver loop completed with undelivered notifications"）。
      // 绕一帧再算，让布局先稳定下来。
      try {
        (globalThis as any).requestAnimationFrame?.(() => {
          if (el?.dataset?.show === 'true') positionBubble(actor);
        });
      } catch {
        /* 没有 rAF 就这次不重算，等下一次显式调用 */
      }
    });
    obs.observe(el);
    bubbleObservers.set(actor, obs);
  } catch {
    /* 没有 ResizeObserver 就只靠上面的同步计算 */
  }
}

  function showBubble(actor: ActorId, text: string, isBluff: boolean, baseUrl?: string): void {
    if (!text || settings.silentMotionOnly) {
      hideBubble(actor);
      return;
    }
    const b = ensureBubble(actor);
    if (!b) return;
    // 文本变了 ⇒ 旧的位置缓存失效，必须重算。
    // 不失效的话会出现"上一句的宽度被套到这一句上"：短句气泡被撑成上一句的宽，
    // 位置也跟着偏 —— 这也是"气泡时好时坏"的来源之一。
    if (b.el.textContent !== text) {
      bubbleLastPos.delete(actor as string);
    }
    b.el.textContent = text;
    b.el.dataset.bluff = isBluff ? 'true' : 'false';
    b.el.dataset.show = 'true';
    // 定位只走 `scheduleBubblePosition`，它会把同一个角色的旧定时器清掉。
    //
    // ⚠️ 之前是直接连着写三次 setTimeout，结果**每个气泡都攒下三条定时器**：
    // 同一句话刷新两次、定时器互相覆盖，量到的宽度一会儿是旧的、一会儿是新的，
    // 表现就是"气泡时好时坏"（用户实测反馈）。定时器必须按 actor 去重、可取消。
    scheduleBubblePosition(actor, true);
    // 说话时嘴动：在 talk 帧和"底帧"之间来回切。
    // 做动作时底帧 = 动作帧，这样嘴在动、身体仍保持动作，不会把茶碗丢掉。
    startTalk(actor, Math.min(6000, Math.max(800, text.length * 160)), baseUrl);
  }

  /**
   * 气泡定位的调度器：同步算一次 + 两个延迟补算，**同一角色只保留最新一轮**。
   *
   * 为什么必须去重：气泡每显示一次就会调它，而说话频繁时（互聊/连点）上一次的
   * 延迟定时器还没执行完，这一次又排三条 —— 越攒越多，位置在几组值之间跳，
   * 看起来就是"气泡时好时坏"。这里按 actor 记一组 timer id，进来先全清。
   */
  const bubbleTimers = new Map<string, any[]>();

  function scheduleBubblePosition(actor: ActorId, immediate = false): void {
    const key = actor as string;
    const old = bubbleTimers.get(key);
    if (old) {
      for (const t of old) {
        try {
          globalThis.clearTimeout(t);
        } catch {
          /* ignore */
        }
      }
      old.length = 0;
    }
    if (immediate) positionBubble(actor);
    const ids: any[] = [];
    // 32ms：字体/换行这一帧才稳定；
    // 160ms：**窗口尺寸的重算还没回来**（3D 切人数时 Rust 端异步 setSize，
    //        webview 的 innerWidth 要晚一拍才更新）。
    for (const delay of [32, 160]) {
      ids.push(
        globalThis.setTimeout(() => {
          positionBubble(actor);
        }, delay),
      );
    }
    bubbleTimers.set(key, ids);
  }

  /** 嘴型循环：有 talk 帧才切，没有就静默跳过（不然会拿待机帧"假动"）。 */
  function startTalk(actor: ActorId, durationMs: number, baseUrl?: string): void {
    stopTalk();
    // 3D：没有 morph target（资产限制），嘴做不出来，退一步用"点头"表达在说话。
    // 这不是省事，是资产确实没有 blendShape —— 见 stage3d/pose.ts 文件头。
    if (use3D()) {
      talkActor = actor;
      try {
        stage3d?.setTalking(actor);
      } catch {
        /* ignore */
      }
      const ms = Math.max(400, durationMs);
      talkTimer = globalThis.setTimeout(() => {
        if (talkActor === actor) stopTalk();
      }, ms);
      return;
    }
    const frame = lookupFrame(actor, 'talk');
    if (!frame?.url || frame.actionId !== 'talk') return;
    talkActor = actor;
    talkBaseUrl = baseUrl ?? null;
    // 2D 口型循环里"闭嘴"那一张该对应什么动作：做动作时就是那个动作，平时是待机。
    // 3D 不看这个（它只叠点头），但 2D 降级路径需要它，否则闭嘴帧会把动作顶掉。
    talkBaseAction = baseUrl ? undefined : (idleActionIdOf(actor) ?? undefined);
    let open = false;
    const tick = (): void => {
      const view = talkActor ? views.get(talkActor) : null;
      if (!view) return;
      open = !open;
      const closed = talkBaseUrl ?? idleFrameUrl(talkActor as ActorId);
      // 口型是瞬切，不走淡入——否则必然重影
      setFrame(view, open ? frame.url : closed, true, open ? 'talk' : (talkBaseAction ?? undefined));
      talkTimer = globalThis.setTimeout(tick, open ? 140 : 120);
    };
    talkTimer = globalThis.setTimeout(tick, 120);
    /**
     * 口型循环的**结束**定时器。
     *
     * ⚠️ 之前这是个**裸 setTimeout**（没登记、destroy 也不清）——
     * 复验指出：destroy 之后它还会跑（回调里只调 stopTalk，行为无害，
     * 但属于"destroy 后还有代码在跑"）。登记下来才能被 stopTalk/destroy 收掉。
     */
    if (talkEndTimer) globalThis.clearTimeout(talkEndTimer);
    talkEndTimer = globalThis.setTimeout(() => {
      talkEndTimer = null;
      if (talkActor === actor) stopTalk();
    }, durationMs + 400);
  }

  function stopTalk(): void {
    if (talkTimer) {
      globalThis.clearTimeout(talkTimer);
      talkTimer = null;
    }
    if (talkEndTimer) {
      globalThis.clearTimeout(talkEndTimer);
      talkEndTimer = null;
    }
    const actor = talkActor;
    talkActor = null;
    talkBaseUrl = null;
    talkBaseAction = undefined;
    if (use3D()) {
      try {
        stage3d?.setTalking(null);
      } catch {
        /* ignore */
      }
      // 3D 下不需要回切待机帧（姿态是骨骼驱动的，说话只是叠点头）。
      void actor;
      return;
    }
    if (actor && !active) setFrame(views.get(actor) ?? null, idleFrameUrl(actor), false, idleActionIdOf(actor) ?? undefined);
  }

  /* ───────────────────────── 定时器 ───────────────────────── */

  function schedule(state: ActiveScript, delayMs: number, fn: () => void): void {
    const id = globalThis.setTimeout(() => {
      try {
        fn();
      } catch (err) {
        warn('scheduled task failed:', err);
      }
    }, Math.max(0, Math.floor(delayMs)));
    state.timers.push(id);
  }

  function stopActive(): void {
    if (active) {
      for (const id of active.timers) {
        try {
          globalThis.clearTimeout(id);
        } catch {
          /* ignore */
        }
      }
      active.timers = [];
      active = null;
    }
    if (pendingTimer) {
      globalThis.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  }

  function clearIdle(): void {
    if (idleTimer) {
      globalThis.clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (microTimer) {
      globalThis.clearTimeout(microTimer);
      microTimer = null;
    }
  }

  /* ───────────────────────── 待机 ───────────────────────── */

  /** 待机中：常驻角色每 6.5~12.5 秒随便做一个小动作，再切回待机帧。 */
  function scheduleIdleTick(): void {
    clearIdle();
    const delay = 6500 + Math.random() * 6000;
    idleTimer = globalThis.setTimeout(() => {
      idleTimer = null;
      if (!active && !destroyed && mounted) playIdleMicroMotion();
      scheduleIdleTick();
    }, delay);
  }

  function playIdleMicroMotion(): void {
    // 姿态动作全关（见 ACTION_POSES_ENABLED）：待机只剩呼吸/重心/视线，不跑随机动作。
    if (!ACTION_POSES_ENABLED) return;
    const view = views.get(resident);
    if (!view) return;

    /**
     * 动作池：3D 用**姿态库**的动作 id，2D 用帧图清单。
     *
     * ⚠️ 3D 模式以前用 `listActorActions()`（2D 帧图清单）——
     * 3D 接过渲染后 2D 帧图被隐藏，3D 层收到的 id 会被 `stage.play` 过滤掉
     * 回落到待机 ⇒ **3D 模式下待机时从不做小动作**，只剩呼吸。
     * 这是"待机很丑，都没怎么动"的一部分原因（用户实测反馈）。
     *
     * 调研口径：MateEngine 每 12 秒换一个 idle 动画；
     * clawd-on-desk 的 idle 池每条带不同时长（6500/13500/14000ms）。
     */
    const is3D = use3D();
    const idleAction = is3D
      ? (assetOf(resident)?.idle ?? 'idle')
      : lookupFrame(resident, 'idle').actionId;
    const pool3d = (assetOf(resident)?.actions ?? []).filter(
      (id) => !id.startsWith('idle_') && !IDLE_MICRO_BLOCKED.has(id),
    );
    const pool2d = listActorActions(resident).filter(
      (item) => item.actionId !== idleAction && !item.actionId.startsWith('idle_'),
    );
    if (is3D && pool3d.length === 0) return;
    if (!is3D && pool2d.length === 0) return;

    // 按性格加权：DeepSeek 更爱扒饭、Grok 更爱耍宝，不然六个人动作一模一样
    const weights = IDLE_ACTION_WEIGHT[resident] ?? {};
    let total = 0;
    const candidates = is3D ? pool3d : pool2d.map((i) => i.actionId);
    for (const id of candidates) total += Math.max(1, weights[id] ?? 1);
    let roll = Math.random() * total;
    let pickId = candidates[0];
    for (const id of candidates) {
      roll -= Math.max(1, weights[id] ?? 1);
      if (roll <= 0) {
        pickId = id;
        break;
      }
    }
    const pickUrl = is3D ? (idleFrameUrl(resident) ?? '') : (pool2d.find((i) => i.actionId === pickId)?.url ?? '');
    // 边做边说话：底帧传动作帧，嘴动的时候身体还在做这个动作
    setFrame(view, pickUrl, false, pickId);
    if (Math.random() < 0.7) {
      showBubble(resident, pickLine(ACTOR_LINES[resident], '嗯……'), false, pickUrl);
    }
    // 每个动作该停多久不一样，固定 1.5 秒看起来像机器人在切图
    const hold = 1200 + Math.random() * 1500;
    microTimer = globalThis.setTimeout(() => {
      microTimer = null;
      if (active || destroyed) return;
      // 四分之一概率连着做第二个动作（像"喝完茶又擦了擦嘴"），比单次切换自然
      if (Math.random() < 0.25 && candidates.length > 1) {
        const secondId = candidates[Math.floor(Math.random() * candidates.length)];
        const secondUrl = is3D
          ? (idleFrameUrl(resident) ?? '')
          : (pool2d.find((i) => i.actionId === secondId)?.url ?? '');
        stopTalk();
        setFrame(view, secondUrl, false, secondId);
        if (Math.random() < 0.6) {
          showBubble(resident, pickLine(ACTOR_LINES[resident], '嗯……'), false, secondUrl);
        }
        microTimer = globalThis.setTimeout(() => {
          microTimer = null;
          if (active || destroyed) return;
          stopTalk();
          setFrame(view, idleFrameUrl(resident), false, idleActionIdOf(resident) ?? undefined);
        }, 1000 + Math.random() * 800);
        return;
      }
      stopTalk();
      setFrame(view, idleFrameUrl(resident), false, idleActionIdOf(resident) ?? undefined);
    }, hold);
  }

  /** 空场时偶尔拉一个人来搭两句话（常驻角色必须在其中，否则用户看不懂谁在跟谁聊）。 */
  function scheduleChat(): void {
    if (chatTimer) globalThis.clearTimeout(chatTimer);
    const delay = 150000 + Math.random() * 150000; // 2.5~5 分钟
    chatTimer = globalThis.setTimeout(() => {
      chatTimer = null;
      try {
        if (!destroyed && mounted && !active && settings.chatterLevel !== 'quiet' && Math.random() < 0.6) {
          const pool = LOCAL_SCRIPTS.filter((s) => s.cast.includes(resident));
          if (pool.length > 0) {
            const pick = pool[Math.floor(Math.random() * pool.length)];
            playBeats(pick.cast as ActorId[], pick.lines as { actor: ActorId; line: string }[]);
          }
        }
      } finally {
        scheduleChat();
      }
    }, delay);
  }

  function clearSigh(): void {
    if (sighTimer) {
      globalThis.clearTimeout(sighTimer);
      sighTimer = null;
    }
    // ⚠️ 叹气的**结束**定时器也要清（第三轮验收发现，2026-12-13）：
    // 它原来是裸 setTimeout ⇒ destroy 之后仍会跑（回调里改 dataset、setSigh(null)）。
    if (sighHoldTimer) {
      globalThis.clearTimeout(sighHoldTimer);
      sighHoldTimer = null;
    }
  }

  /**
   * 眨眼：3.2~6.8 秒一次，闭眼帧只停 110~150ms。
   * 只有 manifest 里真的有 blink 帧的角色才会眨（`lookupFrame` 会回退到待机帧，
   * 所以要判断 actionId，否则会拿待机帧"眨"一下，看着像抽搐）。
   */
  function scheduleBlink(): void {
    if (blinkTimer) globalThis.clearTimeout(blinkTimer);
    blinkTimer = globalThis.setTimeout(() => {
      blinkTimer = null;
      if (!destroyed && mounted && !active && !microTimer) {
        // 大多数人待机是睁眼、眨一下闭眼；Claude 待机本来就是闭眼月牙，
        // 所以给他做的是 `open_eye`（反过来：偶尔睁眼看一下）。
        const blink = lookupFrame(resident, 'blink');
        const openEye = lookupFrame(resident, 'open_eye');
        const flip =
          blink?.actionId === 'blink'
            ? blink
            : openEye?.actionId === 'open_eye'
              ? openEye
              : null;
        const view = views.get(resident);
        if (view && flip?.url) {
          setFrame(view, flip.url, false, flip.actionId);
          later(() => {

            if (!active && !destroyed) setFrame(views.get(resident) ?? null, idleFrameUrl(resident), false, idleActionIdOf(resident) ?? undefined);
          }, 110 + Math.random() * 40);
        }
      }
      scheduleBlink();
    }, 3200 + Math.random() * 3600);
  }

  /* ─────────────────── 右键菜单 / 点击互动 ─────────────────── */

  const ACTOR_LABEL: Record<string, string> = {
    claude: 'Claude',
    deepseek: 'DeepSeek',
    gpt: 'GPT',
    gemini: 'Gemini',
    qwen: '千问',
    grok: 'Grok',
  };

  function allActors(): ActorId[] {
    return Object.keys(DEFAULT_SLOT_OF) as ActorId[];
  }

  /** 让某个角色说一句（不打断剧本；剧本演出中由剧本说话）。 */
  function sayLine(actor: ActorId, text?: string): void {
    if (!mounted) return;
    const line = text ?? pickLine(ACTOR_LINES[actor], '我在。');
    showBubble(actor, line, false);
    later(() => {

      if (!active) hideBubble(actor);
    }, 4200);
  }

  function playActionOnce(actor: ActorId, url: string, ms = 1800, actionIdHint?: string): void {
    const view = views.get(actor);
    if (!view) return;
    setFrame(view, url, false, actionIdHint);
    later(() => {

      if (active || destroyed) return;
      setFrame(view, idleFrameUrl(actor), false, idleActionIdOf(actor) ?? undefined);
    }, ms);
  }

  /**
   * 右键菜单里点一个动作 → 用**3D 姿态库的 action id** 驱动（不是 2D 帧图）。
   *
   * 为什么不复用 `playActionOnce(url)`：那条路要一个 PNG URL，
   * 而菜单现在用的 id 未必在 2D manifest 里有对应帧（claude 没有 wave_bye.png）。
   * 这里直接走 3D 链路，2D 帧图只当降级兜底：查不到就不切图，3D 照样按 id 播。
   *
   * 播多久：`clipFor(id).durationMs`（非循环动作播一遍就回待机；
   * 循环动作给 2.2 秒看个意思，然后回待机——不能让它一直循环下去）。
   */
  function pickMenuAction(actor: ActorId, actionId: string): void {
    if (!mounted || destroyed) return;
    const view = views.get(actor);
    if (!view) return;
    const clip = clipFor(actionId);
    const holdMs = clip.loop ? 2200 : Math.max(600, clip.durationMs + 200);
    // 2D 兜底帧：查得到就切，查不到就保持原样（3D 是主渲染路径）。
    const frame = lookupFrame(actor, actionId);
    const url = frame?.actionId === actionId ? frame.url : null;
    setFrame(view, url, false, actionId);
    // 3D 必须单独调一次：`setFrame` 里的 `sync3DAction` 只在 url 非空时才走，
    // 而这里 url 可能是 null（该角色 2D 没这个动作的帧）。
    sync3DAction(actor, actionId);
    // 顺手说一句，让人知道"点了有反应"
    sayLine(actor, pickLine(ACTOR_LINES[actor], '嗯。'));
    later(() => {

      if (active || destroyed) return;
      stopTalk();
      setFrame(view, idleFrameUrl(actor), false, idleActionIdOf(actor) ?? undefined);
    }, holdMs);
  }

  /**
   * 随机抽一个动作。
   *
   * ⚠️ **3D 模式必须从 3D 姿态库抽**（`assetOf(actor).actions`），
   * 不能用 `listActorActions(actor)`——那是 **2D 帧图清单**。
   * 3D 接过渲染后 2D 帧图被隐藏，2D 清单里的动作在屏幕上没有对应表现，
   * 抽到它们就是"点了没反应"（用户实测反馈）。
   */
  function randomActionOf(actor: ActorId): { actionId: string; url: string } | null {
    // 姿态动作全关（见 ACTION_POSES_ENABLED）：谁也不许再被随机点名做动作。
    if (!ACTION_POSES_ENABLED) return null;
    if (use3D()) {
      const actions = (assetOf(actor)?.actions ?? []).filter(
        (id) => !id.startsWith('idle_') && !IDLE_MICRO_BLOCKED.has(id),
      );
      if (actions.length === 0) return null;
      const actionId = actions[Math.floor(Math.random() * actions.length)];
      // 3D 下 url 没有意义（画面由骨骼驱动），但 playActionOnce 需要它做 2D 兜底，
      // 所以给一个该角色一定有的待机帧 url（取不到就给空串，2D 侧会忽略）。
      return { actionId, url: idleFrameUrl(actor) ?? '' };
    }
    const idleAction = lookupFrame(actor, 'idle').actionId;
    const pool = listActorActions(actor).filter(
      (item) => item.actionId !== idleAction && !item.actionId.startsWith('idle_'),
    );
    if (pool.length === 0) return null;
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function playRandomAction(actor: ActorId): void {
    const pick = randomActionOf(actor);
    if (!pick) {
      sayLine(actor);
      return;
    }
    playActionOnce(actor, pick.url, 1400 + Math.random() * 900, pick.actionId);
  }

  /**
   * 某个角色**实际拥有**的投喂动作 id。
   *
   * ⚠️ 动作是每个角色各有一份的：`swallow_gulp` 只有 deepseek/gemini 有、
   * `rice_alert` 只有 deepseek 有、`tea_sip` 只有 claude 有。
   * 直接用全局映射 ⇒ 给 claude 投饭时给了一个它没有的动作 ⇒ **点了没反应**
   * （真机自动巡检实测：`投喂→rice` 与 `投喂→snack` 两项失败）。
   *
   * ⇒ 按角色清单依次回退（目标动作 → 同类动作 → 待机），保证"投喂一定有反应"。
   */
  function feedActionFor(actor: ActorId, food: 'tea' | 'rice' | 'snack'): string {
    const list = use3D() ? assetOf(actor)?.actions ?? [] : listActorActions(actor).map((i) => i.actionId);
    const wanted = FEED_ACTION[food] ?? 'idle';
    if (list.includes(wanted)) return wanted;
    for (const candidate of FEED_FALLBACK[food] ?? []) {
      if (list.includes(candidate)) return candidate;
    }
    // 兜底：角色的待机动作（至少有反应）。
    return use3D() ? (assetOf(actor)?.idle ?? 'idle') : (idleActionIdOf(actor) ?? 'idle');
  }

  function feedActor(actor: ActorId, food: 'tea' | 'rice' | 'snack'): void {
    const emoji = food === 'tea' ? '🍵' : food === 'rice' ? '🍚' : '🍪';
    sayLine(actor, `${emoji} ${pickLine(FEED_LINES[food], '谢谢。')}`);
    const actionId = feedActionFor(actor, food);
    if (use3D()) {
      // 3D 下直接用动作 id 驱动（2D 帧图只当降级兜底）。
      pickMenuAction(actor, actionId);
      return;
    }
    const action = lookupFrame(actor, actionId);
    if (action?.url) playActionOnce(actor, action.url, 2400, action.actionId);
  }

  function sendResidentState(): void {
    if (!hostRef) return;
    try {
      hostRef.send(buildResidentChanged(resident, residentManual));
    } catch (err) {
      warn('send RESIDENT_CHANGED failed:', err);
    }
  }

  function persistManualResident(actor: ActorId): void {
    resident = actor;
    residentManual = true;
    try {
      globalThis.localStorage?.setItem(RESIDENT_KEY, actor);
      globalThis.localStorage?.setItem(RESIDENT_MANUAL_KEY, '1');
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
    sendResidentState();
  }

  /** 用户在菜单里重新允许“按窗口自动换班”。当前角色先保留，直到下一次窗口场景变化。 */
  function enableAutoHandoff(): void {
    residentManual = false;
    try {
      globalThis.localStorage?.setItem(RESIDENT_MANUAL_KEY, '0');
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
    sendResidentState();
  }

  /** 后端自动换班剧本下发新 resident；这是远端状态，不能再回发事件形成循环。 */
  function applyRemoteResident(actor: ActorId): void {
    if (residentManual || !isActorId(actor) || actor === resident) return;
    resident = actor;
    try {
      globalThis.localStorage?.setItem(RESIDENT_KEY, actor);
      // 不写 '1'：自动换班仍然是自动模式。
      globalThis.localStorage?.setItem(RESIDENT_MANUAL_KEY, '0');
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
  }

  function switchResident(actor: ActorId): void {
    // 再次选择当前角色也视为明确锁定，避免后端窗口自动换班继续覆盖用户选择。
    if (actor === resident) {
      if (actorAvailable(actor)) persistManualResident(actor);
      sayLine(actor);
      return;
    }
    // 切到不可用的角色（3D 下未交付资产）等于什么都没发生 —— 别让人以为切成功了。
    if (!actorAvailable(actor)) {
      warn('switchResident: 该角色当前不可用', actor);
      return;
    }
    persistManualResident(actor);
    // ⚠️ **换人总是要生效**，哪怕正在演出剧本。
    // 旧写法是 `if (!active)` 才 relayout ⇒ 演出期间点"换个角色"完全没反应
    // （用户实测反馈"切换角色这个按钮没用了"）。
    // 演出中换人只换常驻位，不打断正在演的剧本。
    relayout([actor]);
    setFrame(views.get(actor) ?? null, idleFrameUrl(actor), false, idleActionIdOf(actor) ?? undefined);
    requestLayout(1);
    // 换人之后先自我介绍一句，再做个动作，否则"换了但没反应"
    sayLine(actor, `${pickLine(ACTOR_LINES[actor], '我来了。')}`);
    later(() => {

      if (!active) playRandomAction(actor);
    }, 900);
  }

  function playBeats(cast: ActorId[], beats: { actor: ActorId; line: string }[]): void {
    if (beats.length === 0) return;
    const timeline = beats.map((beat, i) => ({
      atMs: i * 2400,
      actor: beat.actor,
      slot: DEFAULT_SLOT_OF[beat.actor] ?? 1,
      // ⚠️ 动作 id 要按渲染模式取：3D 下用 3D 姿态库的待机动作，
      // 2D 帧图的 id（`lookupFrame(...).actionId`）在 3D 里未必被登记，
      // 会被 `stage.play` 过滤掉回落到 idle —— 看着像"动作没播"。
      action: use3D()
        ? (assetOf(beat.actor)?.idle ?? 'idle')
        : lookupFrame(beat.actor, 'idle').actionId,
      bubble: beat.line,
      durationMs: 2300,
    }));
    const script = {
      type: 'PLAY_SCRIPT',
      scriptId: `local-${Date.now()}`,
      // 必须是协议里定义的 StageMode；'solo'/'group' 这类自造词会被守卫整条丢掉
      mode: cast.length > 1 ? 'duo_silent' : 'solo_idle',
      priority: 'normal',
      autoDismissMs: 3200 + beats.length * 2400,
      cast,
      preempt: 'replace',
      timeline,
    } as unknown as PlayScriptMessage;
    // ⚠️ 本地剧本也要按资产交付状态改写：本地脚本的 cast 里同样可能有
    // 未交付的角色（`LOCAL_SCRIPTS` / `FAKE_EVENTS` 是写死的六人名单），
    // 不过滤的话那些台词会整个消失（applyBeat 找不到 view 就返回）。
    startScript(rewriteScriptForAssets(script, actorAvailable, actionListOf));
  }

  /**
   * 「演一小段」：随机开场，**人数也随机**（2 / 3 / 4 / 全员）。
   *
   * 之前是"从 20 段写死剧本里抽一段"，那些剧本的 cast 全是 2~3 人，
   * 所以永远看不到 4 人或六人同台。现在按随机人数现编：
   * 先定人数 → 抽人 → 每人从自己的台词池里拿一句 → 依次开口。
   *
   * 只用当前已交付的角色（`actorAvailable`），没交付的角色不给台词，
   * 否则台上会"空气说话"。
   */
  function playLocalScene(): void {
    const available = (Object.keys(ACTOR_LINES) as ActorId[]).filter((a) => actorAvailable(a));
    if (available.length === 0) return;
    // 常驻角色优先在场：抽到的人里必须包含它，否则它站着不说话很怪。
    const pool = available.filter((a) => a !== resident);
    const shuffledPool = pool.slice();
    for (let i = shuffledPool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffledPool[i];
      shuffledPool[i] = shuffledPool[j];
      shuffledPool[j] = tmp;
    }
    const roll = Math.random();
    const wanted = roll < 0.35 ? 2 : roll < 0.65 ? 3 : roll < 0.85 ? 4 : 6;
    const cast: ActorId[] = [resident, ...shuffledPool].slice(0, Math.min(wanted, available.length));
    if (cast.length < 2) {
      // 只剩一个角色可用：退回写死的剧本池，保证至少能演。
      const pick = LOCAL_SCRIPTS[Math.floor(Math.random() * LOCAL_SCRIPTS.length)];
      playBeats(pick.cast as ActorId[], pick.lines as { actor: ActorId; line: string }[]);
      return;
    }
    // 2026-12-14：本地"演一小段"不再只是"每人念一句"。
    // 45% 概率演一段写好的对手戏（有人接话、有翻车点），
    // 否则随机抽人：2~3 人时每人说两轮，4/6 人时每人一句（不然一场要演二十秒）。
    const playable = LOCAL_SCRIPTS.filter((s) => s.cast.every((a) => available.includes(a as ActorId)));
    if (playable.length > 0 && Math.random() < 0.45) {
      const pick = playable[Math.floor(Math.random() * playable.length)];
      playBeats(pick.cast as ActorId[], pick.lines as { actor: ActorId; line: string }[]);
      return;
    }
    const rounds = cast.length <= 3 ? 2 : 1;
    const lines: { actor: ActorId; line: string }[] = [];
    for (let round = 0; round < rounds; round += 1) {
      for (const actor of cast) lines.push({ actor, line: pickLine(ACTOR_LINES[actor], '……') });
    }
    playBeats(cast, lines);
  }

  function playFakeEvent(id: string): void {
    const found = FAKE_EVENTS.find((item) => item.id === id);
    if (!found) return;
    playBeats(found.cast as ActorId[], found.lines as { actor: ActorId; line: string }[]);
  }

  /** 尺寸档位。改了以后窗口宽高、气泡高度、菜单位置都会跟着重算。 */
  function sizeMenuItems(): MenuItem[] {
    const steps = [110, 125, 140, 155, 170, 180];
    return steps.map((size) => ({
      kind: 'item' as const,
      label: `${size === renderSize ? '●' : '　'} ${size}px${size === 140 ? '（默认）' : ''}`,
      onPick: () => setRenderSize(size),
    }));
  }

  function settingsMenuItems(): MenuItem[] {    const toggle = (label: string, key: keyof StageSettings): MenuItem => {
      const on = Boolean((settings as any)[key]);
      return {
        kind: 'item',
        label: `${on ? '✓' : '　'} ${label}`,
        onPick: () => {
          const next = { ...settings, [key]: !on } as StageSettings;
          settings = next;
          try {
            hostRef?.updateSettings?.(next);
          } catch {
            /* 宿主没实现就只在本进程生效 */
          }
          if (next.silentMotionOnly) hideAllBubbles();
        },
      };
    };
    return [
      toggle('贴边自动隐藏', 'edgeAutoHide'),
      toggle('静默模式（只做动作）', 'silentMotionOnly'),
      toggle('始终置顶', 'alwaysOnTop'),
    ];
  }

  async function openActorMenu(actor: ActorId, _x: number, _y: number): Promise<void> {
    if (!ctxMenu) return;
    // ⚠️ 2026-12-14：**「做个动作」子菜单已整块删除**，别再照着旧注释往回加。
    //
    // 用户原话："现在的动作都是 2D 下的动作，都不能用，清掉吧"。
    // 现状是这套资产还没配动画（`ACTION_POSES_ENABLED=false`，只放行 `SAFE_ACTION_IDS=['swallow_gulp']`），
    // 菜单列出十几个动作 id 点下去画面一动不动 ⇒ 全是死选项。
    // 等真配了动画（`stage3d/pose.ts` 的 `ACTION_CLIPS` + manifest.actions 对齐）再重建这一项。
    const items: MenuItem[] = [
      {
        kind: 'drill',
        label: '换个角色',
        items: () => [
          {
            kind: 'item' as const,
            label: `${residentManual ? '　' : '✓'} 自动换班（按窗口）`,
            onPick: () => enableAutoHandoff(),
          },
          { kind: 'sep' as const },
          // ⚠️ 只列**可用**的角色（2026-12-13）。
          //
          // 旧实现列 `allActors()`（全部 6 个），但未交付资产的角色在 3D 模式下
          // 会被 `relayout` 的可用性过滤直接丢掉 ⇒ 点下去"什么都没发生"。
          // 用户实测反馈"切换角色这个按钮没用了"——根就在这里：
          // 6 个选项里 4 个是死选项。
          //
          // 2D 模式下所有角色都有 PNG 帧图，照旧全列。
          ...switchableActors().map((item) => ({
            kind: 'item' as const,
            label: `${residentManual && item === resident ? '●' : item === resident ? '○' : '　'} ${ACTOR_LABEL[item] ?? item}`,
            onPick: () => switchResident(item),
          })),
        ],
      },
      { kind: 'item', label: '说句话', onPick: () => sayLine(actor) },
      {
        kind: 'drill',
        label: '投喂',
        items: () => [
          { kind: 'item' as const, label: '🍵 一杯茶', onPick: () => feedActor(actor, 'tea') },
          { kind: 'item' as const, label: '🍚 一碗饭', onPick: () => feedActor(actor, 'rice') },
          { kind: 'item' as const, label: '🍪 一点零食', onPick: () => feedActor(actor, 'snack') },
        ],
      },
      { kind: 'item', label: '演一小段', onPick: () => playLocalScene() },
      {
        kind: 'drill',
        label: '触发事件',
        items: () =>
          FAKE_EVENTS.map((item) => ({
            kind: 'item' as const,
            label: item.label,
            onPick: () => playFakeEvent(item.id),
          })),
      },
      { kind: 'sep' },
      { kind: 'drill', label: '大小', items: () => sizeMenuItems() },
      { kind: 'drill', label: '设置', items: () => settingsMenuItems() },
    ];
    // 菜单贴着角色摆，不盖住它
    const view = views.get(actor);
    let anchor = { left: 0, top: 0, right: 0, bottom: 0 };
    try {
      const rect = (view?.el as any)?.getBoundingClientRect?.();
      if (rect) {
        anchor = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      }
    } catch {
      /* 量不到就让它贴左上角，至少不盖人 */
    }
    // 再右键一次 = 收起（toggle 内部处理"刚被 pointerdown 关掉"的情形）
    ctxMenu.toggle(items, anchor);
  }

  /** 偶尔来一次明显的深呼吸（叹气），跟常规呼吸区分开。 */
  function scheduleSigh(): void {
    clearSigh();
    const delay = 28000 + Math.random() * 38000;
    sighTimer = globalThis.setTimeout(() => {
      sighTimer = null;
      if (!destroyed && mounted) {
        const list = Array.from(views.values()).filter(
          (v) => v.el.dataset?.visible === 'true' && v.el.dataset?.speaking !== 'true',
        );
        if (list.length > 0) {
          const target = list[Math.floor(Math.random() * list.length)];
          target.el.dataset.sigh = 'true';
          // ⚠️ 3D 模式下 CSS 动画不生效（立绘是隐藏的 <img>）⇒ 必须让 3D 层叠 `__sigh`。
          // 不做这一步，3D 下角色永远不叹气（`SIGH` 只定义不引用＝死数据，复验发现）。
          const sighActor = target.el.dataset.actor as ActorId | undefined;
          try {
            stage3d?.setSigh(sighActor ?? null);
          } catch {
            /* 3D 层还没建好就忽略 */
          }
          // ⚠️ 登记成 `sighHoldTimer`（destroy 时能被 clearSigh 清掉）。
          if (sighHoldTimer) globalThis.clearTimeout(sighHoldTimer);
          sighHoldTimer = globalThis.setTimeout(() => {
            sighHoldTimer = null;
            if (target.el?.dataset) target.el.dataset.sigh = 'false';
            try {
              stage3d?.setSigh(null);
            } catch {
              /* ignore */
            }
          }, SIGH_HOLD_MS);
        }
      }
      scheduleSigh();
    }, delay);
  }

  /** 回落到常驻：只留 resident 一个，其它淡出。 */
  function enterIdle(): void {
    currentScriptId = null;
      currentScriptIsPeek = false;
    const actor = resident;
    relayout([actor]);
    for (const other of Array.from(views.keys())) {
      if (other !== actor) hideActor(other as ActorId);
    }
    hideAllBubbles();
    if (quickbarEl) {
      quickbarEl.dataset.show = 'false';
      quickbarEl.innerHTML = '';
    }
    setFrame(views.get(actor) ?? null, idleFrameUrl(actor), false, idleActionIdOf(actor) ?? undefined);
    scheduleIdleTick();
    scheduleSigh();
    scheduleBlink();
    scheduleChat();
    requestLayout(1);
    startDiag();
    // 巡检要等窗口层收到后端 HELLO（features.diag）才开 —— 见 `enableAutoProbe`。
    if (diagAutoProbe) startAutoProbe();
  }

  /* ───────────────────────── 剧本 ───────────────────────── */

  function requestLayout(count: number): void {
    try {
      const w = getWin();
      const Ctor = (globalThis as any).CustomEvent;
      if (!w || typeof Ctor !== 'function') return;
      w.dispatchEvent(new Ctor(STAGE_LAYOUT_EVENT, { detail: { count, size: renderSize } }));
    } catch {
      /* 窗口层没接就按当前尺寸摆，不致命 */
    }
  }

  function renderQuickActions(actions: QuickAction[] | undefined): void {
    const d = getDoc();
    if (!d || !quickbarEl) return;
    quickbarEl.innerHTML = '';
    const list = Array.isArray(actions) ? actions.filter((a) => a && typeof a.id === 'string') : [];
    if (list.length === 0) {
      quickbarEl.dataset.show = 'false';
      return;
    }
    for (const action of list.slice(0, 4)) {
      const btn = d.createElement('button');
      btn.type = 'button';
      btn.className = 'dsh-quick';
      btn.dataset.stageHit = 'quick-action';
      btn.dataset.targetId = action.id;
      btn.dataset.style = action.style ?? 'default';
      btn.textContent = String(action.label ?? action.id);
      btn.addEventListener('click', (event: any) => {
        event?.stopPropagation?.();
        sendActionClicked(action.id);
      });
      quickbarEl.appendChild(btn);
    }
    quickbarEl.dataset.show = 'true';
  }

  function sendActionClicked(actionId: string): void {
    if (!hostRef) return;
    const event: StageEventMessage = {
      type: 'STAGE_EVENT',
      event: 'ACTION_CLICKED',
      actionId,
      ...(currentScriptId ? { scriptId: currentScriptId } : {}),
    };
    try {
      hostRef.send(event);
    } catch (err) {
      warn('send ACTION_CLICKED failed:', err);
    }
  }

  /* ───────────────────────── 诊断上报 ─────────────────────────
   *
   * 存在的理由：Tauri 舞台是**透明无边框的 WebView2 窗口**，
   * 在受限桌面会话里 `CopyFromScreen` 截到纯白、`PrintWindow` 返回 false
   * ——真机上的显示缺陷（角色不显示、气泡错位）没法靠截图取证。
   *
   * 所以让前端自己把运行时状态报回后端，由后端写日志。
   */
  /**
   * 诊断开关（前端这一侧）。
   *
   * 只在**后端说开**（`features.diag === true`，即后端以 `STAGE_DIAG=1` 启动）时才发。
   *
   * ⚠️ 不能"总是发"：后端对每条 STAGE_EVENT 都重置空闲计时，
   * 前端每 1.5 秒发一条 ⇒ **空闲自演永远等不到空闲**，一次都不触发
   * （这是我踩过的坑）。诊断上报是机器噪声，不该占用"用户活动"的名额。
   */
  let diagEnabled = false;
  /**
   * 自动巡检开关：**由外部开启**（`enableAutoProbe()`）。
   *
   * 它会**主动切角色、主动播动作**（有副作用），所以默认不开。
   * 存在的理由：无头/受限桌面会话里点不到右键菜单（截不到屏、也点不到），
   * 菜单项"点了有没有反应"只能靠自动巡检验证。
   *
   * 开启途径：窗口层收到后端 HELLO（`capabilities.features.diag === true`）时调用。
   * 前端读不到自己的进程环境变量，走后端 HELLO 是最稳的通道。
   */
  let diagAutoProbe = false;
  let diagTimer: any = null;
  /** 巡检结论：每条 = { 步骤, 动作, 结果, 说明 }。 */
  const probeLog: Array<{ step: number; label: string; ok: boolean; detail: string }> = [];

  /**
   * 一次性的 Head 轴向标定（诊断用）。
   *
   * 为什么要标：做"头部跟随光标"（调研项 1）必须先知道混元骨架里
   * **哪个轴才是水平转头（yaw）**、哪个是抬头低头（pitch）。
   * 骨轴朝向不一定与世界轴对齐（手臂那次就踩过：凭直觉写 Z 轴，手被甩到耳侧）。
   *
   * ⚠️ 只能量**头骨自己的世界坐标变化**，不能靠"转了 Head 就该怎样"来推断。
   */
  let headAxisProbe: Record<string, { dx: number; dy: number; dz: number; verdict: string }> | null = null;

  function probeHeadAxes(): void {
    if (headAxisProbe) return;
    const a = resident;
    // ⚠️ 必须测 **Head_end**（颅顶末端），不能测 `Head` 自己。
    // `Head` 是旋转的原点——绕它转，它的**位置永远不变**，
    // 第一次量出来全是 Δ=0 就是这个原因（我踩了一次）。
    // `Head_end` 是 Head 的子节点，会跟着转，才量得出"头往哪边偏"。
    //
    // 顺带把躯干也量了：头转幅度不够的话，**歪腰**（Spine 的 Z 轴）能做出
    // "看向一边"的观感，幅度也大得多。
    const probeOf = (bone: string, axis: 'x' | 'y' | 'z', radians: number) =>
      (player as any).probeBone3D?.(a, bone, axis, radians) ?? null;
    const base = probeOf('Head', 'x', 0)?.Head_end ?? null;
    const baseSpine = probeOf('Spine1', 'x', 0)?.Head_end ?? null;
    if (!base) return;
    const out: Record<string, { dx: number; dy: number; dz: number; verdict: string }> = {};
    for (const axis of ['x', 'y', 'z'] as const) {
      for (const sign of [1, -1]) {
        const head = probeOf('Head', axis, 1.2 * sign)?.Head_end ?? null;
        if (!head) continue;
        const dx = head[0] - base[0];
        const dy = head[1] - base[1];
        const dz = head[2] - base[2];
        const mag = { x: Math.abs(dx), y: Math.abs(dy), z: Math.abs(dz) };
        const axisOf = mag.x >= mag.y && mag.x >= mag.z ? 'x' : mag.y >= mag.z ? 'y' : 'z';
        const verdict =
          axisOf === 'x' ? '水平移动为主'
          : axisOf === 'y' ? '垂直移动为主'
          : '前后移动为主';
        out[`Head${sign > 0 ? '+' : '-'}${axis}`] = {
          dx: Number(dx.toFixed(4)),
          dy: Number(dy.toFixed(4)),
          dz: Number(dz.toFixed(4)),
          verdict,
        };
      }
    }
    // 躯干：转 Spine1 各轴，看头顶（Head_end）跟着走多远 = 整个上半身的位移。
    if (baseSpine) {
      for (const axis of ['x', 'y', 'z'] as const) {
        for (const sign of [1, -1]) {
          const head = probeOf('Spine1', axis, 0.5 * sign)?.Head_end ?? null;
          if (!head) continue;
          const dx = head[0] - baseSpine[0];
          const dy = head[1] - baseSpine[1];
          const dz = head[2] - baseSpine[2];
          const mag = { x: Math.abs(dx), y: Math.abs(dy), z: Math.abs(dz) };
          const axisOf = mag.x >= mag.y && mag.x >= mag.z ? 'x' : mag.y >= mag.z ? 'y' : 'z';
          const verdict =
            axisOf === 'x' ? '←→ 水平移动（转身体）'
            : axisOf === 'y' ? '↑↓ 垂直移动（弯腰/挺身）'
            : '前后移动（前后倾）';
          out[`Spine1${sign > 0 ? '+' : '-'}${axis}`] = {
            dx: Number(dx.toFixed(4)),
            dy: Number(dy.toFixed(4)),
            dz: Number(dz.toFixed(4)),
            verdict,
          };
        }
      }
    }
    if (Object.keys(out).length > 0) headAxisProbe = out;
  }

  function diagSnapshot(): Record<string, unknown> {
    const g = stage3d?.debugGroups?.() ?? [];
    // ⚠️ 名字别和模块级的 `bubbles` map 撞（同名的会被遮蔽，还会触发 TDZ 报错）。
    const bubbleRows = Array.from(bubbles.entries()).map(([actor, b]) => {
      const el = b?.el as any;
      let rect = null;
      try {
        const r = el?.getBoundingClientRect?.();
        if (r) rect = { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      } catch {
        rect = null;
      }
      const left = Number.parseFloat(String(el?.style?.left ?? '0'));
      return {
        actor,
        left: Number.isFinite(left) ? Math.round(left) : null,
        // ⚠️ 读**实际渲染宽度**（rect.width），不是 style.width。
        // 2026-12-13 起我们不再写死 width（只写 max-width，让 CSS 自然撑开），
        // 所以 style.width 是空字符串——读它会得到空值，看不出气泡到底多宽。
        width: rect ? rect.w : null,
        styleWidth: el?.style?.width || '(未写死)',
        visible: el?.dataset?.show === 'true',
        // 台词正文：验证"LLM 出的台词到底像不像话"只能看它本身。
        text: (el?.textContent ?? '').slice(0, 120),
        rect,
      };
    });
    const doc = getDoc();
    const domActors = Array.from(doc?.querySelectorAll?.('.dsh-actor') ?? []).map((el: any) => {
      const r = el.getBoundingClientRect();
      const imgs = Array.from(el.querySelectorAll('img')) as any[];
      const win = getWin() as any;
      const computed = win?.getComputedStyle;
      const hidden = (im: any) => {
        try {
          return computed ? computed.call(win, im).visibility === 'hidden' : true;
        } catch {
          return true;
        }
      };
      return {
        actor: el.dataset?.actor ?? '?',
        left: Math.round(r.left),
        top: Math.round(r.top),
        w: Math.round(r.width),
        visible: el.dataset?.visible,
        imgHidden: imgs.every(hidden),
      };
    });
    return {
      t: Date.now(),
      resident,
      stage3d: Boolean(stage3d),
      actors: g,
      bubbles: bubbleRows,
      domActors,
      relayout: relayoutLog.slice(-3),
      sync: syncLog.slice(-5),
      scriptId: currentScriptId,
      activeCast: currentActors,
      /** 自动巡检的结论（每条菜单动作实际跑没跑出效果）。 */
      probe: probeLog.slice(-30),
      /** Head 轴向标定结果（做视线跟随的依据）。 */
      headAxes: headAxisProbe,
      /** 头发淡出状态（分件资产才有；验证"手进头发 ⇒ 头发淡出"）。 */
      hair: stage3d?.debugHair?.() ?? {},
      /**
       * 各角色的头骨四元数（验证"头真的在动"的直接证据）。
       *
       * 只取 Head/Spine1 两根够用的：头歪多少、腰跟多少。
       */
      bones: (() => {
        const out: Record<string, Record<string, number>> = {};
        for (const a of currentActors) {
          const m = stage3d?.metrics?.(a);
          if (!m?.bones) continue;
          const row: Record<string, number> = {};
          for (const name of ['Head', 'Spine1']) {
            const q = m.bones[name];
            if (q) row[name] = Number((q[2] * 180) / Math.PI); // z 分量 → 度
          }
          if (Object.keys(row).length > 0) out[a] = row;
        }
        return out;
      })(),
    };
  }

  function sendDiag(): void {
    if (!hostRef || !diagEnabled) return;
    try {
      // 标定只在模型加载好之后做（没加载时 probeBone 返回 null，量不出东西）。
      try {
        probeHeadAxes();
      } catch {
        /* ignore */
      }
      const event: StageEventMessage = {
        type: 'STAGE_EVENT',
        event: 'STAGE_DIAG',
        payload: { diag: diagSnapshot() },
      };
      hostRef.send(event);
    } catch {
      /* 诊断上报失败不许影响演出 */
    }
  }

  function startDiag(): void {
    if (!diagEnabled || diagTimer) return;
    diagTimer = globalThis.setInterval(() => sendDiag(), 1500);
    // 立刻报一次，别等第一个周期
    later(() => sendDiag(), 300);
  }

  function stopDiag(): void {
    if (diagTimer) {
      globalThis.clearInterval(diagTimer);
      diagTimer = null;
    }
    if (probeTimer) {
      globalThis.clearInterval(probeTimer);
      probeTimer = null;
    }
  }

  /* ───────────────────────── 自动巡检 ─────────────────────────
   *
   * 逐项执行"右键菜单里会做的事"，每步记录**执行前后的状态差**。
   *
   * 为什么需要它：受限桌面会话里截不到屏、也点不到窗口里的右键菜单，
   * "菜单项点了有没有反应"没法靠人工点击验证。
   * 巡检把每个菜单动作真的跑一遍，并把结果报回后端日志。
   *
   * ⚠️ 只在 URL 带 `?diag=1` 时开（会主动切人、主动播动作）。
   */
  let probeTimer: any = null;
  let probeStep = 0;

  function probeSnapshotSignature(): string {
    const g = stage3d?.debugGroups?.() ?? [];
    return g
      .map((x) => `${x.name}@${Math.round(x.x)},${Math.round(x.y)}:${x.visible ? 1 : 0}`)
      .join('|');
  }

  function probeRecord(label: string, ok: boolean, detail: string): void {
    probeLog.push({ step: probeStep, label, ok, detail });
    if (probeLog.length > 40) probeLog.shift();
  }

  /** 跑一步巡检。返回 true 表示还要继续。 */
  function runProbeStep(): void {
    const switchable = switchableActors();
    const target = switchable[0] ?? resident;
    const actions = (assetOf(target)?.actions ?? []).filter((id) => !id.startsWith('idle_'));
    const steps: Array<{ label: string; run: () => void }> = [];

    // 1) 切角色：每个可切角色都试一次
    for (const a of switchable) {
      steps.push({
        label: `切换角色→${a}`,
        run: () => {
          const before = resident;
          switchResident(a);
          probeRecord(`切换角色→${a}`, resident === a, `before=${before} after=${resident}`);
        },
      });
    }
    // 2) 每个 3D 动作都播一次
    for (const id of actions) {
      steps.push({
        label: `动作→${id}`,
        run: () => {
          const before = stage3d?.currentAction(target) ?? '';
          pickMenuAction(target, id);
          const after = stage3d?.currentAction(target) ?? '';
          probeRecord(
            `动作→${id}`,
            after === id,
            `3D认为在播: ${before} → ${after}${after === id ? '' : '（没换）'}`,
          );
        },
      });
    }
    // 3) 投喂三种
    for (const food of ['tea', 'rice', 'snack'] as const) {
      steps.push({
        label: `投喂→${food}`,
        run: () => {
          const before = stage3d?.currentAction(target) ?? '';
          feedActor(target, food);
          const after = stage3d?.currentAction(target) ?? '';
          probeRecord(`投喂→${food}`, after !== before, `动作: ${before} → ${after}`);
        },
      });
    }
    // 4) 说句话：气泡该出现
    steps.push({
      label: '说句话',
      run: () => {
        sayLine(target);
        const b = bubbles.get(target);
        const visible = b?.el?.dataset?.show === 'true';
        probeRecord('说句话', visible === true, `气泡 data-show=${b?.el?.dataset?.show}`);
      },
    });
    // 5) 演一小段
    steps.push({
      label: '演一小段',
      run: () => {
        playLocalScene();
        probeRecord('演一小段', true, `activeCast=${JSON.stringify(currentActors)}`);
      },
    });

    if (probeStep >= steps.length) {
      probeStep = 0;
      return;
    }
    const step = steps[probeStep];
    probeStep += 1;
    try {
      step.run();
    } catch (err) {
      probeRecord(step.label, false, `抛错: ${String(err)}`);
    }
    // 巡检过程中不要被剧本抢走画面
    later(() => sendDiag(), 300);
  }

  function startAutoProbe(): void {
    if (!diagAutoProbe || probeTimer) return;
    probeTimer = globalThis.setInterval(() => runProbeStep(), 2600);
    later(() => runProbeStep(), 900);
  }
  function applyBeat(state: ActiveScript, beatIndex: number): void {
    if (active !== state) return;
    const beat = state.script.timeline?.[beatIndex];
    if (!beat) return;
    const view = views.get(beat.actor);
    if (!view) {
      /**
       * 这一拍的角色不在台上 ⇒ **台词不能静默丢掉**。
       *
       * ⚠️ 改写逻辑（`rewriteScriptForAssets`）保证 beat.actor 都是可用角色，
       * 所以正常路径不该走到这里。但一旦改写有洞，就会退回到
       * "applyBeat 找不到 view 就 return" ⇒ **台词整句消失**——
       * 这正是最初"未交付角色台词丢失"那个 bug 的症状。
       *
       * 兜底：把这一拍转交给**在场的第一个角色**，台词原样保留。
       */
      const fallback = state.actors.find((a) => views.get(a));
      if (!fallback) return;
      const fbView = views.get(fallback) as ActorView;
      /**
       * ⚠️ 动作必须换成**承接角色能演的动作**（复验指出，2026-12-13）。
       *
       * 直接沿用 `beat.action`（原角色的动作 id）会有两个问题：
       *   1. 3D 层按 id 过滤，承接角色没登记这个动作 ⇒ 回落待机 ⇒ **动作没播出来**；
       *   2. 2D 帧图同理，回落到待机帧。
       *
       * ⇒ 与 `rewriteScriptForAssets` 用**同一套口径**（`handoffActionFor`）：
       * 优先挑同语义族的动作，挑不到用承接者的招牌动作。
       */
      const fbAction = handoffActionFor(fallback, beat.action ?? '', actionListOf(fallback));
      const fbFrame = lookupFrame(fallback, fbAction);
      setFrame(fbView, fbFrame.url, false, fbAction);
      fbView.el.dataset.speaking = 'true';
      /**
       * ⚠️ 用 `schedule` 而不是裸 setTimeout：它会登记进 `state.timers`，
       * `stopActive()`（destroy 会调）能把它清掉。
       * 裸 setTimeout ⇒ destroy 之后还会跑（第三轮验收实测抓到残留 450ms 定时器）。
       */
      schedule(state, 0, () => {
        if (fbView.el?.dataset) fbView.el.dataset.speaking = 'false';
      });
      showBubble(fallback, beat.bubble ?? '', beat.isBluff === true, fbFrame.url ?? undefined);
      const fbDur = Number(beat.durationMs);
      if (Number.isFinite(fbDur) && fbDur > 0) {
        schedule(state, fbDur, () => {
          if (active === state) hideBubble(fallback);
        });
      }
      state.lockedUntil = beatLockUntil(beat, state.startedAt);
      if (state.lockedUntil > 0) flushPendingWhenFree();
      return;
    }

    const frame = lookupFrame(beat.actor, beat.action);
    setFrame(view, frame.url, false, beat.action);
    view.el.dataset.speaking = 'true';
    /**
     * ⚠️ 用 `schedule` 而不是裸 setTimeout：登记进 `state.timers`，
     * `stopActive()`（destroy 会调）能清掉它。
     * 裸 setTimeout ⇒ destroy 之后还会跑（第三轮验收实测抓到残留 450ms 定时器）。
     */
    schedule(state, 450, () => {
      if (view.el?.dataset) view.el.dataset.speaking = 'false';
    });

    // ⚠️ 第 4 参 `baseUrl` 必须传，否则 2D 降级路径下**这一拍的动作帧只显示 120ms**。
    // 审查发现（2026-12-13）：`startTalk` 的口型循环每 120ms 就在 talk 帧与"底帧"之间切，
    // 而底帧 = `baseUrl ?? 待机帧`（见 startTalk 里的 talkBaseUrl 逻辑）。
    // 不传 baseUrl ⇒ 闭嘴那一帧回落到**待机图**，于是剧本动作被顶掉，
    // 看起来就是"动作一闪就没了"。`playIdleMicroMotion` 传了 `pick.url`，
    // 说明这里是漏传、不是设计如此。
    // （3D 路径不走口型循环，它用点头表达说话，所以这个 bug 只在 WebGL 不可见时出现。）
    showBubble(beat.actor, beat.bubble ?? '', beat.isBluff === true, frame.url ?? undefined);

    const dur = Number(beat.durationMs);
    if (Number.isFinite(dur) && dur > 0) {
      schedule(state, dur, () => {
        if (active === state) hideBubble(beat.actor);
      });
    }

    state.lockedUntil = beatLockUntil(beat, state.startedAt);
    if (state.lockedUntil > 0) flushPendingWhenFree();
  }

  function flushPendingWhenFree(): void {
    if (!pendingReplace) return;
    if (pendingTimer) {
      globalThis.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    const waitUntil = active?.lockedUntil ?? 0;
    const delay = Math.max(0, waitUntil - Date.now()) + 16;
    pendingTimer = globalThis.setTimeout(() => {
      pendingTimer = null;
      if (!pendingReplace) return;
      if (active && active.lockedUntil > Date.now()) {
        flushPendingWhenFree();
        return;
      }
      const next = pendingReplace;
      pendingReplace = null;
      startScript(next);
    }, delay);
  }

  function startScript(script: PlayScriptMessage): void {
    stopActive();
    clearIdle();

    // 窗口自动换班剧本会显式携带 nextResident。普通剧本没有这个字段，
    // 因而不会再让某个 solo 演员在结束后顶替用户选择的常驻角色。
    if (script.nextResident) applyRemoteResident(script.nextResident);

    /**
     * 上台名单：**按资产交付状态过滤**。
     *
     * ⚠️ 这一步不能省：未交付的角色上了台会被 `relayout` 过滤掉（不显示），
     * 但 `actors.length` 仍算着他们 ⇒ `requestLayout(actors.length)` 用错人数
     * 去算窗口宽度 ⇒ 窗口比需要的宽（或者反过来挤在一起）。
     *
     * 正常情况下 `playScript` 已经改写过一遍（未交付的台词转交给在场角色），
     * 这里是**第二道防线**：防止别的调用方绕过改写。
     */
    const rawCast = (Array.isArray(script.cast) ? script.cast : []).filter(Boolean) as ActorId[];
    const availableCast = use3D() ? rawCast.filter((a) => actorAvailable(a)) : rawCast;
    // 全都不可用 ⇒ 这个剧本没法演（`rewriteScriptForAssets` 已把时间轴清空）。
    // 保留 rawCast 会让未交付的角色照样上台 ⇒ 又变成灰胶囊。
    const cast = availableCast;
    const solo = cast.length <= 1;
    // 注意：剧本里的 solo 角色只是本场演员，不能静默改写用户锁定的 resident。
    // 剧本结束后 enterIdle() 仍回到 resident；要换人只能由菜单显式切换。
    /**
     * 上台名单为空时回落到**当前常驻角色**；但常驻角色自己也可能不可用
     * （3D 下未交付）⇒ 那就找一个可用的顶上，找不到就一个都不上。
     */
    let actors: ActorId[];
    if (cast.length === 0) {
      const fallback = actorAvailable(resident) ? resident : (availableCast[0] ?? null);
      actors = fallback ? [fallback] : [];
    } else {
      actors = solo ? [cast[0]] : orderActors(cast);
    }
    /**
     * 多人同台时把**常驻角色钉在它原来那一侧**。
     *
     * 为什么：窗口变宽是"向右锚定"的（右边缘不动），如果常驻角色按固定 slot 排到中间，
     * 它就会随着人数增加横向漂走几百像素——用户看到的是"我的人突然跑到左边去了"。
     * 把常驻角色放到贴边那一头（贴右屏边放最右、贴左屏边放最左），
     * 它的左坐标在 1 人和 N 人时都是 `w - size - margin`（或 `margin`），
     * 人数怎么变它都待在原地，凑过来的是别人。
     */
    if (!solo && actors.length > 1) {
      const ri = actors.indexOf(resident);
      if (ri >= 0) {
        actors.splice(ri, 1);
        if (soloSide() === 'left') actors.unshift(resident);
        else actors.push(resident);
      }
    }
    // 一个可用的人都没有 ⇒ 剧本没法演，直接不演（别把灰胶囊摆上台）。
    if (actors.length === 0) {
      if (verbose) warn('script skipped: no deliverable actor', script.scriptId);
      return;
    }

    const state: ActiveScript = {
      script,
      startedAt: Date.now(),
      lockedUntil: 0,
      timers: [],
      actors,
    };
    active = state;
    currentScriptId = script.scriptId;
    // 是否是"无声 peek"剧本（后端 probe 类事实先探头、等点击展开）。
    // 判定口径与后端一致：只有一拍、动作是 peek、且没有台词。
    const first = script.timeline?.[0] as any;
    currentScriptIsPeek =
      script.timeline?.length === 1 && first?.action === 'peek' && !first?.bubble;

    // 1) 先全员待机帧摆上台
    for (const actor of actors) {
      setFrame(ensureActor(actor), idleFrameUrl(actor), false, idleActionIdOf(actor) ?? undefined);
    }
    relayout(actors);
    requestLayout(actors.length);

    // 2) 排程
    const order = sortTimelineIndices(script.timeline);
    for (const idx of order) {
      const at = Math.max(0, Number(script.timeline[idx]?.atMs) || 0);
      schedule(state, at, () => applyBeat(state, idx));
    }

    // 3) 自动退场
    const dismissDelay = autoDismissDelayMs(script, DEFAULT_AUTO_DISMISS_MS);
    schedule(state, dismissDelay, () => dismiss(state, 'timeout'));

    renderQuickActions(script.quickActions);

    if (verbose) {
      // eslint-disable-next-line no-console
      console.info('[stage-player] script', script.scriptId, 'actors=', actors.length, 'beats=', order.length);
    }
  }

  function sendDismissed(scriptId: string | null, reason: DismissReason): void {
    if (!hostRef) return;
    const event: StageEventMessage = {
      type: 'STAGE_EVENT',
      event: 'SCRIPT_DISMISSED',
      ...(scriptId ? { scriptId } : {}),
      payload: { reason },
    };
    try {
      hostRef.send(event);
    } catch (err) {
      warn('send SCRIPT_DISMISSED failed:', err);
    }
  }

  function dismiss(state: ActiveScript, reason: DismissReason): void {
    if (active !== state) return;
    const scriptId = state.script.scriptId;
    stopActive();
    sendDismissed(scriptId, reason);
    enterIdle();
    drainQueue();
  }

  /** 用户主动关（点气泡）。 */
  function dismissActive(reason: DismissReason): void {
    if (!active) return;
    const state = active;
    const scriptId = state.script.scriptId;
    stopActive();
    sendDismissed(scriptId, reason);
    enterIdle();
    drainQueue();
  }

  function drainQueue(): void {
    if (pendingReplace) {
      const next = pendingReplace;
      pendingReplace = null;
      startScript(next);
      return;
    }
    if (queue.length > 0) {
      const next = queue.shift() as PlayScriptMessage;
      startScript(next);
    }
  }

  /* ───────────────────────── 公开方法 ───────────────────────── */

  const player: StagePlayer &
    StagePlayerDiagnostics & {
      isOpaqueAt: (x: number, y: number) => boolean;
      getResident: () => ActorId;
      setResident: (actor: ActorId) => void;
      /** 自检用：3D 层每个角色真实的加载状态（没建层时返回空数组）。 */
      get3DStatus: () => Array<{ actor: ActorId; loaded: boolean; ready: boolean; error: string | null }>;
      /** 自检用：某个角色的摆位度量。 */
      get3DMetrics: (actor: ActorId) => import('../stage3d/actor').ActorMetrics | null;
      /** 自检用：3D 层当前认为该角色在播的动作 id。 */
      get3DAction: (actor: ActorId) => string | null;
      /** 自检用：场景里的实体数量（查"同一角色被画两遍"）。 */
      get3DSceneCounts: () => { actors: number; groups: number; meshes: number } | null;
      /** 自检用：场景里所有 group 的名字与坐标（定位"多出来的那一套"）。 */
      get3DAllGroups: () => Array<{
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
      /** 自检用：每个角色的头发淡出状态（分件资产才有）。 */
      get3DHair: () => Record<string, unknown>;
      /** 自检用：每个角色的世界坐标、可见性与角色框位置（定位"画了两遍"）。 */
      get3DGroups: () => Array<{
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
      /** 自检用：2D→3D 动作同步的最近若干条轨迹。 */
      getSyncLog: () => Array<{ at: number; actor: string; action: string; stage3d: boolean; note: string }>;
      /** 自检用：最近若干次 relayout 的入参（查"角色左右闪"）。 */
      getRelayoutLog: () => Array<{ at: number; n: number; vw: number; side: string; lefts: number[]; renderSize: number }>;
      /** 自检用：把 3D 骨架钉在资产原始静置姿态（对照实验）。 */
      freezeRest3D: (on: boolean) => void;
      /** 自检用：标定某根骨绕某轴转动的实际效果（读回关键骨世界坐标）。 */
      probeBone3D: (
        actor: ActorId,
        boneName: string,
        axis: 'x' | 'y' | 'z',
        radians: number,
      ) => Record<string, [number, number, number]> | null;
      /** 开启诊断上报（把运行时状态报回后端）。 */
      enableDiag: () => void;
    } = {
    mount(container: StageContainerLike, host: StagePlayerHost): void {
      try {
        const d = getDoc();
        if (!d || !container) {
          mounted = false;
          return;
        }
        ensureStyle();
        containerEl = container as AnyEl;
        hostRef = host ?? null;
        buildDom();
        mounted = true;
        destroyed = false;

        // 预热：先把全部 PNG 和它们的 alpha 掩码准备好，避免首次切帧闪白 / 首次悬停才解码。
        try {
          const urls = allFrameUrls();
          for (const url of urls) {
            const probe = new (globalThis as any).Image();
            if (probe) probe.src = url;
          }
          warmAlpha(urls);
        } catch {
          /* 预热失败不影响演出 */
        }

        const w = getWin();
        if (w && typeof w.addEventListener === 'function') {
          // 吸附侧变了（窗口贴到左边/右边）→ 角色该换边站，气泡才有地方展开。
          // 这是**专用事件**，与 resize 分开：早期窗口层用 resize 通知这件事，
          // 结果贴边对齐/滑出/弹回都被当成"窗口尺寸变了"，反复 relayout，
          // 角色在左/右之间大幅闪，气泡也跟着时好时坏。
          w.addEventListener('dsh-stage:side', () => {
            if (destroyed) return;
            relayout(currentActors.length ? currentActors : [resident]);
            for (const [actorId, b] of bubbles) {
              if (b.el?.dataset?.show === 'true') positionBubble(actorId as ActorId);
            }
          });
          w.addEventListener('resize', () => {
            // ⚠️ 原写法 `if (destroyed || mounted)` 把条件写反了：
            // 这个回调本该只在"**没销毁且已挂载**"时才干活，写成 `||` 等于
            // 销毁之后照样重排（在已移除的 DOM 上摆位），而在挂载之前不干活。
            // 虽然多数情况下靠 `destroyed` 兜住，但这属于逻辑写错，一并纠正。
            if (destroyed || !mounted) return;
            relayout(currentActors.length ? currentActors : [resident]);
            // 窗口会随人数变宽变窄；变窄以后旧气泡可能就溢出窗口了，
            // 所以把所有正在显示的气泡按新宽度重新夹一遍，而不只是当前这几位。
            for (const [actor, b] of bubbles) {
              if (b.el?.dataset?.show === 'true') positionBubble(actor as ActorId);
            }
          });
          /**
           * 兜底：**盯容器自己的尺寸**（2026-12-13 夜，用户实测反馈触发）。
           *
           * 症状：重启后角色"非常非常虚、像没加载出来"，得手动改一下尺寸才恢复。
           * 机理：3D 画布的内部分辨率只由 `setSlots(stageWidth, stageHeight)` 里的
           * `resize()` 决定；如果窗口在"页面已挂载"之后又变大，而 **DOM 的 resize
           * 事件没有派发**（Tauri 无边框透明窗口实测会出现），画布就还停在启动时的
           * 小尺寸，CSS 把它拉满窗口 ⇒ 整只角色被插值放大，看着又糊又虚。
           * 动一下尺寸/拖一下窗口之所以能恢复，正是因为它间接触发了一次 relayout。
           *
           * 用 ResizeObserver 盯容器，比 window.resize 可靠（Tauri 不保证派发后者）。
           */
          const RO = (globalThis as any).ResizeObserver;
          if (typeof RO === 'function' && layerEl) {
            let lastW = viewportWidth();
            let lastH = viewportHeight();
            const sizeObserver = new RO(() => {
              if (destroyed || !mounted) return;
              const nw = viewportWidth();
              const nh = viewportHeight();
              // 尺寸没变就不动（写 style 会再触发 observer，必须幂等）。
              if (nw === lastW && nh === lastH) return;
              lastW = nw;
              lastH = nh;
              relayout(currentActors.length ? currentActors : [resident]);
              for (const [actor, b] of bubbles) {
                if (b.el?.dataset?.show === 'true') positionBubble(actor as ActorId);
              }
            });
            sizeObserver.observe(layerEl as any);
            // 不单独存卸载函数：回调里已经用 `destroyed` 兜住，
            // 观察对象随 layer 元素一起被移除，不会留着跑。
          }
          // 光标位置（调研项 1 · 头部跟随光标）。
          //
          // ⚠️ 窗口层报的是**光标在窗口内的 CSS 坐标**，方向由这里换算：
          // 每个角色要知道"光标相对**自己**在哪边"，而不是相对窗口中心。
          // （第一版让窗口层按窗口中心归一化，结果"光标正好落在角色身上"
          //   也会算出偏离 ⇒ 角色反而歪头看自己。验收也指出了这一点。）
          w.addEventListener('dsh-stage:cursor', (ev: Event) => {
            if (destroyed) return;
            const detail = (ev as any)?.detail;
            const x = Number(detail?.x);
            const y = Number(detail?.y);
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            cursorInStage = { x, y };
            sync3DCursor();
          });
          // 窗口贴边藏起来后，窗口层会偶尔把舞台拉出来一点并喊一声（探头说话）。
          w.addEventListener('dsh-stage:peek-speak', () => {
            if (destroyed || active) return;
            const line = PEEK_LINES[Math.floor(Math.random() * PEEK_LINES.length)];
            showBubble(resident, line, false);
            later(() => {

              if (!active) hideBubble(resident);
            }, 4200);
          });
          // 自主走动时切换"走路 bob"，暂时没有 walk 帧，用合成上下颠代替。
          w.addEventListener('dsh-stage:walk', (ev: Event) => {
            const on = Boolean((ev as CustomEvent<{ walking?: boolean }>).detail?.walking);
            for (const view of views.values()) view.el.dataset.walking = on ? 'true' : 'false';
          });
          // 一个人待久了自言自语。
          w.addEventListener('dsh-stage:idle-speak', () => {
            if (destroyed || active) return;
            const line = IDLE_LINES[Math.floor(Math.random() * IDLE_LINES.length)];
            showBubble(resident, line, false);
            later(() => {

              if (!active) hideBubble(resident);
            }, 3800);
          });
          // 被鼠标拎起来 / 放下：3D 层做悬空蹬腿 + 惯性，2D 层切被拎帧；两边都要喊一句。
          w.addEventListener('dsh-stage:drag', (ev: Event) => {
            if (destroyed) return;
            const detail = (ev as CustomEvent<{ dragging?: boolean; vx?: number; vy?: number; landed?: boolean }>)
              .detail;
            const on = Boolean(detail?.dragging);
            if (on) {
              try {
                stage3d?.setDragged(true);
                stage3d?.feedDragVelocity(Number(detail?.vx) || 0, Number(detail?.vy) || 0);
              } catch {
                /* ignore */
              }
              for (const view of views.values()) view.el.dataset.dragging = 'true';
              // 刚抓起来时喊一句，之后不再刷屏（拖动中每次移动都会派事件）。
              if (!draggingNow) {
                draggingNow = true;
                showBubble(resident, pickLine(DRAG_LINES, '喂——'), false);
              }
              return;
            }
            try {
              stage3d?.setDragged(false);
              if (detail?.landed) stage3d?.land();
            } catch {
              /* ignore */
            }
            for (const view of views.values()) view.el.dataset.dragging = 'false';
            draggingNow = false;
            if (detail?.landed) {
              showBubble(resident, pickLine(DROP_LINES, '落地。'), false);
              later(() => {

                if (!active) hideBubble(resident);
              }, 1800);
            }
          });
        }

        // 启动即常驻
        enterIdle();

        // 3D 起步：异步加载 glb，建好之前先用 2D 帧图顶着（不白屏、不空场）。
        void boot3D().then(() => {
          // 模型上台后先记一次画布尺寸，再"抖一下窗口"（= 手动改尺寸等价动作），
          // 抖完再记一次，前后对比就能定性"到底是不是画布被拉伸"。
          reportCanvasDiag('boot');
          later(() => {
            void nudgeWindowAtBoot('boot');
            later(() => reportCanvasDiag('after-nudge'), 900);
          }, 700);
          // 窗口在启动后还会被窗口层放大（460×400 → 最终尺寸）；再记两次，
          // 确认"窗变大之后画布有没有跟着变"——这是这类"虚"问题最容易漏的一环。
          later(() => reportCanvasDiag('t10'), 10000);
          later(() => reportCanvasDiag('t25'), 25000);
        });
      } catch (err) {
        warn('mount failed:', err);
        mounted = false;
      }
    },

    playScript(script: PlayScriptMessage): void {
      if (!mounted || destroyed) return;
      if (!script || typeof script !== 'object' || !Array.isArray(script.timeline)) {
        warn('ignore malformed script');
        return;
      }
      const decision = decidePreempt({
        hasActive: active !== null,
        lockedUntil: active?.lockedUntil ?? 0,
        now: Date.now(),
        incomingPreempt: normalizePreempt(script.preempt),
        // 优先级仲裁（调研项 5）：新剧本比正在演的低 ⇒ 丢弃，不打断。
        currentPriority: active?.script.priority,
        incomingPriority: script.priority,
      });
      if (decision === 'drop') {
        // 丢弃前告诉后端：不然后端以为剧本被采纳了（会记进冷却统计）。
        if (verbose) {
          warn('script dropped by priority', script.scriptId, script.priority);
        }
        // reason 用 'replaced'：协议里没有"被丢弃"这一档，
        // 而 'replaced' 在后端的语义是"这条没演成"，最接近。
        sendDismissed(script.scriptId, 'replaced');
        return;
      }

      // 3D 模式下先改写剧本：未交付资产的角色**不能上台**。
      //
      // 实测症状（2026-12-13）：真机六人同台，claude/deepseek 是真模型，
      // 另外四个是"灰胶囊"占位（glb 没交付）。用户看到的"只看到一个"就是这个。
      // 更麻烦的是这些角色的**台词会整个消失**（applyBeat 找不到 view 就返回）。
      //
      // 改写口径：把未交付角色的每一拍**转交给在场角色**（按顺序轮流），
      // 台词原样保留 —— 信息不丢，只是换个人说。
      const effective = rewriteScriptForAssets(script, actorAvailable, actionListOf);
      if (effective !== script) {
        if (verbose) warn('script rewritten for delivered assets', effective.cast);
      }

      if (decision === 'start-now') {
        if (active) sendDismissed(active.script.scriptId, 'replaced');
        startScript(effective);
        return;
      }
      if (decision === 'queue') {
        queue = enqueueCapped(queue, effective);
        if (verbose) warn('script queued', effective.scriptId, 'queue=', queue.length);
        return;
      }
      pendingReplace = effective;
      flushPendingWhenFree();
    },

    clear(): void {
      queue = [];
      pendingReplace = null;
      clearIdle();
      stopActive();
      currentScriptId = null;
      currentScriptIsPeek = false;
      currentActors = [];
      if (!mounted) return;
      for (const actor of Array.from(views.keys())) hideActor(actor as ActorId);
      hideAllBubbles();
      // 清场时 3D 角色也要下台，否则 2D 层清了、3D 层人还站着。
      if (stage3d) {
        try {
          for (const actor of stage3d.actors()) stage3d.setVisible(actor, false);
        } catch {
          /* ignore */
        }
      }
      if (quickbarEl) {
        quickbarEl.dataset.show = 'false';
        quickbarEl.innerHTML = '';
      }
    },

    /**
     * 召回：清场之后把常驻角色请回来（2026-12-14 用户要求"按两次 = 收起/召回"）。
     *
     * 走 `enterIdle()` 而不是自己拼：清场把 3D 角色 `setVisible(false)` 了，
     * 而 `enterIdle → relayout → sync3DLayout → setSlots` 的链路里
     * 每个 slot 都会 `existing.setVisible(true)`，这里复用才不会出现
     * "窗口回来了、2D 层亮了、3D 层台上没人"的半恢复。
     */
    resume(): void {
      if (!mounted || destroyed) return;
      queue = [];
      pendingReplace = null;
      currentScriptId = null;
      currentScriptIsPeek = false;
      enterIdle();
    },

    setSettings(next: StageSettings): void {
      const prev = settings;
      settings = { ...DEFAULT_STAGE_SETTINGS, ...(next ?? {}) };
      if (settings.silentMotionOnly && !prev.silentMotionOnly) hideAllBubbles();
    },

    destroy(): void {
      destroyed = true;
      queue = [];
      pendingReplace = null;
      clearIdle();
      clearSigh();
      stopDiag();
      /**
       * ⚠️ 必须停掉说话（第三轮验收发现，2026-12-13）。
       *
       * 口型循环 `talkTimer` 每 120~140ms 跳一次、每跳都会 `setFrame`；
       * destroy 之后它若继续跑 ⇒ **仍在改 DOM、仍在驱动 3D**。
       * `stopTalk()` 连带清 `talkTimer` 与 `talkEndTimer`。
       *
       * 放在 `stage3d.dispose()` **之前**：否则 `stopTalk` 里的
       * `stage3d?.setTalking(null)` 会打到一个已释放的 3D 层。
       */
      stopTalk();
      // 3D 层的释放必须在这里做：WebGL 上下文不释放会累积，
      // 反复热重载后 WebView2 会静默把新画布画成黑屏。
      if (stage3d) {
        try {
          stage3d.dispose();
        } catch {
          /* ignore */
        }
        stage3d = null;
        stage3dReady = false;
      }
      urlActionCache.clear();
      // ⚠️ 气泡的 ResizeObserver 与延迟重算定时器也要清（验收发现，2026-12-13）。
      // 它们持有对**已移除节点**的引用 ⇒ 内存占用；且 160ms 内还会再调一次
      // positionBubble（此时 bubbles 已 clear ⇒ 第一行就 return，实际无害，
      // 但属于"destroy 之后还有代码在跑"）。
      for (const [key, ids] of bubbleTimers) {
        for (const t of ids) {
          try {
            globalThis.clearTimeout(t);
          } catch {
            /* ignore */
          }
        }
        bubbleTimers.delete(key);
      }
      for (const [key, obs] of bubbleObservers) {
        try {
          obs?.disconnect?.();
        } catch {
          /* ignore */
        }
        bubbleObservers.delete(key);
      }
      if (chatTimer) {
        globalThis.clearTimeout(chatTimer);
        chatTimer = null;
      }
      if (blinkTimer) {
        globalThis.clearTimeout(blinkTimer);
        blinkTimer = null;
      }
      /**
       * ⚠️ 一次性延迟任务（"说完话过一会儿隐藏气泡"这类）也要清。
       * 它们各自有 `destroyed` 守卫（回调里不再改 DOM），但**定时器本身仍会触发**
       * ——第三轮验收实测：destroy 后仍有定时器存活并触发。
       */
      for (const t of Array.from(pendingTimeouts)) {
        try {
          globalThis.clearTimeout(t);
        } catch {
          /* ignore */
        }
        pendingTimeouts.delete(t);
      }
      stopActive();
      try {
        ctxMenu?.destroy();
      } catch {
        /* ignore */
      }
      ctxMenu = null;
      try {
        if (layerEl && layerEl.parentNode) layerEl.parentNode.removeChild(layerEl);
      } catch {
        /* ignore */
      }
      layerEl = null;
      quickbarEl = null;
      views.clear();
      bubbles.clear();
      containerEl = null;
      hostRef = null;
      mounted = false;
    },

    /** 窗口层用它做 alpha 采样：这个屏幕点是不是真的压在实心像素上。 */
    isOpaqueAt(x: number, y: number): boolean {
      // 3D 优先：同一套坐标（舞台局部 CSS px），但透明判据换成几何轮廓。
      // 3D 角色是实心的，脚下一小块与框角空白要让点击穿过去，否则拖动会被"框"抓住。
      if (use3D()) {
        for (const [, view] of views) {
          if (view.el?.dataset?.visible !== 'true') continue;
          let rect: any = null;
          try {
            rect = view.el.getBoundingClientRect();
          } catch {
            rect = null;
          }
          if (!rect) continue;
          if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) continue;
          try {
            return stage3d?.hitTest(x, y) !== null;
          } catch {
            return true;
          }
        }
        return false;
      }
      for (const [, view] of views) {
        if (view.el?.dataset?.visible !== 'true') continue;
        let rect: any = null;
        try {
          rect = view.el.getBoundingClientRect();
        } catch {
          rect = null;
        }
        if (!rect) continue;
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) continue;
        return frameAlphaAt(view.currentUrl, x - rect.left, y - rect.top, rect.width);
      }
      return false;
    },

    getResident(): ActorId {
      return resident;
    },

    syncResident(): void {
      sendResidentState();
    },

    get3DStatus() {
      if (!stage3d) return [];
      try {
        return stage3d.status();
      } catch {
        return [];
      }
    },

    get3DMetrics(actor: ActorId) {
      if (!stage3d) return null;
      try {
        return stage3d.metrics(actor);
      } catch {
        return null;
      }
    },

    get3DAction(actor: ActorId) {
      if (!stage3d) return null;
      try {
        return stage3d.currentAction(actor);
      } catch {
        return null;
      }
    },

    /** 自检用：场景里的实体数量（查"同一角色被画两遍"）。 */
    get3DSceneCounts() {
      if (!stage3d) return null;
      try {
        return stage3d.debugSceneCounts();
      } catch {
        return null;
      }
    },

    /** 自检用：场景里所有 group 的名字与坐标（定位"多出来的那一套"）。 */
    get3DAllGroups() {
      if (!stage3d) return [];
      try {
        return stage3d.debugAllGroups();
      } catch {
        return [];
      }
    },

    /** 自检用：每个角色的头发淡出状态（分件资产才有）。 */
    get3DHair() {
      if (!stage3d) return {};
      try {
        return stage3d.debugHair();
      } catch {
        return {};
      }
    },

    /**
     * 自检用：每个角色此刻的世界坐标、可见性与角色框位置。
     *
     * 查"角色被画了两遍"时，光数实体个数不够——glb 自带根 Group 会让计数
     * 翻倍。必须把**每个角色的坐标**打出来：坐标相同 = 同一模型画两次，
     * 坐标不同 = 摆位算错了两套。
     */
    get3DGroups() {
      if (!stage3d) return [];
      try {
        return stage3d.debugGroups();
      } catch {
        return [];
      }
    },

    getSyncLog() {
      return syncLog.slice(-40).map((r) => ({ ...r }));
    },

    /** 自检用：最近若干次 relayout 的入参（查"角色左右闪"的直接证据）。 */
    getRelayoutLog() {
      return relayoutLog.slice(-40).map((r) => ({ ...r, lefts: r.lefts.slice() }));
    },

    /**
     * 开启"右键菜单自动巡检"（窗口层在收到后端 HELLO 的 features.diag 时调用）。
     *
     * ⚠️ 有副作用：会主动切角色、主动播动作。只在诊断模式下开。
     *
     * 注意时序：HELLO 可能在 mount 之前到达（桥接连得快）。
     * 所以这里只**记标志**，真正启动交给 `mount` 里的那一行。
     */
    enableAutoProbe() {
      diagAutoProbe = true;
      if (mounted) startAutoProbe();
      sendDiag();
    },

    /**
     * 开启诊断上报（把运行时状态报回后端）。
     *
     * 与 `enableAutoProbe` 分开：上报本身**没有副作用**（只是发状态），
     * 但后端会对每条 STAGE_EVENT 重置空闲计时 ⇒ 前端频繁上报会堵住空闲自演。
     * 所以只有后端明确说 `features.diag` 时才开。
     */
    enableDiag() {
      diagEnabled = true;
      if (mounted) startDiag();
    },

    freezeRest3D(on: boolean) {
      try {
        stage3d?.freezeRest(on);
      } catch {
        /* ignore */
      }
    },

    probeBone3D(actor, boneName, axis, radians) {
      try {
        return stage3d?.probeBone(actor, boneName, axis, radians) ?? null;
      } catch {
        return null;
      }
    },

    setResident(actor: ActorId): void {
      if (!actor) return;
      persistManualResident(actor);
      if (!active) enterIdle();
    },

    /**
     * 这次点击要不要上报后端（ACTOR_CLICKED）。
     *
     * 只有"无声 peek 剧本正在等展开"时才上报——后端的用途就这一个（展开完整气泡）。
     * 其余情况（空闲点一下、小剧场演到一半点它）一律本地处理：
     * 空闲时播放器自己随机说一句，比后端回一句模板更生动；
     * 小剧场演到一半上报会让后端用 solo_probe 把小剧场顶掉。
     */
    shouldReportClick(): boolean {
      return active !== null && currentScriptIsPeek;
    },
  };

  return player;
}

export type { StagePlayer } from './contract';
