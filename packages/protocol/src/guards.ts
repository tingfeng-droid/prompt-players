/**
 * 运行时校验：WebSocket 上收到的 JSON 一律先过这里。
 * 校验失败的消息必须被丢弃并记日志，绝不能让后端崩溃。
 */

import type { BridgeHelloMessage, BridgeResumeMessage, FactEventMessage, HelloMessage, SettingsMessage } from './additions';
import type { FactEvent, FactFields, FactKind, FactSource, HazardLevel, WindowScene } from './facts';
import type { ActorId, PlayScriptMessage, QuickAction, StageEventMessage, StageMode, StageSettings, TimelineBeat } from './types';
import { ACTOR_IDS, STAGE_EVENTS, STAGE_MODES } from './types';

const FACT_SOURCES: readonly FactSource[] = ['dsh', 'clipboard', 'window', 'app-watcher', 'user', 'demo'];

const FACT_KINDS: readonly FactKind[] = [
  'TASK_STARTED',
  'CLUE_OR_ERROR',
  'RETRY_PIVOT',
  'TASK_COMPLETED',
  'CLIPBOARD_ERROR_STACK',
  'CLIPBOARD_LONG_CONTENT',
  'CLIPBOARD_DECISION_DILEMMA',
  'WINDOW_SCENE_CHANGED',
  'LATE_NIGHT_ACTIVE',
  'APP_UNREAD_CHANGED',
  'USER_INTERACTION',
];

const HAZARD_LEVELS: readonly HazardLevel[] = ['none', 'elevated', 'critical'];

const WINDOW_SCENES: readonly WindowScene[] = ['writing', 'coding', 'browser', 'meeting_or_fullscreen', 'desktop'];

