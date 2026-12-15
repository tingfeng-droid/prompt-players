/**
 * player/assets.ts — **按资产交付状态改写剧本**（纯函数，不碰 DOM，可单测）。
 *
 * ## 为什么需要它
 *
 * 3D 模式下，**没交付 glb 的角色不能上台**。
 *
 * 实测症状（2026-12-13，真机）：六人同台的剧本里，只有 claude 与 deepseek
 * 交付了 glb，另外四个（gpt/gemini/qwen/grok）加载失败 → 画成灰色占位胶囊。
 * 台上是「2 个真人 + 4 个灰胶囊」，用户看到的画面是"我好像只能看到一个"。
 *
 * 更隐蔽的损失：那些角色的**台词会整个消失**——`applyBeat` 找不到该角色的
 * 视图就直接 return，那一拍的话一句都说不出来。
 *
 * ## 改写口径
 *
 * 把未交付角色的每一拍**转交给在场的角色**（按 cast 顺序轮流接力）：
 *
 * - 台词**原样保留** —— 信息不丢，只是换个人说；
 * - 动作**换成承接角色的一个已登记动作** —— 未交付角色的动作在承接角色身上
 *   未必有对应帧，硬套会回落到待机，视觉上像"卡住了"；
 * - 时间轴**整体平移** —— 转交后拍数不变，各拍时间不动（接力不改变节奏）。
 *
 * ## 什么时候不改写
 *
 * - 2D 模式：每个角色都有 PNG 帧图，都该上场，不改写；
 * - 没有未交付角色时：原样返回（同一个对象引用，便于调用方判断"没变"）。
 */

import type { PlayScriptMessage, TimelineBeat } from '@dsh-stage/protocol';
import type { ActorId } from '@dsh-stage/protocol';

/** 一个角色在 3D 模式下是否可用（资产已交付）。 */
export type AssetAvailability = (actor: ActorId) => boolean;

/**
 * 承接者能演的动作（按优先级）。
 *
 * 为什么要有这个表：未交付角色的动作（比如 `axe_smirk`）在承接者身上不一定
 * 有登记帧，`stage.play` 会把它过滤掉回落到待机 ⇒ 看起来像"动作没播"。
 * 所以给一个**一定存在**的通用动作兜底。
 */
const HANDOFF_ACTIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  claude: ['tea_sip', 'pray_shield', 'highfive', 'wave_bye'],
  deepseek: ['rice_alert', 'wave_bye', 'peek', 'tea_sip'],
  gpt: ['clipboard_calm', 'peek', 'wave_bye'],
  gemini: ['tail_wag_cheer', 'peek', 'wave_bye'],
  qwen: ['fan_giggle', 'peek', 'wave_bye'],
  grok: ['bluff_axe', 'axe_smirk', 'wave_bye'],
});

/** 通用兜底动作（任何角色都该有）。 */
const FALLBACK_ACTION = 'wave_bye';

/**
 * 承接者该演哪个动作。
 *
 * 优先在承接者自己的动作清单里找**与原动作同类型**的（"喝茶"还是"喝茶"，
 * "比划"还是"比划"），找不到才退回它的招牌动作。
 * 全部由承接者演同一个动作会显得很单调。
 *
 * ⚠️ 导出是因为**两处都要用**：
 *   1. `rewriteScriptForAssets`（改写剧本时换动作）；
 *   2. `player/index.ts` 的 `applyBeat` 兜底（某一拍的角色不在台上时转交）。
 * 两处口径必须一致，否则兜底转交的那一拍"动作没播出来"。
 *
 * 动作名里的语义片段（粗粒度够用、又不依赖词表）：
 * `sip`=进食类、`alert`=反应类、`wave`/`giggle`/`cheer`=活泼类、
 * `calm`/`compare`/`think`=安静类、`bluff`/`mock`/`sign`=招牌类。
 */
