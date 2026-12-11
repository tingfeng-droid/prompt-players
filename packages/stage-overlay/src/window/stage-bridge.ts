/**
 * stage-bridge.ts — 前端 ↔ 后端 WebSocket 桥（薄 glue，**不 import `@tauri-apps/api`**）。
 *
 * 协议口径（docs/PROTOCOL.md §1.1 / §2 / §8）：
 * - 默认连本机回环 `ws://127.0.0.1:17890`（后端只监听 127.0.0.1，无 HTTP 健康检查）；
 * - 连上后后端顺序推 HELLO → SETTINGS(snapshot)，之后随时推 PLAY_SCRIPT / SETTINGS(changed)；
 * - 断线用 500ms 起步、15s 封顶、±20% 抖动的指数退避重连（与 dsh 薄插件同一套口径）；
 * - 收到的每条 JSON 先过 parseWireMessage + guards，非法/未知 type 一律丢弃，连接保持；
 * - send 仅做 JSON.stringify；断线时小队列 best-effort 缓存，重连后补发，队列满丢最旧。
 *
 * 本文件不依赖 Tauri：Tauri webview 与普通浏览器都有全局 WebSocket，便于以后复用/单测。
 */

import {
  isHelloMessage,
  isPlayScriptMessage,
  isSettingsMessage,
  parseWireMessage,
  type HelloMessage,
  type PlayScriptMessage,
  type SettingsMessage,
  type StageEventMessage,
} from '@dsh-stage/protocol';
import { ReconnectBackoff } from './backoff';
import type { StageEventSender } from './events';

export const DEFAULT_STAGE_WS_URL = 'ws://127.0.0.1:17890';

export type BridgeStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error';

export interface StageBridgeHandlers {
  onStatus?: (status: BridgeStatus, detail?: string) => void;
  onHello?: (hello: HelloMessage) => void;
  onSettings?: (settings: SettingsMessage) => void;
  onScript?: (script: PlayScriptMessage) => void;
  /** 任何通过校验的消息（含上面三类之外的未来类型），便于调试/扩展。 */
  onMessage?: (message: unknown) => void;
}

export interface StageBridgeOptions extends StageBridgeHandlers {
  url?: string;
  /** 注入 WebSocket 构造器（测试用）；默认取 globalThis.WebSocket。 */
  WebSocketCtor?: any;
  /** 注入退避器（测试用）；默认 ReconnectBackoff。 */
  backoff?: ReconnectBackoff;
  /** 断线是否自动重连，默认 true。 */
  autoReconnect?: boolean;
  /** 断线发送队列上限，默认 20。 */
  queueLimit?: number;
}

export interface StageBridge extends StageEventSender {
  readonly url: string;
  readonly connected: boolean;
  connect(): void;
  close(): void;
  send(event: StageEventMessage): void;
}

function globalThisAny(): any {
  return globalThis as any;
}

export function createStageBridge(options: StageBridgeOptions = {}): StageBridge {
  const url = options.url ?? DEFAULT_STAGE_WS_URL;
  const autoReconnect = options.autoReconnect ?? true;
  const queueLimit = options.queueLimit ?? 20;
  const handlers: StageBridgeHandlers = options;

  const Backoff = options.backoff ?? new ReconnectBackoff();
  let ws: any = null;
  let manualClosed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let status: BridgeStatus = 'idle';
  const queue: StageEventMessage[] = [];

  function setStatus(next: BridgeStatus, detail?: string): void {
    status = next;
    try {
      handlers.onStatus?.(next, detail);
    } catch {
      /* 回调异常不影响连接 */
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function flushQueue(): void {
    if (!ws || ws.readyState !== 1) return; // 1 = OPEN
    while (queue.length > 0) {
      const event = queue.shift();
      if (!event) break;
      try {
        ws.send(JSON.stringify(event));
      } catch {
        // 发送失败放回队首，等下次 open；避免丢消息也避免死循环。
        queue.unshift(event);
        break;
      }
    }
  }

  function dispatch(raw: string): void {
    const parsed = parseWireMessage(raw);
    if (!parsed.ok) return; // 非法 JSON：丢弃，连接保持（PROTOCOL §5.4 / §8.5）
    const value = parsed.value;
    try {
      if (isHelloMessage(value)) handlers.onHello?.(value);
      else if (isSettingsMessage(value)) handlers.onSettings?.(value);
      else if (isPlayScriptMessage(value)) handlers.onScript?.(value);
      // 未知 type 一律忽略（增量协议向前兼容）。
      handlers.onMessage?.(value);
    } catch {
      /* 单个消息处理异常不能影响连接 */
    }
  }

  function scheduleReconnect(): void {
    if (manualClosed || !autoReconnect) return;
    clearReconnectTimer();
    const delay = Backoff.fail();
    setStatus('reconnecting', `将在 ${delay}ms 后重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  }

  function open(): void {
    if (manualClosed) return;
    const Ctor = options.WebSocketCtor ?? globalThisAny().WebSocket;
    if (typeof Ctor !== 'function') {
      setStatus('error', '当前环境没有 WebSocket 构造器');
      return;
    }
    setStatus('connecting');
    try {
      ws = new Ctor(url);
    } catch (err) {
      setStatus('error', err instanceof Error ? err.message : String(err));
      scheduleReconnect();
      return;
    }

    ws.addEventListener?.('open', () => {
      Backoff.reset();
      setStatus('open');
      flushQueue();
    });

    ws.addEventListener?.('message', (ev: any) => {
      const data = ev?.data;
      if (typeof data === 'string') dispatch(data);
      else if (data instanceof ArrayBuffer) {
        // 后端只发文本 JSON；二进制直接忽略。
      }
    });

    ws.addEventListener?.('close', (ev: any) => {
      ws = null;
      if (manualClosed) {
        setStatus('closed');
        return;
      }
      setStatus('closed', ev?.reason || `code=${ev?.code ?? '?'}`);
      scheduleReconnect();
    });

    ws.addEventListener?.('error', () => {
      // error 后通常紧跟 close，重连由 close 统一调度，这里只更新状态。
      setStatus('error', 'WebSocket error');
    });
  }

  return {
    url,
    get connected() {
      return status === 'open' && !!ws && ws.readyState === 1;
    },
    connect() {
      if (ws || reconnectTimer !== null) return;
      manualClosed = false;
      open();
    },
    close() {
      manualClosed = true;
      clearReconnectTimer();
      queue.length = 0;
      try {
        ws?.close?.();
      } catch {
        /* ignore */
      }
      ws = null;
      setStatus('closed');
    },
    send(event: StageEventMessage) {
      if (ws && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify(event));
          return;
        } catch {
          /* 落到队列 */
        }
      }
      queue.push(event);
      while (queue.length > queueLimit) queue.shift(); // 满了丢最旧
    },
  };
}
