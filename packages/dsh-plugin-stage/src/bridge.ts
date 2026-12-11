/**
 * 极薄 WebSocket 桥接客户端（第二轮：序号 + 会话 + 断线回填）。
 *
 * 协议增量（冻结契约 ROUND2-CONTRACT §1、§3）：
 * - 每次插件启动新生成 bridgeSessionId（uuid），跨重连不变；
 * - 每条 FACT_EVENT 带进程内单调递增 seq（从 1 开始，不清零）与同一 bridgeSessionId；
 * - 连上后先发 BRIDGE_HELLO{bridgeSessionId,lastSeq}；
 * - 收到后端 BRIDGE_RESUME{bridgeSessionId,fromSeq} 后，按 seq 升序重放环形缓冲中
 *   seq > fromSeq 的事实；RESUME 到达前不重放、也不发送新事实（只发 HELLO）；
 * - 有界兜底：HELLO 后启动 resumeTimeoutMs（默认 5000ms）定时器；超时仍无 RESUME 则记 warn
 *   并进入「实时模式」——新事实照常发送（仍分配 seq、仍入 200 条缓冲），但**不重放**旧缓冲；
 *   迟到的 RESUME 仍会按 seq > fromSeq 重放（实时已发的重复 seq 由后端按
 *   (bridgeSessionId, seq) 去重丢弃，这是后端契约已定口径）；
 * - 重放复用旧 seq，不消耗新序号；缓冲最近 200 条，溢出丢最旧，重放允许跳号。
 *
 * 韧性（保持既有口径）：
 * - 后端没启动 / 断线：指数退避重连（500ms 起步、上限 15s、±20% 抖动）；
 * - 事件名不存在 / 载荷非法 / 传输异常：全部吞掉并记调试日志，绝不抛回 dsh；
 * - 传输优先动态 import('ws')，失败回退全局 WebSocket；不调 LLM。
 *
 * 注意：这里只 `import type` 协议类型，运行时不依赖 @dsh-stage/protocol，
 * 这样即使 dsh 侧解析不到 monorepo 包，插件也能加载；线上 JSON 形状与协议完全一致。
 */

import type { BridgeHelloMessage, FactEventMessage } from '@dsh-stage/protocol';
import {
  computeBackoffMs,
  FactRingBuffer,
  INITIAL_BACKOFF_MS,
  MAX_BACKOFF_MS,
  SeqAssigner,
  DEFAULT_BUFFER_CAPACITY,
} from './backfill.js';
import { sanitizeFactEvent } from './whitelist.js';
import { newBridgeSessionId, type PluginLogger } from './util.js';

/** 必须与 packages/protocol/src/types.ts 的 PROTOCOL_VERSION 保持一致（当前为 1）。 */
const PROTOCOL_VERSION = 1 as const;

const CONNECT_TIMEOUT_MS = 10_000;
/** HELLO 后等待 BRIDGE_RESUME 的有界兜底超时；超时进入实时模式但不重放旧缓冲。 */
const DEFAULT_RESUME_TIMEOUT_MS = 5_000;

export interface Transport {
  readonly readyState: number;
  send(text: string): void;
  close(): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (text: string) => void): void;
  onError(cb: (err: unknown) => void): void;
  onClose(cb: () => void): void;
}

function dataToText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('utf8');
  }
  if (Array.isArray(data)) return Buffer.concat(data.map((d) => Buffer.from(d))).toString('utf8');
  if (data && typeof data === 'object' && 'toString' in data) return String(data);
  return '';
}

/** 适配 `ws` 库（EventEmitter 风格）。 */
function createWsTransport(url: string, WS: new (u: string) => any): Transport {
  const socket = new WS(url);
  return {
    get readyState() {
      return socket.readyState as number;
    },
    send: (text) => socket.send(text),
    close: () => {
      try {
        socket.close();
      } catch {
        /* 忽略关闭异常 */
      }
    },
    onOpen: (cb) => socket.on('open', cb),
    onMessage: (cb) => socket.on('message', (data: unknown) => cb(dataToText(data))),
    onError: (cb) => socket.on('error', cb),
    onClose: (cb) => socket.on('close', cb),
  };
}

