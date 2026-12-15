/**
 * 时间轴构建器：按五种编排模式 + 高危红线生成 TimelineBeat[]。
 *
 * 硬约束（契约 5.3 / 5.4）：
 * - action 只能取 ACTOR_ACTIONS[actor]；slot 一律 DEFAULT_SLOT_OF[actor]；
 * - cast 与 timeline 出现的 actor 集合严格一致（最终由 timeline 反推 cast）；
 * - duo_silent 零气泡、priority low；group_debate 全员 6 人、整场 12–15 秒；
 * - silentMotionOnly 时所有拍子剥离 bubble（动作照常）；
 * - 红线（bluffAllowed=false）时不产出任何 isBluff:true 的拍子，
 *   claude 必出 pray_shield、gpt 必出 clipboard_calm、priority high。
 */

import {
  ACTOR_ACTIONS,
  DEFAULT_SLOT_OF,
  QUICK_ACTION_LABELS,
  type ActorId,
  type PlayScriptMessage,
  type QuickAction,
  type QuickActionId,
  type StageMode,
  type StageSettings,
  type TimelineBeat,
} from '@dsh-stage/protocol';
import { buildBubble, isGrokBluff, type LineContext } from './lines';
import { viewFact, type FactView } from './fields';
import type { ScriptWriteInput } from './types';

const DEFAULT_BEAT_MS = 2000;

/**
 * 被动编排模式（ROUND2-CONTRACT §4.4）：solo_idle / duo_silent / subagent_huddle
 * 不抢戏，priority='low'、preempt='queue'，等当前剧本播完再由前端排队播放。
 * 主动模式 solo_probe / group_debate 为 normal + replace。
 * 注意：这里只按 mode 分类；红线高危事实在 buildScript 中优先判为 high。
 */
const PASSIVE_MODES: ReadonlySet<StageMode> = new Set<StageMode>([
  'solo_idle',
  'duo_silent',
  'subagent_huddle',
]);

function isPassiveMode(mode: StageMode): boolean {
  return PASSIVE_MODES.has(mode);
}

interface BeatSpec {
  actor: ActorId;
  action: string;
  atMs: number;
  durationMs: number;
  bubble?: string;
  isBluff?: boolean;
}

function makeBeat(spec: BeatSpec): TimelineBeat {
  const allowed = ACTOR_ACTIONS[spec.actor];
  if (!allowed.includes(spec.action)) {
    // 内部编程错误：宁可在测试里立刻暴露，也不向前端发非法 action。
    throw new Error(`script-writer: 非法 action ${spec.action} for ${spec.actor}（词表：${allowed.join('/')}）`);
  }
  const beat: TimelineBeat = {
    atMs: spec.atMs,
    actor: spec.actor,
    slot: DEFAULT_SLOT_OF[spec.actor],
    action: spec.action,
    durationMs: spec.durationMs,
  };
  if (spec.bubble !== undefined) beat.bubble = spec.bubble;
  if (spec.isBluff === true) beat.isBluff = true;
  return beat;
}

function ctxOf(input: ScriptWriteInput, view: FactView): LineContext {
  return { fact: input.fact, view, kind: input.fact.kind, mode: input.mode, bluffAllowed: input.bluffAllowed };
}

function spoken(actor: ActorId, input: ScriptWriteInput, view: FactView): { bubble: string; isBluff?: boolean } {
  const ctx = ctxOf(input, view);
  return { bubble: buildBubble(actor, ctx), isBluff: isGrokBluff(actor, ctx) || undefined };
}

/** 各角色在普通（非红线）场景下的默认动作。 */
function idleAction(actor: ActorId): string {
  switch (actor) {
    case 'deepseek':
      return 'idle_rice';
    case 'claude':
      return 'idle_saint';
    case 'gpt':
      return 'idle_clipboard';
    case 'gemini':
      return 'idle_excited';
    case 'qwen':
      return 'idle_fan';
    case 'grok':
      return 'bluff_axe';
  }
}

/** solo_probe 展开时，按事件类型给每个角色选动作（全部在词表内）。 */
function probeAction(actor: ActorId, kind: string, view: FactView, drop: boolean): string {
  const isError = kind === 'CLUE_OR_ERROR' || kind === 'CLIPBOARD_ERROR_STACK';
  const isApp = kind === 'APP_UNREAD_CHANGED';
  const isLong = kind === 'CLIPBOARD_LONG_CONTENT';
  const isDrop = drop || (kind === 'USER_INTERACTION' && view.droppedText !== null);
  if (isDrop) {
    if (actor === 'gemini' || actor === 'deepseek') return 'swallow_gulp';
    return idleAction(actor);
  }
  if (isError) {
    switch (actor) {
      case 'deepseek':
        return 'rice_alert';
      case 'grok':
        return 'axe_smirk';
      case 'qwen':
        return 'fan_giggle';
      case 'gpt':
        return 'clipboard_calm';
      case 'gemini':
        return 'tail_wag_cheer';
      case 'claude':
        return 'tea_sip';
    }
  }
  if (isApp) {
    switch (actor) {
      case 'grok':
        return 'axe_smirk';
      case 'gpt':
        return 'clipboard_calm';
      case 'gemini':
        return 'tail_wag_cheer';
      default:
        return idleAction(actor);
    }
  }
  if (isLong) {
    switch (actor) {
      case 'gemini':
        return 'swallow_gulp';
      case 'gpt':
        return 'clipboard_compare';
      case 'deepseek':
        return 'swallow_gulp';
      default:
        return idleAction(actor);
    }
  }
  return idleAction(actor);
}

