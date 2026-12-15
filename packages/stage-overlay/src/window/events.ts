/**
 * events.ts — STAGE_EVENT 消息构造与发送端口（纯逻辑，不 import Tauri）。
 *
 * 窗口层（托盘/热键）只依赖 StageEventSender 端口；具体 WebSocket 实现见 stage-bridge.ts，
 * 这样纯逻辑可单测，也便于 MainAgent 之后替换成别的传输。
 *
 * 协议口径（docs/PROTOCOL.md §4.6 / §7.3 / §9）：
 * - SETTINGS_CHANGED 必须带完整 5 字段 settings，后端整体替换存储；
 * - PANIC_CLEAR 无载荷，后端进入 60 分钟 DND 且不广播，前端必须同时本地清场。
 */

import type { ActorId, StageEventMessage, StageSettings } from '@dsh-stage/protocol';

/** 窗口层向外发送 STAGE_EVENT 的最小端口。 */
export interface StageEventSender {
  send(event: StageEventMessage): void;
}

/** 构造 SETTINGS_CHANGED（深拷贝，保证 5 字段完整）。 */
export function buildSettingsChanged(settings: StageSettings): StageEventMessage {
  return {
    type: 'STAGE_EVENT',
    event: 'SETTINGS_CHANGED',
    payload: { settings: { ...settings } },
  };
}

/** 构造 PANIC_CLEAR（无载荷）。 */
export function buildPanicClear(): StageEventMessage {
  return { type: 'STAGE_EVENT', event: 'PANIC_CLEAR' };
}

/** 构造 ACTOR_CLICKED（可选 scriptId，用于展开 peek 预览）。 */
export function buildActorClicked(actor: ActorId, scriptId?: string): StageEventMessage {
  return {
    type: 'STAGE_EVENT',
    event: 'ACTOR_CLICKED',
    actor,
    ...(scriptId ? { scriptId } : {}),
  };
}

/** 构造 RESIDENT_CHANGED；locked=true 表示这是用户手动选择，后端不要自动换班覆盖。 */
export function buildResidentChanged(actor: ActorId, locked: boolean): StageEventMessage {
  return {
    type: 'STAGE_EVENT',
    event: 'RESIDENT_CHANGED',
    actor,
    payload: { locked },
  };
}