/** 适配全局 WebSocket（WHATWG 风格，onopen/onmessage/...）。 */
function createGlobalTransport(url: string, GlobalWS: new (u: string) => any): Transport {
  const socket = new GlobalWS(url);
  return {
    get readyState() {
      return socket.readyState as number;
    },
    send: (text) => socket.send(text),
    close: () => {
      try {
        socket.close();
      } catch {
        /* 忽略关闭异常 */
      }
    },
    onOpen: (cb) => {
      socket.onopen = () => cb();
    },
    onMessage: (cb) => {
      socket.onmessage = (event: { data?: unknown }) => cb(dataToText(event?.data));
    },
    onError: (cb) => {
      socket.onerror = (event: unknown) => cb(event);
    },
    onClose: (cb) => {
      socket.onclose = () => cb();
    },
  };
}

async function defaultCreateTransport(url: string, log: PluginLogger): Promise<Transport> {
  try {
    const mod = (await import('ws')) as Record<string, unknown>;
    const WS = (mod.default ?? mod.WebSocket ?? mod) as new (u: string) => any;
    if (typeof WS === 'function') return createWsTransport(url, WS);
  } catch (error) {
    log.debug('动态 import("ws") 失败，尝试全局 WebSocket', error);
  }
  const globalScope = globalThis as { WebSocket?: new (u: string) => any };
  if (typeof globalScope.WebSocket === 'function') {
    return createGlobalTransport(url, globalScope.WebSocket);
  }
  throw new Error('没有可用的 WebSocket 传输（ws 模块与全局 WebSocket 均不可用）');
}

/** 解析后端 → 插件的 BRIDGE_RESUME；非法/不匹配由调用方处理。不抛异常。 */
export function parseBridgeResume(
  value: unknown,
): { bridgeSessionId: string; fromSeq: number } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.type !== 'BRIDGE_RESUME') return null;
  if (typeof v.bridgeSessionId !== 'string' || v.bridgeSessionId.length === 0) return null;
  if (typeof v.fromSeq !== 'number' || !Number.isFinite(v.fromSeq) || v.fromSeq < 0) return null;
  return { bridgeSessionId: v.bridgeSessionId, fromSeq: v.fromSeq };
}

export interface WsBridgeOptions {
  log: PluginLogger;
  pluginVersion: string;
  dshVersion?: string;
  /** 测试注入：固定 session id；缺省每次启动新生成 uuid。 */
  sessionId?: string;
  /** 测试注入：环形缓冲容量；缺省 200。 */
  bufferCapacity?: number;
  /** 测试注入：退避参数（生产用默认 500ms / 15s）。 */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  connectTimeoutMs?: number;
  /** 测试注入：HELLO 后等 BRIDGE_RESUME 的超时（ms），默认 5000；用假时钟测试。 */
  resumeTimeoutMs?: number;
  /** 测试注入：传输工厂（假 WebSocket）；缺省走 ws / 全局 WebSocket。 */
  createTransport?: (url: string, log: PluginLogger) => Promise<Transport>;
}

export class WsBridge {
  private transport: Transport | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private stopped = false;
  private connected = false;
  private connecting = false;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 本次连接的 RESUME 状态机：
   * - waiting：HELLO 已发，等 BRIDGE_RESUME（或超时）；此状态只发 HELLO，事实全部进缓冲；
   * - resumed：已收到匹配的 RESUME，已按序重放，新事实实时发送；
   * - timeout-live：RESUME 超时未到，进入实时模式——新事实实时发送，但旧缓冲不重放；
   *   迟到的 RESUME 仍会触发 seq>fromSeq 重放（重复 seq 由后端去重）。
   */
  private resumeState: 'waiting' | 'resumed' | 'timeout-live' = 'waiting';

  private readonly session: SeqAssigner;
  private readonly buffer: FactRingBuffer;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly connectTimeoutMs: number;
  private readonly resumeTimeoutMs: number;
  private readonly createTransportImpl: (url: string, log: PluginLogger) => Promise<Transport>;

  private rejected = 0;
  private replayed = 0;

  constructor(
    private readonly url: string,
    private readonly options: WsBridgeOptions,
  ) {
    this.session = new SeqAssigner(options.sessionId ?? newBridgeSessionId());
    this.buffer = new FactRingBuffer(options.bufferCapacity ?? DEFAULT_BUFFER_CAPACITY);
    this.initialBackoffMs = options.initialBackoffMs ?? INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.resumeTimeoutMs = options.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS;
    this.createTransportImpl = options.createTransport ?? defaultCreateTransport;
  }

  // ───────────────────────── 测试/观测用只读访问器 ─────────────────────────