function criticalAction(actor: ActorId): string {
  switch (actor) {
    case 'claude':
      return 'pray_shield';
    case 'gpt':
      return 'clipboard_calm';
    case 'deepseek':
      return 'rice_alert';
    case 'gemini':
      return 'tail_wag_cheer';
    case 'qwen':
      return 'fan_nag';
    case 'grok':
      return 'retreat';
  }
}

/** 红线时间轴：claude 祈祷 + gpt 高亮真实播报，其余角色说真话，grok 不造谣。 */
function buildCritical(input: ScriptWriteInput, view: FactView): BeatSpec[] {
  const wanted: ActorId[] = ['claude', 'gpt', ...input.cast.filter((a) => a !== 'claude' && a !== 'gpt')];
  // 去重并保证 claude/gpt 一定在
  const cast: ActorId[] = [];
  for (const a of wanted) if (!cast.includes(a)) cast.push(a);

  const specs: BeatSpec[] = [];
  let cursor = 0;
  cast.forEach((actor, i) => {
    const atMs = i === 0 ? 0 : cursor;
    const durationMs = actor === 'claude' ? 2400 : actor === 'gpt' ? 2600 : 2000;
    const line = spoken(actor, input, view);
    specs.push({
      actor,
      action: criticalAction(actor),
      atMs,
      durationMs,
      bubble: line.bubble,
      // 红线：即使是 grok 也不打 isBluff（spoken 在 bluffAllowed=false 时不会给 true）
      isBluff: false,
    });
    cursor = atMs + durationMs - 200; // 轻微重叠，舞台更连贯
  });
  return specs;
}

/** duo_silent：双人零气泡无声陪伴。 */
function buildDuoSilent(input: ScriptWriteInput): BeatSpec[] {
  const pair: ActorId[] =
    input.cast.length >= 2 ? input.cast.slice(0, 2) : (['claude', 'deepseek'] as ActorId[]);
  const silentAction: Record<ActorId, string> = {
    claude: 'tea_sip',
    deepseek: 'idle_rice',
    gpt: 'idle_clipboard',
    gemini: 'idle_excited',
    qwen: 'idle_fan',
    grok: 'sign_mock',
  };
  return pair.map((actor, i) => ({
    actor,
    action: silentAction[actor],
    atMs: i * 1800,
    durationMs: 2400,
    // 刻意不带 bubble
  }));
}

/**
 * group_debate：全员 6 人，8 拍顺序发言（不重叠），每拍 1700ms，
 * 总时长 8×1700=13600ms，落在契约要求的 12–15s 区间；
 * 顺序排布下「末拍结束时间」与「各拍时长之和」都是 13600ms。
 */
function buildGroupDebate(input: ScriptWriteInput, view: FactView): BeatSpec[] {
  const seq: Array<{ actor: ActorId; action: string }> = [
    { actor: 'deepseek', action: 'rice_alert' },
    { actor: 'grok', action: 'axe_smirk' },
    { actor: 'qwen', action: 'fan_giggle' },
    { actor: 'gpt', action: 'clipboard_calm' },
    { actor: 'gemini', action: 'tail_wag_cheer' },
    { actor: 'claude', action: 'tea_sip' },
    { actor: 'grok', action: 'stick_tongue' },
    { actor: 'deepseek', action: 'wave_bye' },
  ];
  const beatMs = 1700;
  return seq.map((s, i) => {
    const line = spoken(s.actor, input, view);
    return {
      actor: s.actor,
      action: s.action,
      atMs: i * beatMs,
      durationMs: beatMs,
      bubble: line.bubble,
      isBluff: line.isBluff,
    };
  });
}

