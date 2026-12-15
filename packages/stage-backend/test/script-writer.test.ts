/**
 * script-writer 模板版测试：
 * 模板保真（字段填充/缺字段不编造）、真假滤镜与红线、词表/站位/快捷按钮、
 * silentMotionOnly、duo_silent、group_debate 时长、peek/handoff、LLM 生成器模板兜底。
 */

import { describe, expect, it } from 'vitest';
import {
  ACTOR_ACTIONS,
  ACTOR_IDS,
  DEFAULT_AUTO_DISMISS_MS,
  DEFAULT_SLOT_OF,
  DEFAULT_STAGE_SETTINGS,
  QUICK_ACTION_IDS,
  QUICK_ACTION_LABELS,
  isPlayScriptMessage,
  type ActorId,
  type StageMode,
  type StageSettings,
} from '@dsh-stage/protocol';
import { createLlmScriptWriter, createTemplateScriptWriter, type ScriptWriteInput } from '../src/script-writer';
import { appUnreadFact, criticalFact, errorFact, makeFact } from './fixtures/facts';

const writer = createTemplateScriptWriter();
const ALL: ActorId[] = [...ACTOR_IDS];

function baseInput(over: Partial<ScriptWriteInput> = {}): ScriptWriteInput {
  return {
    fact: makeFact(),
    mode: 'solo_probe',
    cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'],
    settings: { ...DEFAULT_STAGE_SETTINGS },
    bluffAllowed: true,
    scriptId: 'script-1',
    now: 1_000_000,
    ...over,
  };
}

function bubblesOf(s: ReturnType<typeof writer.write>): string {
  return s.timeline.map((b) => b.bubble ?? '').join('\n');
}

