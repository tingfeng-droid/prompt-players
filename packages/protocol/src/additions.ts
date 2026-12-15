/**
 * Protocol v1 — 增量扩展（相对方案 7.1 的新增消息）。
 *
 * 方案 7.1 只定义了 PLAY_SCRIPT / StageSettings / STAGE_EVENT 三块。
 * 为了让前端能处理「后端刚连上」「设置被别处改动」「dsh 不在」这几种状态，
 * 这里补充了 HELLO 与 SETTINGS 两条后端→前端消息；它们是**纯增量**：
 * 前端遇到不认识的 type 一律忽略即可，原有字段与语义没有任何改动。
 *
 * 第二轮增量（用户已批准）：
 * - HELLO 增加 capabilities（能力位），前端与 dsh 插件按能力降级；
 * - FACT_EVENT 增加 seq / bridgeSessionId，后端可去重并要求插件回填断线期间的事实；
 * - 新增 BRIDGE_RESUME（后端 → 插件），告诉插件从哪个 seq 开始重放。
 *
 * 另外定义了 dsh 薄插件 → 后端的桥接消息（BRIDGE_HELLO / FACT_EVENT）。
 * 桥接消息与前端共用同一个 WebSocket 端口，但后端不会把桥接消息转发给前端。
 */

import type { FactEvent } from './facts';
import type { ActorId, PlayScriptMessage, StageEventMessage, StageMode, StageSettings } from './types';
import { PROTOCOL_VERSION } from './types';

// ───────────────────────── 后端 → 前端 ─────────────────────────

/** 后端能力位（第二轮新增）。前端按能力决定要不要启用某项功能，缺什么就降级，不要崩。 */
export interface BackendCapabilities {
  /** 后端会下发的 StageMode 列表。 */
  stageModes: StageMode[];
  /** 后端可能出场的角色。 */
  actors: ActorId[];
  /** 后端可能下发的快捷按钮 id。 */
  quickActionIds: string[];
  /** 后端会用的 TimelineBeat.action 词表（前端据此判断哪些动作有素材、哪些要回退）。 */
  actions: string[];
  features: {
    /** 后端支持 BRIDGE_RESUME 断线回填。 */
    eventBackfill: boolean;
    /** 后端会下发 preempt / interruptible 打断语义。 */
    interruptibleBeats: boolean;
    /** 后端是否把 FactEvent 落盘（隐私相关，见 README）。 */
    factLog: boolean;
    /**
     * 诊断模式（2026-12-13）：后端以 `STAGE_DIAG=1` 启动时为 true。
     *
     * 前端据此跑"右键菜单自动巡检"——把每个菜单动作真的跑一遍并把结果报回来。
     * 存在的理由：受限桌面会话里截不到屏、也点不到窗口里的右键菜单，
     * "菜单项点了有没有反应"没法靠人工点击验证。
     *
     * ⚠️ 开启后前端会**主动切角色、主动播动作**（有副作用），所以默认 false。
     */
    diag: boolean;
  };
}

/** 连接建立后后端立即发送的第一条消息。 */
export interface HelloMessage {
  type: 'HELLO';
  protocolVersion: typeof PROTOCOL_VERSION;
  backendVersion: string;
  /** 后端当前时间（epoch ms），前端可用于对时。 */
  serverTime: number;
  /**
   * dsh 桥接状态：
   * - connected：dsh 正在运行且薄插件已连上，有 agent 战况；
   * - absent：dsh 没运行 / 插件没装 / 事件改名，此时后端降级为「只有传感器、没有 agent 战况」。
   */
  dshBridge: 'connected' | 'absent';
  /** 已启用的传感器 id 列表（如 ['clipboard','window-activity']）。 */
  sensors: string[];
  /** 第二轮新增：能力位。 */
  capabilities: BackendCapabilities;
}

/** 设置快照/变更推送。reason=snapshot 表示连接建立时的初始值。 */
export interface SettingsMessage {
  type: 'SETTINGS';
  settings: StageSettings;
  reason: 'snapshot' | 'changed';
}

export type BackendToFrontendMessage = PlayScriptMessage | HelloMessage | SettingsMessage;

// ───────────────────────── 前端 → 后端 ─────────────────────────

export type FrontendToBackendMessage = StageEventMessage;

// ───────────────────────── dsh 薄插件 → 后端 ─────────────────────────

/**
 * 薄插件连上后第一条消息，后端据此把该连接标记为桥接连接。
 * 第二轮新增：bridgeSessionId / lastSeq 用于去重与回填。
 */
export interface BridgeHelloMessage {
  type: 'BRIDGE_HELLO';
  protocolVersion: typeof PROTOCOL_VERSION;
  dshVersion?: string;
  pluginVersion?: string;
  /** 插件本次运行的会话 id（每次启动新生成）。后端按 (bridgeSessionId, seq) 去重。 */
  bridgeSessionId: string;
  /** 插件已经发出过的最大 seq（没有则为 0）。 */
  lastSeq: number;
}

/** 转发一条 dsh 里程碑事实。 */
export interface FactEventMessage {
  type: 'FACT_EVENT';
  fact: FactEvent;
  /** 插件内单调递增序号（从 1 开始，进程内不清零）。 */
  seq: number;
  /** 与 BRIDGE_HELLO.bridgeSessionId 相同。 */
  bridgeSessionId: string;
}

export type BridgeToBackendMessage = BridgeHelloMessage | FactEventMessage;

// ───────────────────────── 后端 → dsh 薄插件 ─────────────────────────

/**
 * 第二轮新增：后端告诉插件「我已经收到到哪个 seq 了」，插件重放 seq > fromSeq 的事实。
 * 后端重启后从事实日志恢复 fromSeq；bridgeSessionId 不匹配（插件重启过）时 fromSeq = 0。
 */
export interface BridgeResumeMessage {
  type: 'BRIDGE_RESUME';
  bridgeSessionId: string;
  fromSeq: number;
}

export type BackendToBridgeMessage = BridgeResumeMessage;

export type AnyWireMessage =
  | BackendToFrontendMessage
  | FrontendToBackendMessage
  | BridgeToBackendMessage
  | BackendToBridgeMessage;
