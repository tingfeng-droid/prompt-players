/**
 * 第三轮跨包回退后的协议契约测试：
 * - StageSettings 是 stage-overlay / 后端 / 插件共享的跨包契约，只能有原来 5 个字段；
 * - 协议层不承载 llm 配置（llm 段由 stage-backend 自己在 settings.json 顶层单独读写）；
 * - isStageSettings 对未知顶层键保持宽容：多一个后端私有的 `llm` 键不会让整份设置非法。
 * 另带一条 isPlayScriptMessage 回归。
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STAGE_SETTINGS,
  isPlayScriptMessage,
  isStageSettings,
  type StageSettings,
} from '../src';

function baseSettings(over: Partial<StageSettings> = {}): StageSettings {
  return {
    alwaysOnTop: true,
    edgeAutoHide: true,
    silentMotionOnly: false,
    chatterLevel: 'balanced',
    clipboardWatch: true,
    ...over,
  };
}

describe('StageSettings 跨包契约（严格 5 字段）', () => {
  it('DEFAULT_STAGE_SETTINGS 恰好 5 个键，不含 llm', () => {
    expect(Object.keys(DEFAULT_STAGE_SETTINGS).sort()).toEqual(
      ['alwaysOnTop', 'chatterLevel', 'clipboardWatch', 'edgeAutoHide', 'silentMotionOnly'].sort(),
    );
    expect('llm' in DEFAULT_STAGE_SETTINGS).toBe(false);
  });

  it('合法 5 字段设置通过', () => {
    expect(isStageSettings(baseSettings())).toBe(true);
  });

  it('未知顶层键（后端私有的 llm 段）不影响合法性：守卫只校验已知字段', () => {
    const withLlm = { ...baseSettings(), llm: { mode: 'auto', model: 'x' } };
    expect(isStageSettings(withLlm)).toBe(true);
  });

  it('缺任一必填字段 / 枚举非法时仍然拒绝', () => {
    expect(isStageSettings({ alwaysOnTop: true })).toBe(false);
    expect(isStageSettings(baseSettings({ chatterLevel: 'loud' as never }))).toBe(false);
    expect(isStageSettings(baseSettings({ clipboardWatch: 'yes' as never }))).toBe(false);
  });
});

describe('isPlayScriptMessage 回归', () => {
  it('最小合法 solo_idle 剧本通过', () => {
    const script = {
      type: 'PLAY_SCRIPT',
      scriptId: 'script_test_1',
      mode: 'solo_idle',
      priority: 'low',
      preempt: 'queue',
      autoDismissMs: 5500,
      cast: ['claude'],
      timeline: [
        { atMs: 0, actor: 'claude', slot: 1, action: 'idle_saint', durationMs: 2000, bubble: '你好' },
      ],
    };
    expect(isPlayScriptMessage(script)).toBe(true);
  });

  it('cast 含非法角色时拒绝', () => {
    const script = {
      type: 'PLAY_SCRIPT',
      scriptId: 'x',
      mode: 'solo_idle',
      priority: 'low',
      autoDismissMs: 5500,
      cast: ['god'],
      timeline: [],
    };
    expect(isPlayScriptMessage(script)).toBe(false);
  });
});
