/**
 * 动作标识与快捷按钮约定（对方案 7.1 的补充常量，不改变任何已有字段）。
 *
 * 方案 7.1 里 TimelineBeat.action 是自由字符串。为了让前后端对得上，
 * 这里约定后端只会发出下列 action；前端遇到不认识的 action 一律按 idle 渲染。
 * 注意：bluff_smirk（微表情破绽）已按用户要求删除，不会出现。
 */

import type { ActorId } from './types';

export const ACTOR_ACTIONS: Readonly<Record<ActorId, readonly string[]>> = Object.freeze({
  deepseek: ['idle_rice', 'rice_alert', 'smoke_think', 'swallow_gulp', 'highfive', 'wave_bye', 'peek', 'retreat'],
  claude: ['idle_saint', 'pray_shield', 'tea_sip', 'highfive', 'wave_bye', 'peek', 'retreat'],
  gpt: ['idle_clipboard', 'clipboard_calm', 'clipboard_compare', 'sign_skip', 'wave_bye', 'peek', 'retreat'],
  gemini: ['idle_excited', 'tail_wag_cheer', 'swallow_gulp', 'wave_bye', 'peek', 'retreat'],
  qwen: ['idle_fan', 'fan_giggle', 'fan_nag', 'wave_bye', 'peek', 'retreat'],
  grok: ['bluff_axe', 'axe_smirk', 'sign_mock', 'stick_tongue', 'wave_bye', 'peek', 'retreat'],
});

export const KNOWN_ACTIONS: readonly string[] = Object.freeze(
  Array.from(new Set(Object.values(ACTOR_ACTIONS).flat())),
);

/** 默认站位：1 号 Claude，2 号 DeepSeek，其余按方案角色顺序排开。 */
export const DEFAULT_SLOT_OF: Readonly<Record<ActorId, 1 | 2 | 3 | 4 | 5 | 6>> = Object.freeze({
  claude: 1,
  deepseek: 2,
  gpt: 3,
  gemini: 4,
  qwen: 5,
  grok: 6,
});

/**
 * 每个角色的**待机帧**（idle 动作 id）。
 * 前端读不到某个动作的 PNG 时，必须回退到该角色的待机帧，绝不能崩。
 * 注意 grok 没有 `idle_*` 动作，待机帧是 `bluff_axe`。
 */
export const IDLE_ACTION_OF: Readonly<Record<ActorId, string>> = Object.freeze({
  deepseek: 'idle_rice',
  claude: 'idle_saint',
  gpt: 'idle_clipboard',
  gemini: 'idle_excited',
  qwen: 'idle_fan',
  grok: 'bluff_axe',
});

export const QUICK_ACTION_IDS = [
  'dsh_diagnose',     // 让 dsh 诊断并生成补丁（剪贴板报错堆栈）
  'summarize_3',      // 提炼 3 条核心摘要（剪贴板长文/URL）
  'open_app',         // 一键切到外部软件（app-watcher，本期不实现）
  'start_roundtable', // 开圆桌会（用户主动，不受冷却限制）
  'feed_archive',     // 拖拽投喂后交给 dsh 归档
  'ack',              // 知道了
] as const;

export type QuickActionId = (typeof QUICK_ACTION_IDS)[number];

export const QUICK_ACTION_LABELS: Readonly<Record<QuickActionId, string>> = Object.freeze({
  dsh_diagnose: '让 dsh 诊断并生成补丁',
  summarize_3: '提炼 3 条核心摘要',
  open_app: '一键切到微信',
  start_roundtable: '开圆桌会',
  feed_archive: '交给 dsh 归档',
  ack: '知道了',
});
