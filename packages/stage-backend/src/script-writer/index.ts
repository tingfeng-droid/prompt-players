/**
 * 剧本编剧（script-writer）。
 *
 * 本期只做**模板版**（createTemplateScriptWriter），纯本地、零 Token、确定性输出；
 * LLM 版只保留接口，createLlmScriptWriter 调用即抛错，避免误以为后端在偷偷调模型。
 *
 * 硬约定（契约 5.4）：
 * - 台词里的文件名、行号、数字、未读条数只能来自 FactEvent.fields，缺字段用中性措辞，绝不编造；
 * - grok 允许说假话（设计意图，保留，不做任何防骗/打假机制），不产出 bluff_smirk 微表情，
 *   只保留 isBluff 字段；假话必须挂钩真实模块/软件；
 * - 其余 5 位角色 100% 真话；
 * - action 只能用 ACTOR_ACTIONS[actor]，quickActions 只能用 QUICK_ACTION_IDS/LABELS，
 *   站位用 DEFAULT_SLOT_OF，contextRef 填 fact.id；
 * - silentMotionOnly 时所有拍子不带 bubble；group_debate 整场 12–15 秒。
 */

import type { PlayScriptMessage } from '@dsh-stage/protocol';
import { buildScript } from './timeline';
import type { ScriptWriter } from './types';

export type { ScriptWriteInput, ScriptWriter } from './types';

/** 模板版编剧：纯本地、零 Token、确定性输出。 */
export function createTemplateScriptWriter(): ScriptWriter {
  return {
    write(input): PlayScriptMessage {
      return buildScript(input);
    },
  };
}

export interface LlmScriptWriterOptions {
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
}

/**
 * LLM 版编剧：本期**不实现**，仅保留接口。调用即抛错，
 * 以免有人误以为后端已经在偷偷调模型。
 */
export function createLlmScriptWriter(_options: LlmScriptWriterOptions): ScriptWriter {
  throw new Error('LLM script-writer 本期未实现（仅保留接口）');
}
