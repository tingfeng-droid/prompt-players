/**
 * script-writer 对外输入/接口类型。
 * 签名以 stub 为准，仅新增两个可选的内部编排开关（缺省行为不变）。
 */

import type { ActorId, FactEvent, PlayScriptMessage, StageMode, StageSettings } from '@dsh-stage/protocol';

export interface ScriptWriteInput {
  fact: FactEvent;
  mode: StageMode;
  cast: ActorId[];
  settings: StageSettings;
  /** false = 高危禁演红线，禁止 grok 造谣。 */
  bluffAllowed: boolean;
  scriptId: string;
  now: number;
  /**
   * solo_probe 专用：true 时只产出无声 peek 探头拍（无气泡）；
   * 缺省/false 时产出展开的完整气泡剧本（用户点击后调用）。
   */
  peekOnly?: boolean;
  /**
   * solo_idle 专用：true 时产出换班短剧本（claude highfive + deepseek wave_bye）。
   * 缺省时若 cast 同时含 claude/deepseek 也会按换班处理。
   */
  handoff?: boolean;
  /**
   * TEXT_DROPPED 专用：true 时强制 gemini/deepseek 播放 swallow_gulp 吞食动作，
   * 即使 fact.fields 里没有 droppedText 也成立（用户拖拽投喂是显式事件）。
   */
  drop?: boolean;
}

export interface ScriptWriter {
  write(input: ScriptWriteInput): PlayScriptMessage;
}