  getSessionId(): string {
    return this.session.sessionId;
  }

  getLastSeq(): number {
    return this.session.lastSeq;
  }

  getBufferSize(): number {
    return this.buffer.size;
  }

  getRejectedCount(): number {
    return this.rejected;
  }

  getReplayedCount(): number {
    return this.replayed;
  }

  isConnected(): boolean {
    return this.connected;
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  start(): void {
    if (this.stopped) return;
    this.scheduleConnect(0);
  }

  close(): void {
    this.stopped = true;
    this.clearTimers();
    this.closeTransport();
    this.connected = false;
    this.connecting = false;
    this.resumeState = 'waiting';
  }

  /**
   * 接收 observer 产出的 FactEvent（unknown 入参，边界处校验/清洗）。
   * 任何异常都被吞掉，绝不向 dsh 主流程抛出。
   */
  sendFact(fact: unknown): void {
    if (this.stopped) return;
    try {
      const cleaned = sanitizeFactEvent(fact);
      if (!cleaned.ok) {
        this.rejected += 1;
        this.options.log.warn('丢弃非法/越界 FactEvent（未转发）', cleaned.reason);
        return;
      }

      // 序号在通过白名单校验后才分配：被拒绝的事实不消耗 seq。
      const seq = this.session.assign();
      const message: FactEventMessage = {
        type: 'FACT_EVENT',
        fact: cleaned.fact,
        seq,
        bridgeSessionId: this.session.sessionId,
      };
      this.buffer.add({ seq, message });

      if (this.connected && this.resumeState !== 'waiting' && this.transport) {
        // resumed（RESUME 已到并完成重放）或 timeout-live（超时兜底进入实时模式）：立即发送。
        this.writeMessage(message);
      } else {
        // 未连接 / waiting（HELLO 后等 RESUME 或超时）：留在环形缓冲，
        // RESUME 到达后按 seq 升序重放；超时进入实时模式后旧缓冲仍不主动重放。
        this.options.log.debug('事实已入回填缓冲，等待连接/BRIDGE_RESUME', seq);
      }
    } catch (error) {
      this.options.log.warn('sendFact 异常（已捕获，不影响 dsh）', error);
    }
  }

  // ───────────────────────── 发送与重放 ─────────────────────────

  /** 写一条信封；失败触发断线重连并返回 false。不抛异常。 */
  private writeMessage(message: BridgeHelloMessage | FactEventMessage): boolean {
    if (!this.transport || !this.connected) return false;
    try {
      this.transport.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.options.log.warn('发送桥接消息失败，转入重连', error);
      this.handleDisconnect();
      return false;
    }
  }

  /**
   * 收到匹配本 session 的 BRIDGE_RESUME：按 seq 升序重放 seq > fromSeq 的缓冲事实。
   * 无论 RESUME 是先到（waiting）还是超时后迟到（timeout-live），都走这里；
   * 超时后已实时发出的 seq 会在重放中重复出现，由后端按 (bridgeSessionId, seq) 去重。
   */
  private handleResume(fromSeq: number): void {
    this.clearResumeTimer();
    this.resumeState = 'resumed';
    const pending = this.buffer.after(fromSeq);
    this.options.log.info(`收到 BRIDGE_RESUME fromSeq=${fromSeq}，重放 ${pending.length} 条事实`);
    for (const entry of pending) {
      if (this.stopped || !this.connected || !this.transport) return;
      // 重放直接复用缓冲里的旧信封（旧 seq），不调用 assign()/buffer.add()，不消耗新 seq。
      const ok = this.writeMessage(entry.message);
      if (!ok) return; // writeMessage 已触发 handleDisconnect，下次 RESUME 会继续
      this.replayed += 1;
    }
  }

  /** 发送 HELLO；返回是否成功写入（失败时 writeMessage 已触发断线重连）。 */
  private sendHello(): boolean {
    const hello: BridgeHelloMessage = {
      type: 'BRIDGE_HELLO',
      protocolVersion: PROTOCOL_VERSION,
      pluginVersion: this.options.pluginVersion,
      bridgeSessionId: this.session.sessionId,
      lastSeq: this.session.lastSeq,
      ...(this.options.dshVersion ? { dshVersion: this.options.dshVersion } : {}),
    };
    return this.writeMessage(hello);
  }

  // ───────────────────────── 连接管理 ─────────────────────────

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.clearResumeTimer();
  }