const CHATTER_LEVELS = ['quiet', 'balanced', 'lively'] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isOneOf<T extends string>(v: unknown, list: readonly T[]): v is T {
  return typeof v === 'string' && (list as readonly string[]).includes(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

export function isActorId(v: unknown): v is ActorId {
  return isOneOf(v, ACTOR_IDS);
}

export function isStageMode(v: unknown): v is StageMode {
  return isOneOf(v, STAGE_MODES);
}

// ───────────────────────── 设置 ─────────────────────────

// 注意：StageSettings 是跨包契约，只校验这 5 个已知字段；对未知顶层键（例如后端私有的
// 顶层 `llm` 段）保持宽容——只校验已知字段，不因为多了未知键就判整份设置非法。
// llm 段由 stage-backend 自己读取与校验（src/llm-settings.ts），不进协议契约。
export function isStageSettings(v: unknown): v is StageSettings {
  if (!isRecord(v)) return false;
  return (
    typeof v.alwaysOnTop === 'boolean' &&
    typeof v.edgeAutoHide === 'boolean' &&
    typeof v.silentMotionOnly === 'boolean' &&
    isOneOf(v.chatterLevel, CHATTER_LEVELS) &&
    typeof v.clipboardWatch === 'boolean'
  );
}

// ───────────────────────── PLAY_SCRIPT ─────────────────────────

function isTimelineBeat(v: unknown): v is TimelineBeat {
  if (!isRecord(v)) return false;
  if (!isFiniteNumber(v.atMs) || !isActorId(v.actor)) return false;
  if (!isFiniteNumber(v.slot) || !Number.isInteger(v.slot) || v.slot < 1 || v.slot > 6) return false;
  if (!isNonEmptyString(v.action)) return false;
  if (v.bubble !== undefined && typeof v.bubble !== 'string') return false;
  if (v.isBluff !== undefined && typeof v.isBluff !== 'boolean') return false;
  if (v.interruptible !== undefined && typeof v.interruptible !== 'boolean') return false;
  if (!isFiniteNumber(v.durationMs) || v.durationMs < 0) return false;
  return true;
}

function isQuickAction(v: unknown): v is QuickAction {
  if (!isRecord(v)) return false;
  if (!isNonEmptyString(v.id) || !isNonEmptyString(v.label)) return false;
  if (v.style !== undefined && !isOneOf(v.style, ['primary', 'default', 'danger'] as const)) return false;
  return true;
}

export function isPlayScriptMessage(v: unknown): v is PlayScriptMessage {
  if (!isRecord(v)) return false;
  if (v.type !== 'PLAY_SCRIPT') return false;
  if (!isNonEmptyString(v.scriptId)) return false;
  if (!isStageMode(v.mode)) return false;
  if (!isOneOf(v.priority, ['low', 'normal', 'high'] as const)) return false;
  if (!isFiniteNumber(v.autoDismissMs) || v.autoDismissMs < 0) return false;
  if (!Array.isArray(v.cast) || !v.cast.every(isActorId)) return false;
  if (!Array.isArray(v.timeline) || !v.timeline.every(isTimelineBeat)) return false;
  if (v.quickActions !== undefined && (!Array.isArray(v.quickActions) || !v.quickActions.every(isQuickAction))) return false;
  if (v.contextRef !== undefined && typeof v.contextRef !== 'string') return false;
  if (v.nextResident !== undefined && !isActorId(v.nextResident)) return false;
  if (v.preempt !== undefined && !isOneOf(v.preempt, ['replace', 'queue'] as const)) return false;
  return true;
}

// ───────────────────────── STAGE_EVENT ─────────────────────────

export function isStageEventMessage(v: unknown): v is StageEventMessage {
  if (!isRecord(v)) return false;
  if (v.type !== 'STAGE_EVENT') return false;
  if (!isOneOf(v.event, STAGE_EVENTS)) return false;
  if (v.scriptId !== undefined && typeof v.scriptId !== 'string') return false;
  if (v.actor !== undefined && !isActorId(v.actor)) return false;
  if (v.actionId !== undefined && typeof v.actionId !== 'string') return false;
  if (v.payload !== undefined) {
    if (!isRecord(v.payload)) return false;
    const p = v.payload;
    if (p.droppedText !== undefined && typeof p.droppedText !== 'string') return false;
    if (p.userPrompt !== undefined && typeof p.userPrompt !== 'string') return false;
    if (p.settings !== undefined && !isStageSettings(p.settings)) return false;
    if (p.locked !== undefined && typeof p.locked !== 'boolean') return false;
    if (
      p.reason !== undefined &&
      !isOneOf(p.reason, ['timeout', 'user', 'replaced', 'panic'] as const)
    ) {
      return false;
    }
  }
  return true;
}

// ───────────────────────── 增量消息 ─────────────────────────

export function isHelloMessage(v: unknown): v is HelloMessage {
  if (!isRecord(v)) return false;
  if (v.type !== 'HELLO') return false;
  if (v.protocolVersion !== 1) return false;
  if (!isNonEmptyString(v.backendVersion)) return false;
  if (!isFiniteNumber(v.serverTime)) return false;
  if (!isOneOf(v.dshBridge, ['connected', 'absent'] as const)) return false;
  if (!Array.isArray(v.sensors) || !v.sensors.every((s) => typeof s === 'string')) return false;
  return isBackendCapabilities(v.capabilities);
}

/** 第二轮新增：能力位校验。 */
export function isBackendCapabilities(v: unknown): boolean {
  if (!isRecord(v)) return false;
  if (!Array.isArray(v.stageModes) || !v.stageModes.every(isStageMode)) return false;
  if (!Array.isArray(v.actors) || !v.actors.every(isActorId)) return false;
  if (!Array.isArray(v.quickActionIds) || !v.quickActionIds.every((s) => typeof s === 'string')) return false;
  if (!Array.isArray(v.actions) || !v.actions.every((s) => typeof s === 'string')) return false;
  if (!isRecord(v.features)) return false;
  const f = v.features;
  return (
    typeof f.eventBackfill === 'boolean' &&
    typeof f.interruptibleBeats === 'boolean' &&
    typeof f.factLog === 'boolean' &&
    typeof f.diag === 'boolean'
  );
}

export function isSettingsMessage(v: unknown): v is SettingsMessage {
  if (!isRecord(v)) return false;
  return v.type === 'SETTINGS' && isStageSettings(v.settings) && isOneOf(v.reason, ['snapshot', 'changed'] as const);
}

export function isBridgeHelloMessage(v: unknown): v is BridgeHelloMessage {
  if (!isRecord(v)) return false;
  if (v.type !== 'BRIDGE_HELLO') return false;
  if (v.protocolVersion !== 1) return false;
  if (v.dshVersion !== undefined && typeof v.dshVersion !== 'string') return false;
  if (v.pluginVersion !== undefined && typeof v.pluginVersion !== 'string') return false;
  // 第二轮新增：回填必需字段
  if (!isNonEmptyString(v.bridgeSessionId)) return false;
  if (!isFiniteNumber(v.lastSeq) || v.lastSeq < 0) return false;
  return true;
}

/** 第二轮新增：后端 → 插件的回填指令。 */
export function isBridgeResumeMessage(v: unknown): v is BridgeResumeMessage {
  if (!isRecord(v)) return false;
  if (v.type !== 'BRIDGE_RESUME') return false;
  if (!isNonEmptyString(v.bridgeSessionId)) return false;
  if (!isFiniteNumber(v.fromSeq) || v.fromSeq < 0) return false;
  return true;
}

// ───────────────────────── FactEvent ─────────────────────────

const STRING_FIELDS = [
  'module',
  'file',
  'errorType',
  'message',
  'newApproach',
  'agentName',
  'url',
  'appName',
  'windowTitle',
  'actionId',
  'droppedText',
  'userPrompt',
] as const;

const NUMBER_FIELDS = [
  'line',
  'filesChanged',
  'testsPassed',
  'testsTotal',
  'attempt',
  'charCount',
  'unreadCount',
  'localHour',
  'idleMinutes',
] as const;

function isFactFields(v: unknown): v is FactFields {
  if (!isRecord(v)) return false;
  for (const k of STRING_FIELDS) {
    if (v[k] !== undefined && typeof v[k] !== 'string') return false;
  }
  for (const k of NUMBER_FIELDS) {
    if (v[k] !== undefined && !isFiniteNumber(v[k])) return false;
  }
  if (v.agentRole !== undefined && !isOneOf(v.agentRole, ['main', 'subagent'] as const)) return false;
  if (v.scene !== undefined && !isOneOf(v.scene, WINDOW_SCENES)) return false;
  if (v.actor !== undefined && !isActorId(v.actor)) return false;
  if (v.dilemma !== undefined) {
    if (!Array.isArray(v.dilemma) || v.dilemma.length !== 2) return false;
    if (!v.dilemma.every((s) => typeof s === 'string')) return false;
  }
  return true;
}

export function isFactEvent(v: unknown): v is FactEvent {
  if (!isRecord(v)) return false;
  if (!isNonEmptyString(v.id)) return false;
  if (!isFiniteNumber(v.ts)) return false;
  if (!isOneOf(v.source, FACT_SOURCES)) return false;
  if (!isOneOf(v.kind, FACT_KINDS)) return false;
  if (!isOneOf(v.hazard, HAZARD_LEVELS)) return false;
  if (typeof v.summary !== 'string') return false;
  if (!isFactFields(v.fields)) return false;
  if (v.contextRef !== undefined && typeof v.contextRef !== 'string') return false;
  return true;
}

export function isFactEventMessage(v: unknown): v is FactEventMessage {
  if (!isRecord(v)) return false;
  if (v.type !== 'FACT_EVENT') return false;
  if (!isFactEvent(v.fact)) return false;
  // 第二轮新增：去重与回填必需字段
  if (!isFiniteNumber(v.seq) || !Number.isInteger(v.seq) || v.seq < 1) return false;
  if (!isNonEmptyString(v.bridgeSessionId)) return false;
  return true;
}

// ───────────────────────── 解析 ─────────────────────────

export type ParseResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

/** 安全解析一条 wire 消息；不抛异常。 */
export function parseWireMessage(raw: string): ParseResult {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
