/**
 * 导演引擎：事实 → 选角 → 冷却/免打扰/去重拦截 → 调 script-writer → 返回剧本。
 *
 * 硬约定（契约 3 / 4 / 5.1–5.4）：
 * - handleFact / handleStageEvent 只**返回**剧本，绝不自己往 bus 上发；
 *   由调用方（index.ts / server）决定是否 bus.emitScript()。
 * - 返回 null 表示被冷却、免打扰、去重或该事件不值得演出。
 * - hazard === 'critical' 时命中禁演红线：bluffAllowed=false（grok 不得造谣），
 *   claude 出 pray_shield、gpt 出 clipboard_calm、priority=high（由 writer 保证）。
 * - 用户主动交互（ACTOR_CLICKED / ACTION_CLICKED / TEXT_DROPPED / SCRIPT_DISMISSED）
 *   不经过主动冷却阀门；PANIC_CLEAR 进入 60 分钟 DND 并返回 null；SETTINGS_CHANGED 只更新设置。
 *
 * 口径说明（契约未逐字规定、由后端定义的部分，已在交付报告标注）：
 * - DND 拦截所有**事实触发**的演出；用户主动交互是显式指令，直接放行（不查冷却也不查 DND）。
 * - critical 红线告警绕过 group/probe 主动冷却（安全告警不应被频率锁压住），但仍受 DND 约束。
 * - 被动编排（solo_idle / subagent_huddle / duo_silent）不查主动冷却，按
 *   「来源+类型+关键状态」60 秒去重，避免传感器抖动重复演出。
 * - 剪贴板/外部软件类 probe 事实先出无声 peek，用户点击后展开；dsh 报错里程碑直接展开真假博弈。
 */

import {
  ACTOR_IDS,
  DEFAULT_STAGE_SETTINGS,
  isFactEvent,
  isRedLine,
  isStageEventMessage,
  isStageSettings,
  type ActorId,
  type FactEvent,
  type FactFields,
  type PlayScriptMessage,
  type StageEventMessage,
  type StageMode,
  type StageSettings,
} from '@dsh-stage/protocol';
import type { StageBus } from './bus';
import type { Logger } from './logger';
import { createCooldownGate, type CooldownGate } from './cooldown';
import { createTemplateScriptWriter, type ScriptWriter } from './script-writer';
import { newId, nowMs } from './util';

export interface DirectorDeps {
  bus: StageBus;
  log: Logger;
  /** 注入时钟（epoch ms），测试必须传假时钟。 */
  clock?: () => number;
  /** 注入 scriptId 生成器。 */
  idGen?: () => string;
}

export interface DirectorSnapshot {
  now: number;
  settings: StageSettings;
  /** 免打扰截止时间（epoch ms），0 表示不在免打扰。 */
  dndUntil: number;
  lastGroupDebateAt: number | null;
  lastProbeAt: number | null;
  lastProbeByKindAt: Record<string, number>;
  lastScriptAt: number | null;
  scriptsEmitted: number;
  droppedByCooldown: number;
  droppedByDnd: number;
  /** 命中禁演红线的次数。 */
  redLineHits: number;
  /** 当前常驻角色；可能来自窗口自动换班，也可能来自前端手动同步。 */
  resident: ActorId;
  /** 是否被用户手动锁定；锁定后窗口场景不再自动改常驻。 */
  residentLocked: boolean;
}

export interface Director {
  /** 事实 → 剧本；被拦截时返回 null。 */
  handleFact(fact: FactEvent): PlayScriptMessage | null;
  /** 用户交互 → 剧本；用户主动交互不受冷却限制（方案 8.2）。 */
  handleStageEvent(msg: StageEventMessage): PlayScriptMessage | null;
  applySettings(settings: StageSettings): void;
  getSettings(): StageSettings;
  snapshot(): DirectorSnapshot;
  /** 清空冷却与统计（仅测试用）。 */
  reset(): void;
}

const DEDUP_MS = 60_000;
const ALL_ACTORS: ActorId[] = [...ACTOR_IDS];

interface Plan {
  mode: StageMode;
  /** 展开后实际登场的角色（也是 writer 的 cast）。 */
  cast: ActorId[];
  gate?: 'group_debate' | 'probe';
  eventKey?: string;
  /** 被动编排：不查主动冷却，但要 60s 去重。 */
  passive?: boolean;
  dedupKey?: string;
  /** solo_probe：事实先出无声 peek，点击后再展开。 */
  peek?: boolean;
  /** solo_idle 换班短剧本。 */
  handoff?: boolean;
  /** TEXT_DROPPED 吞食动作。 */
  drop?: boolean;
  /** 窗口换班后要写入的新常驻角色。 */
  newResident?: ActorId;
}

