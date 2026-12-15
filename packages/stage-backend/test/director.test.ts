/**
 * director.ts 测试：假时钟驱动冷却/DND/去重，覆盖选角、红线、事件处理、设置、快照。
 * 不依赖 settings/server/sensors 等兄弟模块（它们仍是 stub）。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STAGE_SETTINGS,
  type StageEventMessage,
  type StageSettings,
} from '@dsh-stage/protocol';
import { setupDirector } from './fixtures/director';
import {
  appUnreadFact,
  clipboardErrorFact,
  criticalFact,
  errorFact,
  makeFact,
  subagentFact,
  windowFact,
} from './fixtures/facts';
import { MIN } from './fixtures/clock';

function stageEvent(event: StageEventMessage['event'], extra: Partial<StageEventMessage> = {}): StageEventMessage {
  return { type: 'STAGE_EVENT', event, ...extra };
}

function dilemmaFact() {
  return makeFact({
    source: 'clipboard',
    kind: 'CLIPBOARD_DECISION_DILEMMA',
    fields: { dilemma: ['方案甲', '方案乙'] },
  });
}

describe('director 冷却集成', () => {
  it('group_debate：90 分钟内第二次被拦，90 分钟后放行', () => {
    const { director, clock } = setupDirector();
    const f = dilemmaFact();

    const first = director.handleFact(f);
    expect(first).not.toBeNull();
    expect(first?.mode).toBe('group_debate');
    expect(first?.cast).toHaveLength(6);

    expect(director.handleFact(dilemmaFact())).toBeNull();
    expect(director.snapshot().droppedByCooldown).toBe(1);

    clock.advance(90 * MIN);
    expect(director.handleFact(dilemmaFact())).not.toBeNull();
  });

  it('probe：全局 20 分钟 + 同类 45 分钟（剪贴板报错先 peek）', () => {
    const { director, clock } = setupDirector();

    const peek = director.handleFact(clipboardErrorFact());
    expect(peek).not.toBeNull();
    expect(peek?.mode).toBe('solo_probe');
    expect(peek?.timeline).toHaveLength(1);
    expect(peek?.timeline[0].action).toBe('peek');
    expect(peek?.timeline[0].bubble).toBeUndefined();

    // 10 分钟：全局冷却拦
    clock.advance(10 * MIN);
    expect(director.handleFact(clipboardErrorFact())).toBeNull();

    // 20 分钟：全局已过，同类 45 分钟未到，仍拦
    clock.advance(10 * MIN);
    expect(director.handleFact(clipboardErrorFact())).toBeNull();

    // 45 分钟：放行
    clock.advance(25 * MIN);
    expect(director.handleFact(clipboardErrorFact())).not.toBeNull();
  });

  it('probe 全局冷却跨事件类型生效（报错后 19 分钟长文也被拦）', () => {
    const { director, clock } = setupDirector();
    expect(director.handleFact(clipboardErrorFact())).not.toBeNull();
    clock.advance(19 * MIN);
    const long = makeFact({ source: 'clipboard', kind: 'CLIPBOARD_LONG_CONTENT', fields: { charCount: 500 } });
    expect(director.handleFact(long)).toBeNull();
  });

  it('chatter=quiet 时导演层冷却倍率生效（90→180 分钟）', () => {
    const { director, clock } = setupDirector({ level: 'quiet' });
    director.handleFact(dilemmaFact());
    clock.advance(100 * MIN);
    expect(director.handleFact(dilemmaFact())).toBeNull();
    clock.advance(80 * MIN); // 累计 180 分钟
    expect(director.handleFact(dilemmaFact())).not.toBeNull();
  });
});

describe('director 免打扰', () => {
  it('PANIC_CLEAR 进入 60 分钟 DND 并返回 null，期间事实全拦，60 分钟后恢复', () => {
    const { director, clock } = setupDirector();

    expect(director.handleStageEvent(stageEvent('PANIC_CLEAR'))).toBeNull();
    expect(director.snapshot().dndUntil).toBe(clock.now() + 60 * MIN);

    expect(director.handleFact(dilemmaFact())).toBeNull();
    expect(director.handleFact(clipboardErrorFact())).toBeNull();
    expect(director.snapshot().droppedByDnd).toBe(2);

    clock.advance(60 * MIN);
    expect(director.handleFact(dilemmaFact())).not.toBeNull();
  });

  it('DND 期间连 critical 红线事实也被拦（DND 优先级最高）', () => {
    const { director } = setupDirector();
    director.handleStageEvent(stageEvent('PANIC_CLEAR'));
    expect(director.handleFact(criticalFact())).toBeNull();
    expect(director.snapshot().droppedByDnd).toBe(1);
  });
});

describe('director 用户主动交互不受冷却限制', () => {
  it('group 冷却中手动开圆桌仍出剧本；点击/拖拽均有回应', () => {
    const { director } = setupDirector();
    director.handleFact(dilemmaFact()); // 提交 group 冷却

    const manual = director.handleStageEvent(stageEvent('ACTION_CLICKED', { actionId: 'start_roundtable' }));
    expect(manual).not.toBeNull();
    expect(manual?.mode).toBe('group_debate');

    const click = director.handleStageEvent(stageEvent('ACTOR_CLICKED', { actor: 'grok' }));
    expect(click).not.toBeNull();
    expect(click?.timeline.some((b) => b.actor === 'grok')).toBe(true);

    const drop = director.handleStageEvent(
      stageEvent('TEXT_DROPPED', { payload: { droppedText: '一段拖进来的文字' } }),
    );
    expect(drop).not.toBeNull();
    expect(drop?.timeline.some((b) => b.actor === 'gemini' && b.action === 'swallow_gulp')).toBe(true);
    expect(drop?.timeline.some((b) => b.actor === 'deepseek' && b.action === 'swallow_gulp')).toBe(true);
  });

  it('SCRIPT_DISMISSED 与未知 action 返回 null', () => {
    const { director } = setupDirector();
    expect(director.handleStageEvent(stageEvent('SCRIPT_DISMISSED'))).toBeNull();
    expect(director.handleStageEvent(stageEvent('ACTION_CLICKED', { actionId: 'not_exist' }))).toBeNull();
  });

  it('点击 peek 剧本可展开完整气泡（含 grok 造谣）', () => {
    const { director } = setupDirector();
    const peek = director.handleFact(clipboardErrorFact());
    expect(peek?.timeline).toHaveLength(1);

    const expanded = director.handleStageEvent(
      stageEvent('ACTOR_CLICKED', { scriptId: peek!.scriptId, actor: 'deepseek' }),
    );
    expect(expanded).not.toBeNull();
    expect(expanded!.timeline.length).toBeGreaterThan(1);
    expect(expanded!.timeline.some((b) => b.actor === 'grok' && b.isBluff === true)).toBe(true);
  });
});

describe('director 高危禁演红线', () => {
  it('critical 事实：无 isBluff、claude pray_shield、gpt clipboard_calm、priority high', () => {
    const { director } = setupDirector();
    const fact = criticalFact();
    const s = director.handleFact(fact);

    expect(s).not.toBeNull();
    expect(s?.priority).toBe('high');
    expect(s?.timeline.some((b) => b.isBluff === true)).toBe(false);
    expect(s?.timeline.some((b) => b.actor === 'claude' && b.action === 'pray_shield')).toBe(true);
    expect(s?.timeline.some((b) => b.actor === 'gpt' && b.action === 'clipboard_calm')).toBe(true);
    expect(s?.contextRef).toBe(fact.id);
    expect(director.snapshot().redLineHits).toBe(1);
  });

  it('同一事实去掉 critical 后 grok 可以造谣', () => {
    const { director } = setupDirector();
    const s = director.handleFact(errorFact());
    expect(s).not.toBeNull();
    expect(s?.timeline.some((b) => b.actor === 'grok' && b.isBluff === true)).toBe(true);
  });

  it('剪贴板 critical 同样走红线（直接展开，不 peek）', () => {
    const { director } = setupDirector();
    const s = director.handleFact(clipboardErrorFact({ hazard: 'critical' }));
    expect(s).not.toBeNull();
    expect(s?.priority).toBe('high');
    expect(s?.timeline.some((b) => b.isBluff === true)).toBe(false);
    expect(s?.timeline.some((b) => b.actor === 'claude' && b.action === 'pray_shield')).toBe(true);
    expect(s?.timeline.some((b) => b.actor === 'gpt' && b.action === 'clipboard_calm')).toBe(true);
  });
});

describe('director 设置与事件', () => {
  it('SETTINGS_CHANGED 更新设置但不产出剧本；非法设置被忽略', () => {
    const { director } = setupDirector();
    const next: StageSettings = { ...DEFAULT_STAGE_SETTINGS, silentMotionOnly: true };
    expect(director.handleStageEvent(stageEvent('SETTINGS_CHANGED', { payload: { settings: next } }))).toBeNull();
    expect(director.getSettings().silentMotionOnly).toBe(true);

    const bad = { ...next, chatterLevel: 'nonsense' } as unknown as StageSettings;
    director.handleStageEvent(stageEvent('SETTINGS_CHANGED', { payload: { settings: bad } }));
    expect(director.getSettings().chatterLevel).toBe('balanced');
  });

  it('silentMotionOnly 生效后事实剧本全部无 bubble', () => {
    const { director } = setupDirector();
    director.applySettings({ ...DEFAULT_STAGE_SETTINGS, silentMotionOnly: true });
    const s = director.handleFact(errorFact());
    expect(s).not.toBeNull();
    expect(s!.timeline.every((b) => b.bubble === undefined)).toBe(true);
  });
});

describe('director 模式 A 窗口换班', () => {
  it('writing/coding → claude 换班；其余 → deepseek；换班剧本含 highfive/wave_bye', () => {
    const { director, clock } = setupDirector();

    const writing = director.handleFact(windowFact('writing'));
    expect(writing).not.toBeNull();
    expect(writing?.mode).toBe('solo_idle');
    expect(writing?.nextResident).toBe('claude');
    expect(writing?.timeline.some((b) => b.actor === 'claude' && b.action === 'highfive')).toBe(true);
    expect(writing?.timeline.some((b) => b.actor === 'deepseek' && b.action === 'wave_bye')).toBe(true);
    expect(director.snapshot().resident).toBe('claude');

    // 同场景重复：常驻未变，不重复演出
    clock.advance(5 * MIN);
    expect(director.handleFact(windowFact('writing'))).toBeNull();

    // 切回 desktop：换班回 deepseek
    const desktop = director.handleFact(windowFact('desktop'));
    expect(desktop).not.toBeNull();
    expect(director.snapshot().resident).toBe('deepseek');
    expect(desktop?.timeline.some((b) => b.actor === 'claude' && b.action === 'highfive')).toBe(true);
  });

  it('coding 也切 claude；browser 保持 deepseek（新导演实例）', () => {
    const d1 = setupDirector().director;
    d1.handleFact(windowFact('coding'));
    expect(d1.snapshot().resident).toBe('claude');

    const d2 = setupDirector().director;
    d2.handleFact(windowFact('browser'));
    expect(d2.snapshot().resident).toBe('deepseek');
  });

  it('长时间无输入（idleMinutes>=45）走 duo_silent 零气泡低优先级', () => {
    const { director } = setupDirector();
    const s = director.handleFact(windowFact('desktop', { idleMinutes: 45 }));
    expect(s).not.toBeNull();
    expect(s?.mode).toBe('duo_silent');
    expect(s?.priority).toBe('low');
    expect(s!.timeline.every((b) => b.bubble === undefined)).toBe(true);
  });

  it('前端手动锁定 qwen 后，窗口换班不覆盖且自动任务剧本补 qwen 上场', () => {
    const { director } = setupDirector();

    const event = director.handleStageEvent(
      stageEvent('RESIDENT_CHANGED', { actor: 'qwen', payload: { locked: true } }),
    );
    expect(event).toBeNull();
    expect(director.snapshot()).toMatchObject({ resident: 'qwen', residentLocked: true });

    // 即使前台切到 coding，也不再生成 claude/deepseek 换班。
    expect(director.handleFact(windowFact('coding'))).toBeNull();
    expect(director.snapshot().resident).toBe('qwen');

    const task = makeFact({
      source: 'dsh',
      kind: 'TASK_COMPLETED',
      fields: { module: 'resident-lock-test' },
    });
    const script = director.handleFact(task);
    expect(script).not.toBeNull();
    expect(script?.cast).toEqual(['qwen', 'claude']);
    expect(script?.timeline.some((b) => b.actor === 'qwen')).toBe(true);
  });

  it('未锁定的前端状态同步只改 resident，不关闭窗口自动换班', () => {
    const { director } = setupDirector();
    director.handleStageEvent(
      stageEvent('RESIDENT_CHANGED', { actor: 'qwen', payload: { locked: false } }),
    );
    expect(director.snapshot().residentLocked).toBe(false);

    const writing = director.handleFact(windowFact('writing'));
    expect(writing).not.toBeNull();
    expect(writing?.nextResident).toBe('claude');
    expect(director.snapshot()).toMatchObject({ resident: 'claude', residentLocked: false });
  });
});

describe('director 模式 C 子代理围观与 60s 去重', () => {
  it('subagent 事实 → subagent_huddle，cast 含主角色+gemini+gpt+deepseek', () => {
    const { director, clock } = setupDirector();
    const s = director.handleFact(subagentFact());
    expect(s).not.toBeNull();
    expect(s?.mode).toBe('subagent_huddle');
    expect(s?.cast.sort()).toEqual(['claude', 'deepseek', 'gemini', 'gpt'].sort());
    // cast 与 timeline 一致
    const actors = Array.from(new Set(s!.timeline.map((b) => b.actor))).sort();
    expect(actors).toEqual([...s!.cast].sort());

    // 60 秒内相同子代理事实去重
    expect(director.handleFact(subagentFact())).toBeNull();
    expect(director.snapshot().droppedByCooldown).toBe(1);

    clock.advance(61_000);
    expect(director.handleFact(subagentFact())).not.toBeNull();
  });

  it('source=demo 但 fields.agentRole=subagent 的模拟事实同样进围观（按字段触发，不看 source）', () => {
    const { director } = setupDirector();
    const s = director.handleFact(subagentFact({ source: 'demo' }));
    expect(s).not.toBeNull();
    expect(s?.mode).toBe('subagent_huddle');
    expect(s?.cast.sort()).toEqual(['claude', 'deepseek', 'gemini', 'gpt'].sort());
  });
});

describe('director 外部软件提醒', () => {
  it('APP_UNREAD_CHANGED 先 peek，点击展开 grok 造谣 + gpt 真实条数 + open_app', () => {
    const { director } = setupDirector();
    const peek = director.handleFact(appUnreadFact(5, '微信'));
    expect(peek?.timeline[0].action).toBe('peek');

    const expanded = director.handleStageEvent(
      stageEvent('ACTOR_CLICKED', { scriptId: peek!.scriptId, actor: 'grok' }),
    );
    expect(expanded).not.toBeNull();
    expect(expanded!.timeline.some((b) => b.actor === 'grok' && b.isBluff === true)).toBe(true);
    const gpt = expanded!.timeline.find((b) => b.actor === 'gpt')?.bubble ?? '';
    expect(gpt).toContain('5 条未读');
    expect(expanded!.quickActions?.some((q) => q.id === 'open_app')).toBe(true);
  });
});

describe('director 总线与快照', () => {
  it('导演只返回剧本，绝不自己 emitScript', () => {
    const { director, bus } = setupDirector();
    const spy = vi.spyOn(bus, 'emitScript');
    director.handleFact(errorFact());
    director.handleFact(dilemmaFact());
    director.handleStageEvent(stageEvent('ACTION_CLICKED', { actionId: 'start_roundtable' }));
    expect(spy).not.toHaveBeenCalled();
  });

  it('snapshot 统计与 reset 清空冷却/统计/常驻', () => {
    const { director } = setupDirector();
    director.handleFact(dilemmaFact());
    director.handleStageEvent(stageEvent('PANIC_CLEAR'));

    const snap = director.snapshot();
    expect(snap.scriptsEmitted).toBe(1);
    expect(snap.dndUntil).toBeGreaterThan(0);
    expect(snap.lastGroupDebateAt).not.toBeNull();

    director.reset();
    const after = director.snapshot();
    expect(after.scriptsEmitted).toBe(0);
    expect(after.dndUntil).toBe(0);
    expect(after.lastGroupDebateAt).toBeNull();
    expect(after.resident).toBe('deepseek');
    expect(director.handleFact(dilemmaFact())).not.toBeNull();
  });

  it('非法 FactEvent / StageEvent 不抛错并返回 null', () => {
    const { director } = setupDirector();
    expect(director.handleFact({ id: 'x' } as never)).toBeNull();
    expect(director.handleStageEvent({ type: 'STAGE_EVENT', event: 'WHAT' } as never)).toBeNull();
  });
});
