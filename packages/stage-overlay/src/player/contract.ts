/**
 * player/contract.ts — 时间轴播放器的**预留接口**（本轮只定义，不实现）。
 *
 * ROUND2-CONTRACT §5.1 明确：时间轴播放器（按 beat 播放动作帧）由 MainAgent 实现，
 * 窗口层（src/window/**、main.ts）只负责透明置顶、点击穿透、托盘、多屏/缩放、清场热键，
 * **不实现任何按 beat 切帧/计时/排队逻辑**。本文件是窗口层与播放层之间的唯一契约，
 * MainAgent 接着写 `src/player/` 下的具体实现并让它满足 `StagePlayer` 即可，无需改窗口层。
 *
 * ───────────────────────── 角色与素材约定（务必照做） ─────────────────────────
 *
 * 1. 角色加载用另一个子代理交付的 `../stage/actor-loader.ts`（**窗口层不 import 它**，
 *    播放器实现里 import）：
 *      - `DEFAULT_RENDER_SIZE_PX = 110`：渲染尺寸冻结 110px，**不要改**；
 *      - `resolveActorFrame(actorId, actionId)`：返回
 *        `{ actorId, requestedActionId, actionId, file, entry, fallback, reason, slot } | null`，
 *        任何输入都不抛；
 *      - 回退链（顺序不可变）：精确动作 → 该角色 `IDLE_ACTION_OF[actor]` 待机帧
 *        → manifest 中该角色第一个可用动作 → `null`（显示占位，不崩）；
 *      - `resolveActorSlot(actorId)`：内部用协议 `DEFAULT_SLOT_OF`，未知 actor 返回 null。
 *
 * 2. **站位必须用 `beat.slot`**（协议 `DEFAULT_SLOT_OF`：1 Claude / 2 DeepSeek / 3 GPT /
 *    4 Gemini / 5 Qwen / 6 Grok），**禁止用 `script.cast` 数组下标排位**。
 *    同一角色在一条剧本里只有一个固定 slot；slot 是 1..6 的底部槽位（1 最左、6 最右）。
 *
 * 3. 动作词表以协议 `ACTOR_ACTIONS` 为准；遇到不认识的 `beat.action` 按该角色待机帧渲染
 *    （PROTOCOL §5.4），不要报错、不要让整条时间轴崩。
 *
 * 4. 渲染 DOM 必须打命中标记，窗口层的轮询穿透才能识别（二选一或都做）：
 *    - 推荐：角色/气泡/按钮元素上写
 *        `data-stage-hit="actor|bubble|quick-action|panel|chrome"`、
 *        `data-actor="<ActorId>"`、`data-slot="<1..6>"`、`data-target-id="<稳定id>"`；
 *      窗口层 `document.elementFromPoint()` 会经 hit-test 分类器读取这些标记；
 *    - 或：实现 `getHitTargets()` 返回 CSS 视口坐标矩形（`HitTarget[]`）作为兜底。
 *    角色立绘/气泡/按钮之外的区域保持透明且不打标记，窗口层会让点击穿透到下层应用。
 *
 * 5. 播放器**不要**自己注册全局热键、不要自己建托盘、不要直接调 Tauri 窗口 API；
 *    这些归窗口层。需要向后端发事件时用 `host.send(...)`（见 StagePlayerHost）。
 *
 * 6. 剧本语义（PROTOCOL §6.5 / §4.3）：
 *    - `preempt: 'replace'`（缺省）：顶掉当前剧本；当前拍 `interruptible === false` 时
 *      必须等这一拍播完（最长 `durationMs`）才能切走；
 *    - `preempt: 'queue'`：排队，建议最多 3 条、超出丢最旧（后端不做队列）；
 *    - `autoDismissMs`：无交互自动退场超时（默认 5500ms），退场时可发 SCRIPT_DISMISSED。
 */

import type {
  ActorId,
  PlayScriptMessage,
  StageEventMessage,
  StageSettings,
} from '@dsh-stage/protocol';
import type { HitTarget } from '../window/types';

/** 播放器与窗口层/后端交互的宿主能力（由 main.ts 注入，播放器不直接碰 WebSocket/Tauri）。 */
export interface StagePlayerHost {
  /** 发送一条 STAGE_EVENT（ACTOR_CLICKED / ACTION_CLICKED / TEXT_DROPPED / SCRIPT_DISMISSED 等）。 */
  send(event: StageEventMessage): void;
  /** 当前正在播放的 scriptId（点击角色/按钮回传时带上，用于展开 peek 预览）。 */
  getScriptId(): string | null;
  /**
   * 右键菜单里改设置时回给窗口层（可选）。
   * 窗口层负责：写窗口属性、重建托盘、持久化、并把 SETTINGS_CHANGED 发给后端。
   */
  updateSettings?(next: StageSettings): void;
}

/** 挂载容器的最小结构（真实 DOM 元素；这里不依赖 DOM lib，故宽松定义）。 */
export interface StageContainerLike {
  appendChild?(node: unknown): void;
  querySelector?(selector: string): unknown;
  addEventListener?(type: string, listener: (...args: unknown[]) => void): void;
  [key: string]: unknown;
}

/**
 * 播放器必须实现的接口。MainAgent 写具体实现时满足它即可被 main.ts 装配。
 * 所有方法都应幂等且不抛异常（窗口层会 try/catch 包裹调用）。
 */
