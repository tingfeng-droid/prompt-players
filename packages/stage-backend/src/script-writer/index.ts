/**
 * 剧本编剧（script-writer）。
 *
 * - createTemplateScriptWriter：模板版，纯本地、零 Token、确定性输出（离线可用，也是最终兜底）；
 * - createLlmScriptWriter：第三轮接入的可插拔 LLM 版（异步），内部走
 *   llm-script.ts 的「严格 JSON → 守卫 → 重试一次 → 失败回退模板」链路。
 *   它是 async 的，不实现同步 ScriptWriter 接口；空闲调度器用「预生成 + 排队」桥接，
 *   不把 write() 改成 Promise 去污染同步事实管线。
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
export { buildCustomIdleScript, type CustomIdleLine } from './timeline';
export {
  createLlmScriptGenerator,
  buildIdleMessages,
  parseStrictJson,
  normalizeModelLines,
  MAX_LINE_CHARS,
  MAX_LINES,
  type LlmGenerateContext,
  type LlmScriptGenerator,
  type LlmScriptGeneratorDeps,
} from './llm-script';

/** 模板版编剧：纯本地、零 Token、确定性输出。 */
export function createTemplateScriptWriter(): ScriptWriter {
  return {
    write(input): PlayScriptMessage {
      return buildScript(input);
    },
  };
}

/**
 * LLM 版编剧（第三轮实现）。
 * 名字保留自早期 stub；返回的是异步生成器而非同步 ScriptWriter，
 * 调用方（idle-stage）负责预生成、排队与同步播出。
 */
export { createLlmScriptGenerator as createLlmScriptWriter } from './llm-script';