describe('script-writer 通用不变量', () => {
  const modes: Array<{ mode: StageMode; cast: ActorId[]; extra?: Partial<ScriptWriteInput> }> = [
    { mode: 'solo_idle', cast: ['claude', 'deepseek'], extra: { handoff: true } },
    { mode: 'solo_probe', cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'] },
    { mode: 'duo_silent', cast: ['claude', 'deepseek'] },
    { mode: 'subagent_huddle', cast: ['claude', 'gemini', 'gpt', 'deepseek'] },
    { mode: 'group_debate', cast: ALL },
  ];

  it.each(modes)('模式 $mode 产出合法剧本且 cast/timeline/action/slot 一致', ({ mode, cast, extra }) => {
    const fact = errorFact();
    const s = writer.write(baseInput({ fact, mode, cast, ...extra }));
    expect(isPlayScriptMessage(s)).toBe(true);
    const timelineActors = Array.from(new Set(s.timeline.map((b) => b.actor)));
    expect([...s.cast].sort()).toEqual([...timelineActors].sort());
    for (const b of s.timeline) {
      expect(ACTOR_ACTIONS[b.actor]).toContain(b.action);
      expect(b.slot).toBe(DEFAULT_SLOT_OF[b.actor]);
    }
    expect(s.contextRef).toBe(fact.id);
    expect(s.scriptId).toBe('script-1');
  });

  it('非 group_debate 默认 autoDismissMs=5500', () => {
    const s = writer.write(baseInput({ mode: 'solo_probe' }));
    expect(s.autoDismissMs).toBe(DEFAULT_AUTO_DISMISS_MS);
    expect(s.autoDismissMs).toBe(5500);
  });

  it('cast 子集时 timeline 只出现该子集角色', () => {
    const s = writer.write(baseInput({ mode: 'solo_probe', cast: ['gpt', 'gemini'] }));
    expect(s.cast.sort()).toEqual(['gemini', 'gpt'].sort());
    for (const b of s.timeline) expect(['gpt', 'gemini']).toContain(b.actor);
  });
});

describe('模板保真（只从 fields 填充，严禁编造）', () => {
  it('文件名/行号/测试数与 fact.fields 完全一致', () => {
    const fact = errorFact(); // Button.test.ts / 12 / 48 / 49
    const s = writer.write(baseInput({ fact, mode: 'solo_probe' }));
    const text = bubblesOf(s);
    expect(text).toContain('Button.test.ts');
    expect(text).toContain('第 12 行');
    expect(text).toContain('48');
    expect(text).toContain('49');
    // gpt 真话锚点原样报出测试数
    const gptBubble = s.timeline.find((b) => b.actor === 'gpt')?.bubble ?? '';
    expect(gptBubble).toContain('通过 48 项、共 49 项测试');
  });

  it('字段缺失时所有台词不出现任何阿拉伯数字或具体文件名', () => {
    const fact = makeFact({ fields: {} });
    const cases: Array<{ mode: StageMode; cast: ActorId[]; extra?: Partial<ScriptWriteInput> }> = [
      { mode: 'solo_idle', cast: ['claude', 'deepseek'], extra: { handoff: true } },
      { mode: 'solo_probe', cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'] },
      { mode: 'duo_silent', cast: ['claude', 'deepseek'] },
      { mode: 'subagent_huddle', cast: ['claude', 'gemini', 'gpt', 'deepseek'] },
      { mode: 'group_debate', cast: ALL },
    ];
    for (const c of cases) {
      const s = writer.write(baseInput({ fact, mode: c.mode, cast: c.cast, ...c.extra }));
      const text = bubblesOf(s);
      expect(text, `${c.mode} 不应含阿拉伯数字`).not.toMatch(/[0-9]/);
      expect(text, `${c.mode} 不应出现编造文件名`).not.toContain('Button');
      expect(text, `${c.mode} 不应出现编造的测试数`).not.toContain('48');
    }
  });

  it('只有文件名没有行号时，不出现行号数字', () => {
    const fact = makeFact({ fields: { file: 'only-file.ts' } });
    const s = writer.write(baseInput({ fact, mode: 'solo_probe' }));
    const text = bubblesOf(s);
    expect(text).toContain('only-file.ts');
    expect(text).not.toMatch(/第\s*\d+\s*行/);
  });

  it('未读条数来自 fields，缺失时不编造数字', () => {
    const withCount = writer.write(
      baseInput({ fact: appUnreadFact(3, '微信'), mode: 'solo_probe', cast: ['grok', 'gpt'] }),
    );
    expect(bubblesOf(withCount)).toContain('3 条未读');

    const noCount = writer.write(
      baseInput({ fact: makeFact({ kind: 'APP_UNREAD_CHANGED', source: 'app-watcher', fields: { appName: '微信' } }), mode: 'solo_probe', cast: ['grok', 'gpt'] }),
    );
    const text = bubblesOf(noCount);
    expect(text).not.toMatch(/[0-9]/);
  });
});

describe('真假滤镜与高危禁演红线', () => {
  it('bluffAllowed=false（critical）：无 isBluff、claude pray_shield、gpt clipboard_calm、priority high', () => {
    const fact = criticalFact();
    const s = writer.write(
      baseInput({ fact, bluffAllowed: false, mode: 'solo_probe', cast: ['claude', 'gpt', 'deepseek', 'grok'] }),
    );
    expect(s.priority).toBe('high');
    expect(s.timeline.some((b) => b.isBluff === true)).toBe(false);
    expect(s.timeline.some((b) => b.actor === 'claude' && b.action === 'pray_shield')).toBe(true);
    expect(s.timeline.some((b) => b.actor === 'gpt' && b.action === 'clipboard_calm')).toBe(true);
    // grok 也在，但不说假话
    const grok = s.timeline.filter((b) => b.actor === 'grok');
    expect(grok.length).toBeGreaterThan(0);
    expect(grok.every((b) => b.isBluff !== true)).toBe(true);
    // 红线台词仍引用真实字段
    expect(bubblesOf(s)).toContain('Button.test.ts');
  });

  it('同一事实 bluffAllowed=true：grok 可以造谣且 isBluff=true，假话挂钩真实文件名', () => {
    const fact = errorFact();
    const s = writer.write(baseInput({ fact, bluffAllowed: true, mode: 'solo_probe' }));
    const grokBeats = s.timeline.filter((b) => b.actor === 'grok');
    expect(grokBeats.length).toBeGreaterThan(0);
    const bluff = grokBeats.find((b) => b.isBluff === true);
    expect(bluff).toBeDefined();
    expect(bluff?.bubble).toContain('Button.test.ts');
    // 其余 5 位角色没有任何 isBluff
    for (const b of s.timeline) {
      if (b.actor !== 'grok') expect(b.isBluff).not.toBe(true);
    }
  });

  it('grok 假话挂钩真实模块名（无文件名时用 module）', () => {
    const fact = makeFact({ kind: 'CLUE_OR_ERROR', fields: { module: 'render-engine' } });
    const s = writer.write(baseInput({ fact, mode: 'solo_probe', cast: ['grok'] }));
    const bluff = s.timeline.find((b) => b.actor === 'grok' && b.isBluff === true);
    expect(bluff?.bubble).toContain('render-engine');
  });

  it('不产出 bluff_smirk 微表情动作（词表中不存在该 action）', () => {
    expect(ACTOR_ACTIONS.grok).not.toContain('bluff_smirk');
    const s = writer.write(baseInput({ mode: 'group_debate', cast: ALL }));
    for (const b of s.timeline) expect(b.action).not.toBe('bluff_smirk');
  });
});

describe('模式行为', () => {
  it('silentMotionOnly=true：所有拍子都不带 bubble，动作照常', () => {
    const settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS, silentMotionOnly: true };
    const cases: Array<{ mode: StageMode; cast: ActorId[]; extra?: Partial<ScriptWriteInput> }> = [
      { mode: 'group_debate', cast: ALL },
      { mode: 'solo_probe', cast: ['deepseek', 'grok', 'qwen', 'gpt', 'gemini'] },
      { mode: 'subagent_huddle', cast: ['claude', 'gemini', 'gpt', 'deepseek'] },
      { mode: 'solo_idle', cast: ['claude', 'deepseek'], extra: { handoff: true } },
    ];
    for (const c of cases) {
      const s = writer.write(baseInput({ settings, mode: c.mode, cast: c.cast, ...c.extra }));
      expect(s.timeline.length).toBeGreaterThan(0);
      for (const b of s.timeline) expect(b.bubble, `${c.mode} 不应有 bubble`).toBeUndefined();
    }
  });

  it('duo_silent：零气泡、priority low、cast 与 timeline 一致', () => {
    const s = writer.write(baseInput({ mode: 'duo_silent', cast: ['claude', 'deepseek'] }));
    expect(s.priority).toBe('low');
    expect(s.timeline.length).toBe(2);
    for (const b of s.timeline) expect(b.bubble).toBeUndefined();
    expect(s.cast.sort()).toEqual(['claude', 'deepseek'].sort());
  });

  it('group_debate：全员 6 人、整场 12–15 秒、autoDismiss=整场时长', () => {
    const s = writer.write(baseInput({ mode: 'group_debate', cast: ALL }));
    expect(s.cast.length).toBe(6);
    for (const a of ACTOR_IDS) expect(s.timeline.some((b) => b.actor === a)).toBe(true);
    const total = Math.max(...s.timeline.map((b) => b.atMs + b.durationMs));
    expect(total).toBeGreaterThanOrEqual(12_000);
    expect(total).toBeLessThanOrEqual(15_000);
    expect(s.autoDismissMs).toBe(total);
    expect(s.autoDismissMs).toBeGreaterThanOrEqual(12_000);
  });

  it('solo_probe peekOnly：单拍 peek 且无气泡', () => {
    const s = writer.write(baseInput({ mode: 'solo_probe', cast: ['deepseek'], peekOnly: true }));
    expect(s.timeline).toHaveLength(1);
    expect(s.timeline[0].action).toBe('peek');
    expect(s.timeline[0].actor).toBe('deepseek');
    expect(s.timeline[0].bubble).toBeUndefined();
  });

  it('solo_idle 显式换班：claude highfive + deepseek wave_bye', () => {
    const s = writer.write(baseInput({ mode: 'solo_idle', cast: ['claude', 'deepseek'], handoff: true }));
    expect(s.timeline.some((b) => b.actor === 'claude' && b.action === 'highfive')).toBe(true);
    expect(s.timeline.some((b) => b.actor === 'deepseek' && b.action === 'wave_bye')).toBe(true);
  });

  it('普通空闲随机到 claude/deepseek 时不重复固定换班剧本', () => {
    const s = writer.write(baseInput({ mode: 'solo_idle', cast: ['claude', 'deepseek'] }));
    expect(s.timeline.some((b) => b.action === 'highfive' || b.action === 'wave_bye')).toBe(false);
    expect(s.timeline.some((b) => b.bubble?.includes('换班啦'))).toBe(false);
  });

  it('TEXT_DROPPED：gemini/deepseek swallow_gulp 且带 feed_archive 按钮', () => {
    const fact = makeFact({ kind: 'USER_INTERACTION', source: 'user', fields: { droppedText: '一段拖进来的文字' } });
    const s = writer.write(baseInput({ fact, mode: 'solo_probe', cast: ['gemini', 'deepseek'], drop: true }));
    expect(s.timeline.some((b) => b.actor === 'gemini' && b.action === 'swallow_gulp')).toBe(true);
    expect(s.timeline.some((b) => b.actor === 'deepseek' && b.action === 'swallow_gulp')).toBe(true);
    expect(s.quickActions?.some((q) => q.id === 'feed_archive')).toBe(true);
  });
});

describe('quickActions 词表', () => {
  it('错误事实给 dsh_diagnose，标签与常量一致', () => {
    const s = writer.write(baseInput({ fact: errorFact(), mode: 'solo_probe' }));
    const qa = s.quickActions ?? [];
    expect(qa.length).toBeGreaterThan(0);
    for (const q of qa) {
      expect(QUICK_ACTION_IDS).toContain(q.id);
      expect(q.label).toBe(QUICK_ACTION_LABELS[q.id as keyof typeof QUICK_ACTION_LABELS]);
    }
    expect(qa.some((q) => q.id === 'dsh_diagnose')).toBe(true);
  });

  it('长文给 summarize_3；未读给 open_app；拖拽给 feed_archive', () => {
    const long = writer.write(
      baseInput({ fact: makeFact({ kind: 'CLIPBOARD_LONG_CONTENT', fields: { charCount: 1200 } }), mode: 'solo_probe', cast: ['gemini', 'gpt'] }),
    );
    expect(long.quickActions?.some((q) => q.id === 'summarize_3')).toBe(true);

    const app = writer.write(baseInput({ fact: appUnreadFact(2), mode: 'solo_probe', cast: ['grok', 'gpt'] }));
    expect(app.quickActions?.some((q) => q.id === 'open_app')).toBe(true);

    const drop = writer.write(
      baseInput({ fact: makeFact({ kind: 'USER_INTERACTION', fields: {} }), mode: 'solo_probe', cast: ['gemini', 'deepseek'], drop: true }),
    );
    expect(drop.quickActions?.some((q) => q.id === 'feed_archive')).toBe(true);
  });
});

describe('LLM 版编剧（第三轮已实现，不再是抛错 stub）', () => {
  function silentLog() {
    const noop = (): void => {};
    return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLog() } as never;
  }

  it('createLlmScriptWriter 返回带异步 generate 的生成器；off 模式下走模板兜底产出合法剧本', async () => {
    const { createLlmRouter, resolveLlmConfig } = await import('../src/llm-client');
    const router = createLlmRouter({
      config: resolveLlmConfig({ cli: { mode: 'off' }, env: {} }),
      log: silentLog(),
    });
    const generator = createLlmScriptWriter({ router, writer, log: silentLog() });
    expect(typeof generator.generate).toBe('function');

    const script = await generator.generate({
      now: 1_000_000,
      resident: 'claude',
      settings: { ...DEFAULT_STAGE_SETTINGS },
      history: [],
    });
    expect(script).not.toBeNull();
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(script?.timeline.length).toBeGreaterThan(0);
  });
});