const ACTION_FAMILY: ReadonlyArray<readonly string[]> = [
  ['sip', 'alert', 'gulp'],
  ['wave', 'giggle', 'cheer', 'nod'],
  ['calm', 'compare', 'think', 'smoke'],
  ['bluff', 'mock', 'sign', 'tongue'],
  ['pray', 'shield', 'highfive', 'peek', 'retreat'],
];

/** 找出原动作所属的语义族。 */
function familyOf(actionId: string): readonly string[] | null {
  for (const family of ACTION_FAMILY) {
    if (family.some((k) => actionId.includes(k))) return family;
  }
  return null;
}

/**
 * 承接者能演的动作清单（由调用方按角色给出）。
 *
 * @param taker 承接者
 * @param originalAction 原动作（被拦截的那个角色的动作）
 */
export function handoffActionFor(
  taker: ActorId,
  originalAction: string,
  available: readonly string[],
): string {
  const family = familyOf(originalAction);
  if (family) {
    // 在承接者的清单里找同族动作。
    for (const id of available) {
      if (family.some((k) => id.includes(k))) return id;
    }
  }
  // 找同族但不在清单里 ⇒ 用它的"招牌动作"顶上（第一项）。
  const list = HANDOFF_ACTIONS[taker];
  if (list && list.length > 0) {
    // 优先选同族的那个招牌动作。
    if (family) {
      for (const id of list) {
        if (family.some((k) => id.includes(k))) return id;
      }
    }
    return list[0];
  }
  return FALLBACK_ACTION;
}

/**
 * 按资产交付状态改写剧本。
 *
 * @param script 原剧本
 * @param isAvailable 某角色在当前渲染模式下是否可用
 * @param actionListOf 某角色能演的动作清单（用于给承接者挑语义相近的动作）；不传则用固定表
 * @returns 改写后的剧本；**没有需要改的地方时返回原对象引用**
 */
export function rewriteScriptForAssets(
  script: PlayScriptMessage,
  isAvailable: AssetAvailability,
  actionListOf?: (actor: ActorId) => readonly string[],
): PlayScriptMessage {
  if (!script || !Array.isArray(script.timeline)) return script;

  // 谁不能用。
  // ⚠️ 判定依据是 **cast（上场名单）**，不是 timeline。
  // 时间轴里可能出现不在 cast 里的角色（协议允许 cast 由时间轴反推），
  // 拿 timeline 判会把"只是多说了一句话的角色"误判成未交付 ⇒ 白改写一次。
  const blocked = new Set<ActorId>();
  for (const actor of script.cast ?? []) {
    if (!isAvailable(actor)) blocked.add(actor);
  }
  if (blocked.size === 0) return script;

  // 谁来接（按 cast 顺序，只挑可用的）。
  const cast = (script.cast ?? []).filter((a) => isAvailable(a));
  if (cast.length === 0) {
    // 一个可用的都没有 ⇒ 整个剧本没法演，返回空时间轴（比演一堆幽灵强）。
    return { ...script, timeline: [], cast: [] };
  }

  // 接力计数器：每来一个被拦截的角色，就换下一个承接者。
  let handoffIndex = 0;
  const timeline: TimelineBeat[] = [];
  for (const beat of script.timeline) {
    if (!beat) continue;
    if (isAvailable(beat.actor)) {
      timeline.push(beat);
      continue;
    }
    // 被拦截：转交给在场角色。
    const taker = cast[handoffIndex % cast.length];
    handoffIndex += 1;
    // 承接者能演的动作清单（按 manifest 取，2D 模式全角色都有 PNG ⇒ 用统一的空清单兜底）。
    const takerActions = actionListOf?.(taker) ?? [];
    const action = handoffActionFor(taker, beat.action ?? '', takerActions);
    timeline.push({
      ...beat,
      actor: taker,
      action,
      // 台词原样保留（信息不丢）；空台词就干脆不给气泡。
      bubble: beat.bubble && beat.bubble.length > 0 ? beat.bubble : '',
    });
  }

  const newCast = Array.from(new Set(timeline.map((b) => b.actor)));
  return { ...script, timeline, cast: newCast };
}
