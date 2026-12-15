/**
 * assets.test.ts — 按资产交付状态改写剧本（纯函数）。
 *
 * 对应一个实际发生过的显示缺陷（2026-12-13 真机实测）：
 * 六人同台的剧本里只有 claude/deepseek 交付了 glb，另外四个加载失败 →
 * 画成灰色占位胶囊，台上是「2 个真人 + 4 个灰胶囊」，
 * 而那四个角色的**台词整个消失**（applyBeat 找不到 view 就返回）。
 */

import { describe, expect, it } from 'vitest';
import type { PlayScriptMessage } from '@dsh-stage/protocol';
import { rewriteScriptForAssets } from '../src/player/assets';

const DELIVERED = new Set(['claude', 'deepseek']);
const available = (a: string) => DELIVERED.has(a);

function script(overrides: Partial<PlayScriptMessage> = {}): PlayScriptMessage {
  return {
    type: 'PLAY_SCRIPT',
    scriptId: 's1',
    mode: 'group_debate',
    priority: 'normal',
    // ⚠️ cast 必须等于时间轴里出现的 actor 集合（协议 PROTO��OL §5.4 的约定），
    // 所以这里把 gemini 也列进去 —— 它在时间轴里出现过。
    cast: ['claude', 'gpt', 'deepseek', 'gemini'],
    timeline: [
      { atMs: 0, actor: 'claude', action: 'tea_sip', bubble: '我先说', slot: 1 },
      { atMs: 500, actor: 'gpt', action: 'clipboard_calm', bubble: '我看板子', slot: 2 },
      { atMs: 1000, actor: 'deepseek', action: 'rice_alert', bubble: '我扒饭', slot: 3 },
      { atMs: 1500, actor: 'gemini', action: 'tail_wag_cheer', bubble: '我摇尾巴', slot: 4 },
    ],
    ...overrides,
  } as PlayScriptMessage;
}

describe('按资产交付状态改写剧本', () => {
  it('全部角色可用时原样返回（同一个对象引用）', () => {
    const s = script({
      cast: ['claude', 'deepseek'],
      timeline: [
        { atMs: 0, actor: 'claude', action: 'tea_sip', bubble: '我先说', slot: 1 },
        { atMs: 500, actor: 'deepseek', action: 'rice_alert', bubble: '我扒饭', slot: 2 },
      ],
    } as Partial<PlayScriptMessage>);
    const out = rewriteScriptForAssets(s, available);
    expect(out).toBe(s);
  });

  it('未交付角色的台词不会消失（转交给在场角色）', () => {
    const s = script();
    const out = rewriteScriptForAssets(s, available);
    const bubbles = out.timeline.map((b) => b.bubble);
    // 原剧本四句台词，改写后一句都不能少
    expect(bubbles.filter((b) => (b ?? '').length > 0)).toHaveLength(4);
    expect(bubbles).toContain('我看板子');
    expect(bubbles).toContain('我摇尾巴');
  });

  it('改写后台上只剩可用角色', () => {
    const s = script();
    const out = rewriteScriptForAssets(s, available);
    for (const beat of out.timeline) {
      expect(available(beat.actor)).toBe(true);
    }
    expect(new Set(out.cast)).toEqual(new Set(['claude', 'deepseek']));
  });

  it('未交付角色的动作换成承接角色的已登记动作', () => {
    const s = script();
    const out = rewriteScriptForAssets(s, available);
    // gpt 的 clipboard_calm 不能原样转给 claude/deepseek（他们没这个帧）
    const geminiBeat = out.timeline.find((b) => b.bubble === '我摇尾巴');
    expect(geminiBeat).toBeTruthy();
    expect(geminiBeat?.actor).not.toBe('gemini');
  });

  it('承接者优先演与原动作语义相近的动作（不是固定第一个）', () => {
    // tail_wag_cheer（活泼类）转给 claude ⇒ claude 清单里的 wave_bye/tea_sip…
    // 应挑同族的活泼动作，而不是清单里的第一个。
    const s: PlayScriptMessage = {
      type: 'PLAY_SCRIPT',
      scriptId: 's2',
      mode: 'duo_silent',
      priority: 'normal',
      cast: ['claude', 'gemini'],
      timeline: [
        { atMs: 0, actor: 'gemini', action: 'tail_wag_cheer', bubble: '摇尾巴', slot: 1 },
      ],
    } as unknown as PlayScriptMessage;
    const listOf = (a: string): readonly string[] =>
      a === 'claude'
        ? ['idle_saint', 'pray_shield', 'tea_sip', 'highfive', 'wave_bye', 'peek', 'retreat']
        : ['idle_excited', 'tail_wag_cheer', 'swallow_gulp'];
    const out = rewriteScriptForAssets(s, available, listOf);
    const beat = out.timeline[0];
    expect(beat.actor).toBe('claude');
    // wave_bye 与 tail_wag_cheer 同属"活泼"族
    expect(['wave_bye', 'highfive']).toContain(beat.action);
  });

  it('找不到同族动作时退回承接者的招牌动作', () => {
    const s: PlayScriptMessage = {
      type: 'PLAY_SCRIPT',
      scriptId: 's3',
      mode: 'duo_silent',
      priority: 'normal',
      cast: ['claude', 'gpt'],
      timeline: [{ atMs: 0, actor: 'gpt', action: 'clipboard_calm', bubble: '看板子', slot: 1 }],
    } as unknown as PlayScriptMessage;
    const listOf = (a: string): readonly string[] =>
      a === 'claude' ? ['idle_saint', 'tea_sip'] : ['idle_clipboard', 'clipboard_calm'];
    const out = rewriteScriptForAssets(s, available, listOf);
    expect(out.timeline[0].actor).toBe('claude');
    expect(out.timeline[0].action).toBe('tea_sip');
  });

  it('拍数与时间轴节奏不变（只换人，不改时间）', () => {
    const s = script();
    const out = rewriteScriptForAssets(s, available);
    expect(out.timeline).toHaveLength(s.timeline.length);
    expect(out.timeline.map((b) => b.atMs)).toEqual(s.timeline.map((b) => b.atMs));
  });

  it('一个可用角色都没有时返回空时间轴（而不是演一堆幽灵）', () => {
    const s = script();
    const out = rewriteScriptForAssets(s, () => false);
    expect(out.timeline).toEqual([]);
    expect(out.cast).toEqual([]);
  });

  it('未交付角色的拍按顺序轮流接力给在场角色', () => {
    const s = script({
      cast: ['claude', 'deepseek', 'gpt', 'gemini'],
      timeline: [
        { atMs: 0, actor: 'gpt', action: 'clipboard_calm', bubble: 'A', slot: 1 },
        { atMs: 500, actor: 'gemini', action: 'tail_wag_cheer', bubble: 'B', slot: 2 },
        { atMs: 1000, actor: 'qwen', action: 'fan_giggle', bubble: 'C', slot: 3 },
      ],
    } as unknown as PlayScriptMessage);
    const out = rewriteScriptForAssets(s, available);
    expect(out.timeline.map((b) => b.actor)).toEqual(['claude', 'deepseek', 'claude']);
  });
});