  private clearResumeTimer(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  /**
   * HELLO 发出后启动 RESUME 等待定时器。超时仍处于 waiting 时进入 timeout-live：
   * 只放行新事实实时发送，不重放旧缓冲；迟到的 RESUME 仍可触发重放。
   */
  private armResumeTimer(): void {
    this.clearResumeTimer();
    const timer = setTimeout(() => {
      this.resumeTimer = null;
      if (this.stopped || this.resumeState !== 'waiting') return;
      this.resumeState = 'timeout-live';
      this.options.log.warn(
        `等待 BRIDGE_RESUME 超过 ${this.resumeTimeoutMs}ms，进入实时发送模式：新事实照常发送，` +
          '缓冲旧事实不重放；若 RESUME 迟到仍会按 seq>fromSeq 补放（重复 seq 由后端去重）',
      );
    }, this.resumeTimeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.resumeTimer = timer;
  }

  private scheduleConnect(delayMs: number): void {
    if (this.stopped || this.reconnectTimer) return;
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.reconnectTimer = timer;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const jitter = computeBackoffMs(this.attempts, {
      initialMs: this.initialBackoffMs,
      maxMs: this.maxBackoffMs,
    });
    this.attempts += 1;
    this.options.log.debug(`将在 ${jitter}ms 后重连（第 ${this.attempts} 次）`);
    this.scheduleConnect(jitter);
  }

  private closeTransport(): void {
    const transport = this.transport;
    this.transport = null;
    if (transport) {
      try {
        transport.close();
      } catch {
        /* 忽略 */
      }
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting || this.connected) return;
    this.connecting = true;

    let transport: Transport;
    try {
      transport = await this.createTransportImpl(this.url, this.options.log);
    } catch (error) {
      this.connecting = false;
      this.options.log.debug('创建 WebSocket 传输失败', error);
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) {
      transport.close();
      this.connecting = false;
      return;
    }

    this.transport = transport;

    // 连接握手安全超时：超时仍未 open 就主动关掉，交给 onClose 重连。
    this.connectTimer = setTimeout(() => {
      if (this.connecting && !this.connected) {
        this.options.log.debug('WebSocket 握手超时，主动关闭');
        this.closeTransport();
        this.handleDisconnect();
      }
    }, this.connectTimeoutMs);
    if (typeof (this.connectTimer as { unref?: () => void }).unref === 'function') {
      (this.connectTimer as { unref: () => void }).unref();
    }

    transport.onOpen(() => {
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.connecting = false;
      this.connected = true;
      // 每次（重）连都重新等待 BRIDGE_RESUME；在此之前只发 HELLO。
      this.resumeState = 'waiting';
      this.attempts = 0;
      this.options.log.info('已连接 stage-backend，发送 BRIDGE_HELLO');
      const helloOk = this.sendHello();
      // HELLO 成功发出后才启动 RESUME 兜底定时器；发送失败已转入重连，由下次 open 重新武装。
      if (helloOk) this.armResumeTimer();
    });

    transport.onMessage((text) => {
      this.handleIncoming(text);
    });

    transport.onError((error) => {
      this.options.log.debug('WebSocket error（随后通常会有 close）', error);
    });

    transport.onClose(() => {
      this.handleDisconnect();
    });
  }

  private handleIncoming(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      this.options.log.debug('忽略无法解析的桥接消息', error);
      return;
    }
    const resume = parseBridgeResume(parsed);
    if (!resume) {
      // 后端会回 HELLO / SETTINGS，以及未来的其他消息；桥接插件显式忽略，不消费。
      return;
    }
    if (resume.bridgeSessionId !== this.session.sessionId) {
      this.options.log.debug('忽略 bridgeSessionId 不匹配的 BRIDGE_RESUME', resume.bridgeSessionId);
      return;
    }
    try {
      this.handleResume(resume.fromSeq);
    } catch (error) {
      this.options.log.warn('处理 BRIDGE_RESUME 异常（已捕获）', error);
    }
  }

  private handleDisconnect(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.clearResumeTimer();
    const wasConnected = this.connected;
    this.connected = false;
    this.connecting = false;
    this.resumeState = 'waiting';
    this.closeTransport();
    if (this.stopped) return;
    this.options.log.debug('连接断开', wasConnected ? '（曾连接）' : '（未建立）');
    this.scheduleReconnect();
  }
}