interface PendingScript {
  fact: FactEvent;
  mode: StageMode;
  cast: ActorId[];
  bluffAllowed: boolean;
  peek: boolean;
  drop: boolean;
}

function uniqueActors(list: ActorId[]): ActorId[] {
  const out: ActorId[] = [];
  for (const a of list) if (!out.includes(a)) out.push(a);
  return out;
}

export function createDirector(deps: DirectorDeps): Director {
  const log: Logger = deps.log;
  const clock: () => number = deps.clock ?? nowMs;
  const idGen: () => string = deps.idGen ?? (() => newId('script'));
  const writer: ScriptWriter = createTemplateScriptWriter();

  let settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };
  // chatter 倍率实时读取当前设置（applySettings 会替换 settings 对象）。
  const gate: CooldownGate = createCooldownGate(undefined, () => settings.chatterLevel);

  let resident: ActorId = 'deepseek';
  let residentLocked = false;
  const dedup = new Map<string, number>();
  const pending = new Map<string, PendingScript>();

  const stats = {
    lastScriptAt: null as number | null,
    scriptsEmitted: 0,
    droppedByCooldown: 0,
    droppedByDnd: 0,
    redLineHits: 0,
  };

  // ───────────────────────── 选角/路由 ─────────────────────────

  /**
   * 把事实映射到编排计划。返回 null 表示该事实当前不值得演出（如窗口场景未发生换班）。
   * 红线事实由调用方单独覆盖，不在这里处理。
   */
  function planFact(fact: FactEvent): Plan | null {
    const f = fact.fields ?? {};
    const kind = fact.kind;
    const source = fact.source;

    // 模式 A：窗口场景 → 常驻换班（writing/coding=claude，其余=deepseek）。
    if (kind === 'WINDOW_SCENE_CHANGED') {
      // 用户已手动锁定常驻角色时，窗口分类只作为后台上下文，不演“换班”、不改常驻。
      if (residentLocked) return null;
      // 长时间无键鼠输入（>=45 分钟）视为轻度间隙，走双人无声陪伴（后端定义的启发式）。
      if (typeof f.idleMinutes === 'number' && f.idleMinutes >= 45) {
        return {
          mode: 'duo_silent',
          cast: ['claude', 'deepseek'],
          passive: true,
          dedupKey: `${source}:idle:${f.scene ?? 'none'}`,
        };
      }
      const target: ActorId =
        f.scene === 'writing' || f.scene === 'coding' ? 'claude' : 'deepseek';
      if (target === resident) return null; // 常驻没变，不重复演出
      return {
        mode: 'solo_idle',
        cast: ['claude', 'deepseek'],
        passive: true,
        dedupKey: `${source}:scene:${f.scene ?? 'none'}`,
        handoff: true,
        newResident: target,
      };
    }

    // 深夜守护：qwen 劝睡 + grok 吐槽（被动，60s 去重）。
    if (kind === 'LATE_NIGHT_ACTIVE') {
      return {
        mode: 'solo_idle',
        cast: ['qwen', 'grok'],
        passive: true,
        dedupKey: `${source}:late-night`,
      };
    }

    // 模式 D：剪贴板纠结对比 → 全员圆桌（主动，90 分钟冷却）。
    if (kind === 'CLIPBOARD_DECISION_DILEMMA') {
      return {
        mode: 'group_debate',
        cast: [...ALL_ACTORS],
        gate: 'group_debate',
        eventKey: 'decision-dilemma',
      };
    }

    // 模式 E：剪贴板报错堆栈 → 先无声探头（主动 probe 冷却）。
    if (kind === 'CLIPBOARD_ERROR_STACK') {
      return {
        mode: 'solo_probe',
        cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'],
        gate: 'probe',
        eventKey: 'CLIPBOARD_ERROR_STACK',
        peek: true,
      };
    }

    // 模式 E：剪贴板长文 → gemini 吞入 + gpt 摘要。
    if (kind === 'CLIPBOARD_LONG_CONTENT') {
      return {
        mode: 'solo_probe',
        cast: ['gemini', 'gpt'],
        gate: 'probe',
        eventKey: 'CLIPBOARD_LONG_CONTENT',
        peek: true,
      };
    }

    // 外部软件未读提醒（本期传感器不实现，路由先备好）。
    if (kind === 'APP_UNREAD_CHANGED') {
      return {
        mode: 'solo_probe',
        cast: ['grok', 'gpt'],
        gate: 'probe',
        eventKey: `APP_UNREAD_CHANGED:${f.appName ?? ''}`,
        peek: true,
      };
    }

    // 模式 C：子代理里程碑 → 主角色 + gemini + gpt + deepseek 围观（被动）。
    // 契约 5.3 原文为「dsh 事实 agentRole === 'subagent'」；触发以 fields.agentRole
    // 为准：真实桥接事实 source='dsh'，demo 模拟事实 source='demo' 但同样带
    // agentRole='subagent'，二者都应进围观，故不再额外限定 source。
    if (f.agentRole === 'subagent') {
      return {
        mode: 'subagent_huddle',
        cast: ['claude', 'gemini', 'gpt', 'deepseek'],
        passive: true,
        dedupKey: `${source}:huddle:${f.agentName ?? ''}:${kind}`,
      };
    }

    // dsh 报错里程碑（主代理/未标角色）→ 直接展开真假博弈（方案 5.3 示例）。
    if (kind === 'CLUE_OR_ERROR') {
      return {
        mode: 'solo_probe',
        cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'],
        gate: 'probe',
        eventKey: 'CLUE_OR_ERROR',
        peek: false,
      };
    }

    // dsh 主代理进度里程碑（开工/重试/完工）→ 单人驻场播报（被动）。
    // 去重 key 以真实 source 起头（demo 模拟事实 source='demo'，不能写死 dsh）。
    if (kind === 'TASK_STARTED' || kind === 'RETRY_PIVOT' || kind === 'TASK_COMPLETED') {
      return {
        mode: 'solo_idle',
        cast: ['claude'],
        passive: true,
        dedupKey: `${source}:${kind}:${f.module ?? ''}`,
      };
    }

    // 用户交互事实（经 bus 进来的兜底路径）。
    if (kind === 'USER_INTERACTION') {
      return {
        mode: 'solo_idle',
        cast: [f.actor ?? 'deepseek'],
        passive: true,
        dedupKey: `user:${kind}`,
      };
    }

    // 兜底：不主动刷屏，按被动驻场处理。
    return {
      mode: 'solo_idle',
      cast: [resident],
      passive: true,
      dedupKey: `other:${source}:${kind}`,
    };
  }

  /** 红线事实的统一计划：强制 claude+gpt 登场，直接展开，不走 peek/冷却/去重。 */
  function criticalPlan(fact: FactEvent, base: Plan | null): Plan {
    const cast = uniqueActors(['claude', 'gpt', ...(base?.cast ?? [])]);
    return {
      mode: fact.source === 'dsh' ? 'subagent_huddle' : 'solo_probe',
      cast,
      peek: false,
    };
  }

  /**
   * 用户手动锁定常驻角色后，自动事实小剧场尽量让他/她在场。
   *
   * 全员圆桌已经满员时不重复塞；其余固定阵容最多 5 人，加常驻后也不超过协议的 6 个槽位。
   * 用户主动点击/按钮走 handleStageEvent，不经过这里，避免改变明确指定的客串阵容。
   */
  function withLockedResident(plan: Plan | null): Plan | null {
    if (!plan || !residentLocked) return plan;
    if (plan.mode === 'group_debate') return plan;
    if (plan.cast.includes(resident) || plan.cast.length >= ALL_ACTORS.length) return plan;
    return { ...plan, cast: [resident, ...plan.cast] };
  }

  // ───────────────────────── 产出 ─────────────────────────

  function produce(
    fact: FactEvent,
    mode: StageMode,
    cast: ActorId[],
    bluffAllowed: boolean,
    now: number,
    opts: { peekOnly?: boolean; handoff?: boolean; drop?: boolean; pendingCast?: ActorId[] } = {},
  ): PlayScriptMessage | null {
    const scriptId = idGen();
    try {
      const script = writer.write({
        fact,
        mode,
        cast,
        settings,
        bluffAllowed,
        scriptId,
        now,
        peekOnly: opts.peekOnly,
        handoff: opts.handoff,
        drop: opts.drop,
      });
      stats.scriptsEmitted += 1;
      stats.lastScriptAt = now;
      pending.set(scriptId, {
        fact,
        mode,
        // peek 剧本只让常驻角色探头，但点击展开时要用完整 cast
        cast: opts.pendingCast ?? cast,
        bluffAllowed,
        peek: opts.peekOnly === true,
        drop: opts.drop === true,
      });
      if (pending.size > 100) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      return script;
    } catch (err) {
      log.error('director: script-writer 产出失败', { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  function makeUserFact(now: number, fields: FactFields): FactEvent {
    return {
      id: newId('fact'),
      ts: now,
      source: 'user',
      kind: 'USER_INTERACTION',
      hazard: 'none',
      summary: '用户主动交互',
      fields,
    };
  }

  // ───────────────────────── 事实入口 ─────────────────────────

  function handleFact(fact: FactEvent): PlayScriptMessage | null {
    const now = clock();
    if (!isFactEvent(fact)) {
      log.warn('director: 丢弃非法 FactEvent');
      return null;
    }

    // 1) 免打扰对所有事实生效（含红线告警）。
    if (gate.isDnd(now)) {
      stats.droppedByDnd += 1;
      log.debug('director: DND 中，丢弃事实', { kind: fact.kind });
      return null;
    }

    const critical = isRedLine(fact);
    if (critical) stats.redLineHits += 1;

    // 2) 路由。手动锁定的常驻角色会被补进自动小剧场阵容。
    const base = withLockedResident(planFact(fact));
    const plan = critical ? withLockedResident(criticalPlan(fact, base)) : base;
    if (!plan) return null;

    // 3) 主动冷却（红线告警绕过主动冷却；DND 已在上面拦截）。
    if (plan.gate && !critical) {
      const verdict = gate.check(plan.gate, plan.eventKey ?? fact.kind, now);
      if (!verdict.allowed) {
        stats.droppedByCooldown += 1;
        log.debug('director: 冷却拦截', { reason: verdict.reason, kind: fact.kind });
        return null;
      }
    }

    // 4) 被动编排 60s 去重（红线不做去重）。
    if (plan.passive && plan.dedupKey && !critical) {
      const last = dedup.get(plan.dedupKey);
      if (last !== undefined && now - last < DEDUP_MS) {
        stats.droppedByCooldown += 1;
        log.debug('director: 60s 去重拦截', { key: plan.dedupKey });
        return null;
      }
      dedup.set(plan.dedupKey, now);
    }

    // 5) 窗口换班状态落账（确认要演出后再更新常驻角色）。
    if (plan.newResident) resident = plan.newResident;

    // 6) 产出。probe 类先出无声 peek（cast 只用当前常驻角色探头），点击后再展开。
    if (plan.peek && !critical) {
      const peekActor: ActorId = resident;
      const script = produce(fact, plan.mode, [peekActor], true, now, {
        peekOnly: true,
        pendingCast: plan.cast,
      });
      if (script && plan.gate) gate.commit(plan.gate, plan.eventKey ?? fact.kind, now);
      return script;
    }

    const bluffAllowed = !critical;
    const script = produce(fact, plan.mode, plan.cast, bluffAllowed, now, { handoff: plan.handoff });
    // 只有窗口自动换班明确给出 newResident 时，才允许前端在本场后切换常驻。
    // 普通剧本的 cast[0] 只是本场演员，不能再静默改写 resident。
    if (script && plan.newResident) script.nextResident = plan.newResident;
    if (script && plan.gate && !critical) gate.commit(plan.gate, plan.eventKey ?? fact.kind, now);
    return script;
  }

  // ───────────────────────── 用户交互入口 ─────────────────────────

  function handleActorClick(msg: StageEventMessage, now: number): PlayScriptMessage | null {
    const actor: ActorId = msg.actor ?? 'deepseek';

    // 关联到待展开的 peek 剧本 → 展开完整气泡。
    if (msg.scriptId) {
      const p = pending.get(msg.scriptId);
      if (p && p.peek) {
        const script = produce(p.fact, p.mode, p.cast, p.bluffAllowed, now, { peekOnly: false });
        pending.delete(msg.scriptId);
        return script;
      }
    }

    // 通用角色回应：合成无业务字段的用户事实，台词走中性措辞，不编造数据。
    const fact = makeUserFact(now, { actor });
    return produce(fact, 'solo_probe', [actor], true, now);
  }

  function handleActionClick(msg: StageEventMessage, now: number): PlayScriptMessage | null {
    const actionId = msg.actionId ?? '';
    const linked = msg.scriptId ? pending.get(msg.scriptId) : undefined;

    switch (actionId) {
      case 'start_roundtable': {
        // 用户主动开圆桌：不受冷却限制，但仍占一次 group 冷却，避免紧接着自动圆桌刷屏。
        const fact = makeUserFact(now, { actionId });
        const script = produce(fact, 'group_debate', [...ALL_ACTORS], true, now);
        if (script) gate.commit('group_debate', 'user-start_roundtable', now);
        return script;
      }
      case 'dsh_diagnose':
      case 'summarize_3':
      case 'open_app': {
        const fact = linked?.fact ?? makeUserFact(now, { actionId });
        const mode: StageMode = linked?.mode ?? 'solo_probe';
        const cast = linked?.cast ?? defaultCastForAction(actionId);
        const bluff = linked?.bluffAllowed ?? true;
        return produce(fact, mode, cast, bluff, now);
      }
      case 'feed_archive': {
        const text = msg.payload?.droppedText ?? linked?.fact.fields.droppedText ?? '';
        const fact = makeUserFact(now, { droppedText: text });
        return produce(fact, 'solo_probe', ['gemini', 'deepseek'], true, now, { drop: true });
      }
      case 'ack': {
        const fact = makeUserFact(now, { actionId: 'ack', actor: msg.actor });
        return produce(fact, 'solo_idle', [msg.actor ?? 'deepseek'], true, now);
      }
      default:
        log.warn('director: 未知 ACTION_CLICKED actionId，忽略', { actionId });
        return null;
    }
  }

  function defaultCastForAction(actionId: string): ActorId[] {
    if (actionId === 'dsh_diagnose') return ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'];
    if (actionId === 'summarize_3') return ['gemini', 'gpt'];
    if (actionId === 'open_app') return ['grok', 'gpt'];
    return ['deepseek'];
  }

  function handleTextDropped(msg: StageEventMessage, now: number): PlayScriptMessage | null {
    const text = msg.payload?.droppedText ?? '';
    const fact = makeUserFact(now, { droppedText: text });
    // 契约 5.3 模式 E：TEXT_DROPPED 走 gemini/deepseek swallow_gulp。
    return produce(fact, 'solo_probe', ['gemini', 'deepseek'], true, now, { drop: true });
  }

  function handleStageEvent(msg: StageEventMessage): PlayScriptMessage | null {
    const now = clock();
    if (!isStageEventMessage(msg)) {
      log.warn('director: 丢弃非法 StageEventMessage');
      return null;
    }

    switch (msg.event) {
      case 'PANIC_CLEAR': {
        const until = gate.startDnd(now);
        log.info('director: PANIC_CLEAR → 免打扰', { until });
        return null;
      }
      case 'SETTINGS_CHANGED': {
        const next = msg.payload?.settings;
        if (next && isStageSettings(next)) {
          applySettings(next);
        } else {
          log.warn('director: SETTINGS_CHANGED 缺少合法 settings，忽略');
        }
        return null;
      }
      case 'RESIDENT_CHANGED': {
        if (msg.actor && ACTOR_IDS.includes(msg.actor)) {
          resident = msg.actor;
          residentLocked = msg.payload?.locked === true;
        } else {
          log.warn('director: RESIDENT_CHANGED 缺少合法 actor，忽略');
        }
        return null;
      }
      case 'SCRIPT_DISMISSED':
        return null;
      // 诊断上报：不是交互，导演不管（server 那边已经落日志了）。
      case 'STAGE_DIAG':
        return null;
      case 'ACTOR_CLICKED':
        return handleActorClick(msg, now);
      case 'ACTION_CLICKED':
        return handleActionClick(msg, now);
      case 'TEXT_DROPPED':
        return handleTextDropped(msg, now);
      default:
        return null;
    }
  }

  // ───────────────────────── 设置/快照/重置 ─────────────────────────

  function applySettings(next: StageSettings): void {
    if (isStageSettings(next)) {
      settings = { ...next };
    } else {
      log.warn('director: 忽略非法 StageSettings');
    }
  }

  function getSettings(): StageSettings {
    return { ...settings };
  }

  function snapshot(): DirectorSnapshot {
    const g = gate.snapshot();
    return {
      now: clock(),
      settings: { ...settings },
      dndUntil: g.dndUntil,
      lastGroupDebateAt: g.lastGroupDebateAt,
      lastProbeAt: g.lastProbeAt,
      lastProbeByKindAt: { ...g.lastProbeByKindAt },
      lastScriptAt: stats.lastScriptAt,
      scriptsEmitted: stats.scriptsEmitted,
      droppedByCooldown: stats.droppedByCooldown,
      droppedByDnd: stats.droppedByDnd,
      redLineHits: stats.redLineHits,
      resident,
      residentLocked,
    };
  }

  function reset(): void {
    gate.reset();
    resident = 'deepseek';
    residentLocked = false;
    dedup.clear();
    pending.clear();
    stats.lastScriptAt = null;
    stats.scriptsEmitted = 0;
    stats.droppedByCooldown = 0;
    stats.droppedByDnd = 0;
    stats.redLineHits = 0;
  }

  return {
    handleFact,
    handleStageEvent,
    applySettings,
    getSettings,
    snapshot,
    reset,
  };
}