export interface StagePlayer {
  /**
   * 挂载到窗口层提供的 `#dsh-stage-player` 容器（CSS 定位铺满舞台根节点）。
   * 窗口层在启动时调用一次；host 用于回传事件。
   */
  mount(container: StageContainerLike, host: StagePlayerHost): void;

  /**
   * 播放一条新剧本：按 `timeline` 的 `atMs/durationMs` 排程动作帧，
   * 用 `beat.slot` 定位、用 actor-loader 解析素材（缺帧回退待机帧），
   * 渲染气泡/快捷按钮；遵守 preempt/interruptible 语义。
   */
  playScript(script: PlayScriptMessage): void;

  /** 立即清空舞台（角色、气泡、快捷按钮、待播时间轴、定时器）。PANIC_CLEAR 时调用。 */
  clear(): void;

  /**
   * 召回：清场（`clear()`）之后把常驻角色请回舞台（可选实现）。
   *
   * 2026-12-14：热键从"只能清场"改成"开/关"，第二次按下走这里；
   * 托盘「显示舞台」从清场状态恢复时也走这里，否则窗口回来了但台上没人。
   */
  resume?(): void;

  /** 设置变更同步（如 silentMotionOnly 时隐藏气泡）；可选实现。 */
  setSettings?(settings: StageSettings): void;

  /**
   * 当前渲染元素的命中矩形（CSS 视口坐标），供窗口层轮询兜底；
   * 若已在 DOM 上打 data-stage-hit 标记，可不实现。
   */
  getHitTargets?(): readonly HitTarget[];

  /** 卸载：清定时器、移除 DOM、解绑监听；窗口关闭时调用。 */
  destroy?(): void;

  /**
   * 开启"右键菜单自动巡检"（诊断用；可选实现）。
   *
   * 为什么需要：受限桌面会话里截不到屏、也点不到窗口里的右键菜单，
   * "菜单项点了有没有反应"没法靠人工点击验证 —— 只能让播放器自己把
   * 每个菜单动作真的跑一遍，并把结果报回后端。
   *
   * 由窗口层在收到后端 HELLO（`capabilities.features.diag === true`）时调用。
   * **有副作用**（会主动切角色、主动播动作），所以默认不开。
   */
  enableAutoProbe?(): void;

  /**
   * 开启诊断上报（把运行时状态报回后端）；可选实现。
   *
   * ⚠️ 后端对每条 STAGE_EVENT 都重置空闲计时，所以**不能默认开**：
   * 前端每 1.5 秒报一条 ⇒ 空闲自演永远等不到空闲，一次都不触发
   * （这是我踩过的坑）。
   *
   * 由窗口层在收到后端 HELLO（`capabilities.features.diag === true`）时调用。
   */
  enableDiag?(): void;

  /**
   * 这次点击要不要上报后端（ACTOR_CLICKED）。
   *
   * 只有"无声 peek 剧本正在等展开"时才需要：那是后端唯一的用途。
   * 空闲点击、小剧场演到一半点击都返回 false —— 前者播放器自己随机说一句更生动，
   * 后者上报会让后端用 solo_probe 把正在演的小剧场顶掉。
   */
  shouldReportClick?(): boolean;

  /**
   * 把当前常驻角色和手动锁定状态补发给后端。
   * 窗口层在 HELLO/后端重连后调用，避免后端重启后丢失前端选择。
   */
  syncResident?(): void;
}

/**
 * 诊断接口（可选实现）。
 *
 * ⚠️ 这些是**自检/排障专用**的旁路，不是产品功能：
 * 真机上的显示缺陷（角色不显示、气泡错位、动作卡首帧）在受限桌面会话里
 * 截不到屏、也点不到，只能让前端把运行时状态读出来。
 *
 * 为什么单独一个接口而不是塞进 StagePlayer：主契约是"产品要什么"，
 * 诊断接口是"排障要什么"，混在一起会让契约越滚越大。
 */
export interface StagePlayerDiagnostics {
  /** 3D 层每个角色真实的加载状态（没建层时返回空数组）。 */
  get3DStatus?(): Array<{
    actor: ActorId;
    loaded: boolean;
    ready: boolean;
    error: string | null;
  }>;
  /** 某个角色的摆位度量。 */
  get3DMetrics?(actor: ActorId): unknown;
  /** 3D 层当前认为该角色在播的动作 id。 */
  get3DAction?(actor: ActorId): string | null;
  /** 场景里的实体数量（查"同一角色被画两遍"）。 */
  get3DSceneCounts?(): { actors: number; groups: number; meshes: number } | null;
  /** 场景里所有 group（含 glb 自带的根 Group）的名字与坐标。 */
  get3DAllGroups?(): unknown[];
  /** 每个角色的头发淡出状态（分件资产才有）。 */
  get3DHair?(): Record<string, unknown>;
  /** 每个角色的世界坐标、可见性与角色框位置。 */
  get3DGroups?(): unknown[];
  /** 2D→3D 动作同步的最近若干条轨迹。 */
  getSyncLog?(): unknown[];
  /** 最近若干次 relayout 的入参（查"角色左右闪"）。 */
  getRelayoutLog?(): unknown[];
  /** 把 3D 骨架钉在资产原始静置姿态（对照实验）。 */
  freezeRest3D?(on: boolean): void;
  /** 标定某根骨绕某轴转动的实际效果。 */
  probeBone3D?(
    actor: ActorId,
    boneName: string,
    axis: 'x' | 'y' | 'z',
    radians: number,
  ): unknown;
  /** 当前常驻角色 / 切换常驻角色。 */
  getResident?(): ActorId;
  setResident?(actor: ActorId): void;
}
