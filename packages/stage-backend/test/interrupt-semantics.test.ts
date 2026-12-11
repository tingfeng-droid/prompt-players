/**
 * 打断语义测试（第二轮新增，ROUND2-CONTRACT §4.4）：
 *
 * 优先级 → preempt / 每拍 interruptible 的映射：
 * - high（高危红线，bluffAllowed=false）：preempt='replace'，且每拍 interruptible=false；
 * - normal（solo_probe / group_debate 等主动编排）：preempt='replace'，拍子 interruptible 缺省；
 * - low（duo_silent / solo_idle / subagent_huddle 等被动编排）：preempt='queue'，拍子缺省。
 *
 * 同时在导演层（真实 director + 假时钟）验证 mode 选择后映射一致，
 * 并确认新增字段不改变既有剧本内容（cast / 台词 / 站位 / 时长由既有 100 用例覆盖，
 * 这里只做关键字段回归）。
 */

import { describe, expect, it } from 'vitest';
import {
  ACTOR_IDS,
  DEFAULT_STAGE_SETTINGS,
  type ActorId,
  type StageMode,
} from '@dsh-stage/protocol';
import { createTemplateScriptWriter, type ScriptWriteInput } from '../src/script-writer';
import { setupDirector } from './fixtures/director';
import {
  clipboardErrorFact,
  criticalFact,
  makeFact,
  subagentFact,
  windowFact,
} from './fixtures/facts';

const writer = createTemplateScriptWriter();
const ALL: ActorId[] = [...ACTOR_IDS];

function baseInput(over: Partial<ScriptWriteInput> = {}): ScriptWriteInput {
  return {
    fact: makeFact(),
    mode: 'solo_probe',
    cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'],
    settings: { ...DEFAULT_STAGE_SETTINGS },
    bluffAllowed: true,
    scriptId: 'script-sem',
    now: 1_000_000,
    ...over,
  };
}

describe('script-writer 打断语义映射', () => {
  it('high 高危红线：preempt=replace 且每一拍 interruptible=false', () => {
    const s = writer.write(
      baseInput({ fact: criticalFact(), mode: 'solo_probe', bluffAllowed: false }),
    );
    expect(s.priority).toBe('high');
    expect(s.preempt).toBe('replace');
    expect(s.timeline.length).toBeGreaterThan(0);
    expect(s.timeline.every((b) => b.interruptible === false)).toBe(true);
  });

  it('normal 主动编排：preempt=replace，拍子 interruptible 缺省（不写 false）', () => {
    const cases: Array<{ mode: StageMode; cast: ActorId[] }> = [
      { mode: 'solo_probe', cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'] },
      { mode: 'group_debate', cast: ALL },
    ];
    for (const c of cases) {
      const s = writer.write(baseInput({ mode: c.mode, cast: c.cast }));
      expect(s.priority, c.mode).toBe('normal');
      expect(s.preempt, c.mode).toBe('replace');
      expect(
        s.timeline.every((b) => b.interruptible === undefined),
        `${c.mode} 拍子不应显式写 interruptible`,
      ).toBe(true);
    }
  });

  it('low 被动编排：duo_silent / solo_idle / subagent_huddle 均 preempt=queue，拍子缺省', () => {
    const cases: Array<{ mode: StageMode; cast: ActorId[]; extra?: Partial<ScriptWriteInput> }> = [
      { mode: 'duo_silent', cast: ['claude', 'deepseek'] },
      { mode: 'solo_idle', cast: ['claude', 'deepseek'], extra: { handoff: true } },
      { mode: 'subagent_huddle', cast: ['claude', 'gemini', 'gpt', 'deepseek'] },
    ];
    for (const c of cases) {
      const s = writer.write(baseInput({ mode: c.mode, cast: c.cast, ...c.extra }));
      expect(s.priority, c.mode).toBe('low');
      expect(s.preempt, c.mode).toBe('queue');
      expect(
        s.timeline.every((b) => b.interruptible === undefined),
        `${c.mode} 排队剧本拍子应缺省 interruptible`,
      ).toBe(true);
    }
  });

  it('high 剧本即使 mode 是被动模式，红线优先级仍最高（replace + 全拍不可打断）', () => {
    // 红线判定优先于模式分类：bluffAllowed=false 时不得落入 low/queue。
    const s = writer.write(
      baseInput({ fact: criticalFact(), mode: 'duo_silent', cast: ['claude', 'deepseek'], bluffAllowed: false }),
    );
    expect(s.priority).toBe('high');
    expect(s.preempt).toBe('replace');
    expect(s.timeline.every((b) => b.interruptible === false)).toBe(true);
  });
});

describe('director 层打断语义端到端', () => {
  it('critical 红线事实经导演产出 high/replace/全拍不可打断', () => {
    const { director } = setupDirector();
    const s = director.handleFact(criticalFact());
    expect(s).not.toBeNull();
    expect(s?.priority).toBe('high');
    expect(s?.preempt).toBe('replace');
    expect(s?.timeline.every((b) => b.interruptible === false)).toBe(true);
  });

  it('窗口换班 solo_idle 经导演产出 low/queue', () => {
    const { director } = setupDirector();
    const s = director.handleFact(windowFact('writing'));
    expect(s?.mode).toBe('solo_idle');
    expect(s?.priority).toBe('low');
    expect(s?.preempt).toBe('queue');
    expect(s?.timeline.every((b) => b.interruptible === undefined)).toBe(true);
  });

  it('长时间空闲 duo_silent 经导演产出 low/queue', () => {
    const { director } = setupDirector();
    const s = director.handleFact(windowFact('desktop', { idleMinutes: 45 }));
    expect(s?.mode).toBe('duo_silent');
    expect(s?.priority).toBe('low');
    expect(s?.preempt).toBe('queue');
  });

  it('子代理围观 subagent_huddle 经导演产出 low/queue', () => {
    const { director } = setupDirector();
    const s = director.handleFact(subagentFact());
    expect(s?.mode).toBe('subagent_huddle');
    expect(s?.priority).toBe('low');
    expect(s?.preempt).toBe('queue');
  });

  it('剪贴板报错 probe 经导演产出 normal/replace（peek 一拍可被打断）', () => {
    const { director } = setupDirector();
    const s = director.handleFact(clipboardErrorFact());
    expect(s?.mode).toBe('solo_probe');
    expect(s?.priority).toBe('normal');
    expect(s?.preempt).toBe('replace');
    expect(s?.timeline.every((b) => b.interruptible === undefined)).toBe(true);
  });

  it('对比纠结 group_debate 经导演产出 normal/replace', () => {
    const { director } = setupDirector();
    const dilemma = makeFact({
      source: 'clipboard',
      kind: 'CLIPBOARD_DECISION_DILEMMA',
      fields: { dilemma: ['方案甲', '方案乙'] },
    });
    const s = director.handleFact(dilemma);
    expect(s?.mode).toBe('group_debate');
    expect(s?.priority).toBe('normal');
    expect(s?.preempt).toBe('replace');
  });
});