/** solo_probe：先无声探头；展开后按 cast 出完整气泡。 */
function buildProbe(input: ScriptWriteInput, view: FactView): BeatSpec[] {
  if (input.peekOnly) {
    const actor = input.cast[0] ?? 'deepseek';
    return [{ actor, action: 'peek', atMs: 0, durationMs: 1500 }];
  }
  const cast: ActorId[] = input.cast.length > 0 ? input.cast : ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'];
  return cast.map((actor, i) => {
    const line = spoken(actor, input, view);
    return {
      actor,
      action: probeAction(actor, input.fact.kind, view, input.drop === true),
      atMs: i * 1500,
      durationMs: DEFAULT_BEAT_MS,
      bubble: line.bubble,
      isBluff: line.isBluff,
    };
  });
}

/** solo_idle 换班：claude highfive + deepseek wave_bye（契约 5.3 模式 A）。 */
function buildHandoff(): BeatSpec[] {
  return [
    { actor: 'claude', action: 'highfive', atMs: 0, durationMs: 2000, bubble: '换班啦，接下来交给我吧！' },
    { actor: 'deepseek', action: 'wave_bye', atMs: 1400, durationMs: 2000, bubble: '那我先去扒口米饭，辛苦啦！' },
  ];
}

/** solo_idle 普通驻场/深夜提醒：按 cast 逐人出拍。 */
function buildIdle(input: ScriptWriteInput, view: FactView): BeatSpec[] {
  const cast: ActorId[] = input.cast.length > 0 ? input.cast : ['deepseek'];
  return cast.map((actor, i) => {
    const line = spoken(actor, input, view);
    const isLate = input.fact.kind === 'LATE_NIGHT_ACTIVE';
    let action = idleAction(actor);
    if (isLate) {
      if (actor === 'qwen') action = 'fan_nag';
      if (actor === 'grok') action = 'stick_tongue';
    }
    return { actor, action, atMs: i * 1800, durationMs: DEFAULT_BEAT_MS, bubble: line.bubble, isBluff: line.isBluff };
  });
}

/** subagent_huddle：gemini 抢先汇报 → gpt 精确数据 → claude 汇总 → deepseek 退场。 */
function buildHuddle(input: ScriptWriteInput, view: FactView): BeatSpec[] {
  const preferred: ActorId[] = ['gemini', 'gpt', 'claude', 'deepseek', 'qwen', 'grok'];
  const cast: ActorId[] = input.cast.length > 0 ? input.cast : ['claude', 'gemini', 'gpt', 'deepseek'];
  const ordered = preferred.filter((a) => cast.includes(a));
  for (const a of cast) if (!ordered.includes(a)) ordered.push(a);

  const actionOf = (actor: ActorId, index: number, total: number): string => {
    if (actor === 'gemini') return 'tail_wag_cheer';
    if (actor === 'gpt') return 'clipboard_compare';
    if (actor === 'claude') return 'tea_sip';
    if (actor === 'deepseek' && index === total - 1) return 'wave_bye';
    if (actor === 'qwen') return 'fan_giggle';
    if (actor === 'grok') return 'axe_smirk';
    return idleAction(actor);
  };

  return ordered.map((actor, i) => {
    const line = spoken(actor, input, view);
    return {
      actor,
      action: actionOf(actor, i, ordered.length),
      atMs: i * 1800,
      durationMs: DEFAULT_BEAT_MS,
      bubble: line.bubble,
      isBluff: line.isBluff,
    };
  });
}

function buildQuickActions(input: ScriptWriteInput, view: FactView): QuickAction[] | undefined {
  const ids: QuickActionId[] = [];
  const kind = input.fact.kind;
  if (kind === 'CLUE_OR_ERROR' || kind === 'CLIPBOARD_ERROR_STACK') ids.push('dsh_diagnose');
  if (kind === 'CLIPBOARD_LONG_CONTENT') ids.push('summarize_3');
  if (kind === 'APP_UNREAD_CHANGED') ids.push('open_app');
  if (input.drop === true || (kind === 'USER_INTERACTION' && view.droppedText !== null)) ids.push('feed_archive');
  if (ids.length === 0) return undefined;
  const unique = Array.from(new Set(ids));
  return unique.map((id) => ({
    id,
    label: QUICK_ACTION_LABELS[id],
    style: id === 'dsh_diagnose' ? ('primary' as const) : ('default' as const),
  }));
}

export interface BuiltTimeline {
  timeline: TimelineBeat[];
  cast: ActorId[];
  totalMs: number;
}

