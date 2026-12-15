import { describe, expect, it } from 'vitest';
import { isPlayScriptMessage, isStageEventMessage, STAGE_EVENTS } from '../src';

describe('RESIDENT_CHANGED 协议事件', () => {
  it('在事件名清单中', () => {
    expect(STAGE_EVENTS).toContain('RESIDENT_CHANGED');
  });

  it('接受合法 actor 与 locked 布尔值', () => {
    expect(
      isStageEventMessage({
        type: 'STAGE_EVENT',
        event: 'RESIDENT_CHANGED',
        actor: 'qwen',
        payload: { locked: true },
      }),
    ).toBe(true);

    expect(
      isStageEventMessage({
        type: 'STAGE_EVENT',
        event: 'RESIDENT_CHANGED',
        actor: 'grok',
        payload: { locked: false },
      }),
    ).toBe(true);
  });

  it('接受窗口换班剧本携带的 nextResident', () => {
    const script = {
      type: 'PLAY_SCRIPT',
      scriptId: 'handoff-1',
      mode: 'solo_idle',
      priority: 'low',
      autoDismissMs: 5500,
      cast: ['claude', 'deepseek'],
      timeline: [],
      nextResident: 'claude',
    };
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(isPlayScriptMessage({ ...script, nextResident: 'nobody' })).toBe(false);
  });

  it('拒绝非法 actor 和非布尔 locked', () => {
    expect(
      isStageEventMessage({
        type: 'STAGE_EVENT',
        event: 'RESIDENT_CHANGED',
        actor: 'nobody',
        payload: { locked: true },
      }),
    ).toBe(false);

    expect(
      isStageEventMessage({
        type: 'STAGE_EVENT',
        event: 'RESIDENT_CHANGED',
        actor: 'qwen',
        payload: { locked: 'yes' },
      }),
    ).toBe(false);
  });
});
