/**
 * FactEvent — 真实情报底座。
 *
 * 方案 5.1 定义了 dsh 的 4 类里程碑；方案第 6 章的传感器也统一输出 FactEvent。
 * 剧本模板（script-writer）里的文件名、行号、数字、未读条数只能来自 FactEvent.fields，
 * 不得由模型生成（LLM 只允许编「空闲自演」的台词，不允许编造事实字段；见 stage-backend/src/llm-script.ts）。
 */

import type { ActorId } from './types';

/** 事实来源。 */
export type FactSource =
  | 'dsh'         // dsh 主/子代理里程碑（经薄插件转发）
  | 'clipboard'   // sensors/clipboard.ts
  | 'window'      // sensors/window-activity.ts
  | 'app-watcher' // sensors/app-watcher.ts（本期不实现，仅保留接口）
  | 'user'        // 前端用户交互（点击/拖拽/快捷按钮）
  | 'demo';       // 演示/测试注入的假事件

export type FactKind =
  // —— dsh 里程碑（方案 5.1）——
  | 'TASK_STARTED'      // 接单开工（明确准备修改的模块或目标）
  | 'CLUE_OR_ERROR'     // 子代理发现关键线索或遇到报错（含真实文件名、行号或错误类型）
  | 'RETRY_PIVOT'       // 首次尝试未通过，切换新方案重试
  | 'TASK_COMPLETED'    // 任务验收完工（修改文件数、测试结果）
  // —— 剪贴板哨兵（方案 6.1）——
  | 'CLIPBOARD_ERROR_STACK'
  | 'CLIPBOARD_LONG_CONTENT'
  | 'CLIPBOARD_DECISION_DILEMMA'
  // —— 窗口与作息感知（方案 6.2）——
  | 'WINDOW_SCENE_CHANGED'
  | 'LATE_NIGHT_ACTIVE'
  // —— 外部软件哨兵（方案 6.3，本期不实现）——
  | 'APP_UNREAD_CHANGED'
  // —— 用户交互 ——
  | 'USER_INTERACTION';

/**
 * 危险等级。
 * critical 触发方案 5.4「高危真事件禁演红线」：关闭 grok 造谣，claude 祈祷，gpt 高亮播报真实信息。
 * 真实删除权限确认、API 额度耗尽、真实构建崩溃必须标为 critical。
 */
export type HazardLevel = 'none' | 'elevated' | 'critical';

/** 方案 6.2 的场景分类。 */
export type WindowScene = 'writing' | 'coding' | 'browser' | 'meeting_or_fullscreen' | 'desktop';

/**
 * 模板填充唯一数据来源。字段全部可选，模板必须容忍缺字段（缺了就用中性措辞，不得编造）。
 */
export interface FactFields {
  // dsh 里程碑
  module?: string;        // 准备修改的模块/目标
  file?: string;          // 真实文件名
  line?: number;          // 真实行号
  errorType?: string;     // 错误类型
  message?: string;       // 原始报错/线索文本（截断后）
  filesChanged?: number;  // 修改文件数
  testsPassed?: number;   // 通过的测试数
  testsTotal?: number;    // 测试总数
  attempt?: number;       // 第几次尝试
  newApproach?: string;   // 切换的新方案
  agentRole?: 'main' | 'subagent';
  agentName?: string;     // 子代理名
  // 剪贴板
  charCount?: number;
  url?: string;
  dilemma?: [string, string];
  // 窗口/外部软件
  appName?: string;
  windowTitle?: string;
  scene?: WindowScene;
  unreadCount?: number;
  localHour?: number;     // 0-23，本地小时
  idleMinutes?: number;
  // 用户交互
  actor?: ActorId;
  actionId?: string;
  droppedText?: string;
  userPrompt?: string;
}

export interface FactEvent {
  /** 全局唯一 ID，同时用作 PlayScriptMessage.contextRef。 */
  id: string;
  /** 事件发生时间（epoch ms）。 */
  ts: number;
  source: FactSource;
  kind: FactKind;
  hazard: HazardLevel;
  /** 一句话事实（人类可读）。由采集端生成，模板可直接引用；不得由 LLM 生成。 */
  summary: string;
  fields: FactFields;
  /** 可选：关联的后台事件快照 ID。 */
  contextRef?: string;
}

/** 判定是否触发禁演红线。 */
export function isRedLine(fact: Pick<FactEvent, 'hazard'>): boolean {
  return fact.hazard === 'critical';
}