/** 构建时间轴并做最终一致性处理（词表校验、静音剥离、cast 反推、总时长）。 */
export function buildTimeline(input: ScriptWriteInput): BuiltTimeline {
  const view = viewFact(input.fact);
  let specs: BeatSpec[];

  if (!input.bluffAllowed) {
    specs = buildCritical(input, view);
  } else if (input.mode === 'duo_silent') {
    specs = buildDuoSilent(input);
  } else if (input.mode === 'group_debate') {
    specs = buildGroupDebate(input, view);
  } else if (input.mode === 'solo_probe') {
    specs = buildProbe(input, view);
  } else if (input.mode === 'subagent_huddle') {
    specs = buildHuddle(input, view);
  } else {
    const isHandoff =
      input.handoff === true ||
      (input.mode === 'solo_idle' && input.cast.includes('claude') && input.cast.includes('deepseek'));
    specs = isHandoff ? buildHandoff() : buildIdle(input, view);
  }

  // 静音模式：所有拍子不带 bubble（动作照常）。
  const silent: StageSettings['silentMotionOnly'] = input.settings.silentMotionOnly === true;
  const timeline: TimelineBeat[] = specs.map((s) => {
    const beat = makeBeat(s);
    if (silent) delete beat.bubble;
    return beat;
  });

  // cast 严格等于 timeline 中出现的 actor 集合（按首次出现顺序）。
  const cast: ActorId[] = [];
  for (const b of timeline) if (!cast.includes(b.actor)) cast.push(b.actor);

  const totalMs = timeline.reduce((max, b) => Math.max(max, b.atMs + b.durationMs), 0);
  return { timeline, cast, totalMs };
}

/**
 * 第三轮新增：把 LLM 产出的「台词行」拼成合法的 solo_idle 剧本。
 *
 * 不另造一套结构：复用本文件的 makeBeat / idleAction / 词表 / slot 约定，
 * 动作与站位仍由后端确定性生成，模型只负责「谁说什么」。
 * 调用方（llm-script.ts）必须在组装后再用 isPlayScriptMessage 做一次最终守卫。
 */
export interface CustomIdleLine {
  actor: ActorId;
  text: string;
}

export function buildCustomIdleScript(opts: {
  scriptId: string;
  settings: StageSettings;
  lines: readonly CustomIdleLine[];
  contextRef: string;
}): PlayScriptMessage {
  const specs: BeatSpec[] = opts.lines.map((line, i) => ({
    actor: line.actor,
    action: idleAction(line.actor),
    atMs: i * 1800,
    durationMs: DEFAULT_BEAT_MS,
    bubble: line.text,
    // 空闲自演不是高危红线：grok 按设计可以夸张/造谣，与模板 idle 口径一致（不“修”它）。
    isBluff: line.actor === 'grok' ? true : undefined,
  }));

  // 静音模式：与 buildTimeline 一致，剥离 bubble（动作照常）。
  const silent = opts.settings.silentMotionOnly === true;
  const timeline: TimelineBeat[] = specs.map((s) => {
    const beat = makeBeat(s);
    if (silent) delete beat.bubble;
    return beat;
  });

  // cast 严格等于 timeline 中出现的 actor 集合（按首次出现顺序）。
  const cast: ActorId[] = [];
  for (const b of timeline) if (!cast.includes(b.actor)) cast.push(b.actor);

  return {
    type: 'PLAY_SCRIPT',
    scriptId: opts.scriptId,
    mode: 'solo_idle',
    priority: 'low',
    preempt: 'queue',
    autoDismissMs: 5500,
    cast,
    timeline,
    contextRef: opts.contextRef,
  };
}

/** 组装最终 PLAY_SCRIPT 消息。 */
export function buildScript(input: ScriptWriteInput): PlayScriptMessage {
  const { timeline, cast, totalMs } = buildTimeline(input);
  const view = viewFact(input.fact);

  // 优先级（ROUND2-CONTRACT §4.4）：
  // - 高危红线（bluffAllowed=false）→ high；
  // - 被动编排（solo_idle / duo_silent / subagent_huddle）→ low；
  // - 其余主动编排（solo_probe / group_debate）→ normal。
  const priority: PlayScriptMessage['priority'] = !input.bluffAllowed
    ? 'high'
    : isPassiveMode(input.mode)
      ? 'low'
      : 'normal';

  // 打断语义（ROUND2-CONTRACT §4.4）：
  // - high：preempt='replace'，且每一拍 interruptible=false（该拍必须播完才能被切走）；
  // - normal：preempt='replace'，拍子 interruptible 缺省（协议默认 true，可被打断）；
  // - low：preempt='queue'（被动编排排队，等当前剧本播完再由前端播放），拍子缺省。
  const preempt: PlayScriptMessage['preempt'] = priority === 'low' ? 'queue' : 'replace';
  if (priority === 'high') {
    for (const beat of timeline) beat.interruptible = false;
  }

  const autoDismissMs = input.mode === 'group_debate' ? totalMs : 5500;

  const message: PlayScriptMessage = {
    type: 'PLAY_SCRIPT',
    scriptId: input.scriptId,
    mode: input.mode,
    priority,
    preempt,
    autoDismissMs,
    cast,
    timeline,
    contextRef: input.fact.id,
  };
  const quickActions = buildQuickActions(input, view);
  if (quickActions) message.quickActions = quickActions;
  return message;
}
