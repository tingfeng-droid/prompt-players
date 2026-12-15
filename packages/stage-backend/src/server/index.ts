/**
 * 本地 WebSocket 服务（ws://127.0.0.1:17890）。
 *
 * 硬约定（契约第 5.5 节）：
 * - 只监听 127.0.0.1；端口被占用时启动失败并给出明确错误，不要偷偷换端口（前端写死 17890）。
 * - 前端连接建立后，后端立刻发 HELLO，再发 SETTINGS(reason='snapshot')。
 * - 收到 STAGE_EVENT：
 *     · SETTINGS_CHANGED + payload.settings → 写入 settings store，并经 bus 广播 SETTINGS(reason='changed')；
 *     · 其它事件 → director.handleStageEvent()，有剧本就 bus.emitScript()。
 * - 收到 BRIDGE_HELLO → 该连接标记为 dsh 桥接；FACT_EVENT 只接受桥接连接发来的。
 * - bus.onScript / bus.onSettings / bus.onBridgeStatus → 只广播给前端连接，桥接消息绝不外泄。
 * - 任何非法 JSON / 未知 type / 校验失败：记日志后丢弃，绝不让进程崩溃。
 * - 心跳：每 15s ping 一次，失联连接直接断开；stop() 关掉所有 socket 与定时器。
 */

import { createServer, type Server as HttpServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  ACTOR_IDS,
  KNOWN_ACTIONS,
  PROTOCOL_VERSION,
  QUICK_ACTION_IDS,
  STAGE_MODES,
  isBridgeHelloMessage,
  isFactEventMessage,
  isPlayScriptMessage,
  isStageEventMessage,
  parseWireMessage,
  type BackendToFrontendMessage,
  type BridgeResumeMessage,
  type HelloMessage,
  type PlayScriptMessage,
  type SettingsMessage,
} from '@dsh-stage/protocol';
import type { BridgeIngest } from '../bridge';
import type { StageBus } from '../bus';
import type { BackendConfig } from '../config';
import type { Director } from '../director';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings';

export interface StageServerDeps {
  config: BackendConfig;
  bus: StageBus;
  director: Director;
  settings: SettingsStore;
  bridge: BridgeIngest;
  log: Logger;
  /** 已启用传感器 id，用于 HELLO.sensors。 */
  sensorIds: string[];
  /** 事实日志是否开启，用于 HELLO.capabilities.features.factLog。 */
  factLogEnabled: boolean;
  backendVersion?: string;
  /**
   * 第三轮：任意合法 STAGE_EVENT（含 SETTINGS_CHANGED / 点击 / 拖拽 / 清场）都算用户活动，
   * 用于重置空闲自演计时器。可选，旧调用方不传时行为不变。
   */
  onActivity?: () => void;
}

export interface StageServer {
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
  port(): number;
  frontendClientCount(): number;
  /** 广播给所有前端连接（桥接连接不收）。 */
  broadcastToFrontend(message: BackendToFrontendMessage): void;
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const SHUTDOWN_GRACE_MS = 1_000;

interface SocketState {
  alive: boolean;
  bridge: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 尽力读 package.json 版本；读不到就用兜底常量（HELLO.backendVersion 必须是非空字符串）。 */
function resolveBackendVersion(explicit: string | undefined): string {
  if (explicit && explicit.trim().length > 0) return explicit;
  try {
    // src/server/index.ts 与 dist/server/index.js 向上两级都是包根目录。
    const pkgPath = path.join(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version;
  } catch {
    // 打包/分发布局变化时静默使用兜底版本。
  }
  return '0.2.0';
}

function translateListenError(err: unknown, host: string, port: number): Error {
  const e = err as NodeJS.ErrnoException | null;
  const code = e?.code ?? '';
  const detail = errorMessage(err);
  if (code === 'EADDRINUSE') {
    return new Error(
      `端口 ${port} 已被占用（绑定 ${host}）。后端不会自动更换端口，请释放该端口，` +
        `或用 --port=<其它端口> 显式指定后重启。原始错误：${detail}`,
    );
  }
  return new Error(`WebSocket 服务监听 ${host}:${port} 失败（${code || 'UNKNOWN'}）：${detail}`);
}

export function createStageServer(deps: StageServerDeps): StageServer {
  const log = deps.log.child('server');
  const backendVersion = resolveBackendVersion(deps.backendVersion);

  /**
   * 是否记录前端上报的诊断快照。
   *
   * 前端每 1.5 秒报一条，平时不该写日志占盘；排查真机显示缺陷时才打开
   * （环境变量 `STAGE_DIAG=1`）。用前现读进程环境，不写进配置契约。
   */
  const diagEnabled = (() => {
    try {
      return process.env.STAGE_DIAG === '1';
    } catch {
      return false;
    }
  })();

  let httpServer: HttpServer | null = null;
  let wss: WebSocketServer | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let startPromise: Promise<{ host: string; port: number }> | null = null;
  let stopped = false;

  const unsubs: Array<() => void> = [];
  /** 发过 BRIDGE_HELLO 的连接集合；这些连接不收任何前端广播。 */
  const bridgeSockets = new Set<WebSocket>();
  const socketState = new WeakMap<WebSocket, SocketState>();

  function buildHello(): HelloMessage {
    return {
      type: 'HELLO',
      protocolVersion: PROTOCOL_VERSION,
      backendVersion,
      serverTime: Date.now(),
      dshBridge: deps.bridge.isConnected() ? 'connected' : 'absent',
      sensors: [...deps.sensorIds],
      // 第二轮能力位：词表全部如实取自协议常量，前端/插件据此降级。
      capabilities: {
        stageModes: [...STAGE_MODES],
        actors: [...ACTOR_IDS],
        quickActionIds: [...QUICK_ACTION_IDS],
        actions: [...KNOWN_ACTIONS],
        features: {
          // 后端实现了 BRIDGE_RESUME 断线回填与 preempt/interruptible 打断语义。
          eventBackfill: true,
          interruptibleBeats: true,
          // 事实日志是否落盘由启动开关决定（--no-fact-log 时为 false）。
          factLog: deps.factLogEnabled,
          /**
           * 诊断模式（`STAGE_DIAG=1`）：前端应当跑"右键菜单自动巡检"，
           * 把每个菜单动作实际跑没跑出效果报回来。
           *
           * 为什么走 HELLO 而不是 URL 参数：前端读不到自己的进程环境变量，
           * 而 URL 要靠 Rust 侧在页面 ready 之前改 —— 时序不可靠。
           * 后端本来就给前端发 HELLO，这是最稳的通道。
           */
          diag: diagEnabled,
        },
      },
    };
  }

  function sendJson(
    ws: WebSocket,
    message: BackendToFrontendMessage | HelloMessage | SettingsMessage | BridgeResumeMessage,
  ): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch (err) {
      log.warn('向连接发送消息失败（已忽略）', { error: errorMessage(err) });
    }
  }

  function sendHello(ws: WebSocket): void {
    sendJson(ws, buildHello());
  }

  function sendSettingsSnapshot(ws: WebSocket): void {
    const message: SettingsMessage = {
      type: 'SETTINGS',
      settings: deps.settings.get(),
      reason: 'snapshot',
    };
    sendJson(ws, message);
  }

  function broadcastHelloToFrontends(): void {
    if (!wss) return;
    const hello = buildHello();
    for (const ws of wss.clients) {
      if (bridgeSockets.has(ws)) continue;
      sendJson(ws, hello);
    }
  }

  function broadcastToFrontend(message: BackendToFrontendMessage): void {
    if (!wss) return;
    const payload = JSON.stringify(message);
    for (const ws of wss.clients) {
      if (bridgeSockets.has(ws)) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      try {
        ws.send(payload);
      } catch (err) {
        log.warn('广播失败（已忽略该连接）', { error: errorMessage(err) });
      }
    }
  }

  function handleBridgeHello(ws: WebSocket, msg: unknown): void {
    if (!isBridgeHelloMessage(msg)) {
      log.warn('丢弃非法 BRIDGE_HELLO 消息');
      return;
    }
    const state = socketState.get(ws);
    if (state && !state.bridge) {
      state.bridge = true;
      bridgeSockets.add(ws);
    }

    // 先登记会话并取回 fromSeq（后端重启后从事实日志恢复；不匹配历史为 0），
    // 立刻向该桥接连接回 BRIDGE_RESUME；插件收到后才重放 seq > fromSeq 的事实。
    const fromSeq = deps.bridge.registerHello(msg.bridgeSessionId, msg.lastSeq);
    const resume: BridgeResumeMessage = {
      type: 'BRIDGE_RESUME',
      bridgeSessionId: msg.bridgeSessionId,
      fromSeq,
    };
    sendJson(ws, resume);

    deps.bridge.setConnected(true, {
      dshVersion: msg.dshVersion,
      pluginVersion: msg.pluginVersion,
    });
    log.info('dsh 桥接连接已建立', {
      dshVersion: msg.dshVersion ?? null,
      pluginVersion: msg.pluginVersion ?? null,
      bridgeSessionId: msg.bridgeSessionId,
      fromSeq,
    });
  }

  function handleFactEvent(ws: WebSocket, msg: unknown): void {
    const state = socketState.get(ws);
    if (!state?.bridge) {
      // 契约 5.5：前端连接发来的 FACT_EVENT 一律丢弃并记 warn。
      log.warn('丢弃前端连接发来的 FACT_EVENT（只有发过 BRIDGE_HELLO 的桥接连接可发）');
      return;
    }
    if (!isFactEventMessage(msg)) {
      log.warn('丢弃非法 FACT_EVENT 消息');
      return;
    }
    // 去重 / 跳号容忍 / 事实日志落盘 / bus 投递都在 bridge 内完成。
    deps.bridge.ingestMessage(msg);
  }

  function handleStageEvent(msg: unknown): void {
    if (!isStageEventMessage(msg)) {
      log.warn('丢弃非法 STAGE_EVENT 消息');
      return;
    }

    /**
     * ⚠️ 诊断上报**不算用户活动**。
     *
     * 踩过的坑（2026-12-13）：前端每 1.5 秒报一次 STAGE_DIAG，
     * 而这里对**所有**合法 STAGE_EVENT 都调 `onActivity()`（重置空闲计时）
     * ⇒ 空闲自演永远等不到"空闲"，一次都不触发。
     *
     * 诊断是机器噪声，不是人的动作。
     */
    if (msg.event !== 'STAGE_DIAG') {
      // 任何合法用户事件都重置空闲自演计时（回调内部已容错，这里再兜一层）。
      try {
        deps.onActivity?.();
      } catch (err) {
        log.debug('onActivity 回调异常（已忽略）', { error: errorMessage(err) });
      }
      // 用户交互事件记一条：排查"点了没反应/反应不对"时，第一手证据是
      // "事件到底有没有到后端、带的是哪个 actor"。
      log.info('收到舞台事件', { event: msg.event, actor: msg.actor ?? null, actionId: msg.actionId ?? null });
    }

    if (msg.event === 'SETTINGS_CHANGED') {
      const next = msg.payload?.settings;
      if (!next) {
        log.warn('SETTINGS_CHANGED 缺少 payload.settings，已忽略');
        return;
      }
      // 注意：StageSettings 只有 5 个跨包字段，不含后端私有的顶层 llm 段。
      // 防 llm 被冲掉由 settings 持久化层负责：写盘时读回原 JSON 合并未知键（含 llm）。
      // settings.set 内部会再做一次 isStageSettings 校验，非法则原样返回。
      const accepted = deps.settings.set(next);
      deps.bus.emitSettings(accepted, 'changed');
      return;
    }

    // 诊断上报（2026-12-13）：前端把运行时状态报回来，只落日志。
    //
    // 为什么需要它：Tauri 舞台是**透明无边框的 WebView2 窗口**，
    // 受限桌面会话里 `CopyFromScreen` 截到纯白、`PrintWindow` 返回 false，
    // 真机上的显示缺陷没法靠截图取证 —— 只能让前端自己说它看到了什么。
    //
    // 放在 director 之前：诊断不是用户交互，不该触发剧本/冷却逻辑。
    //
    // 默认**丢弃**：前端每 1.5 秒报一条，平时不该写日志占盘。
    // 排查时用环境变量 `STAGE_DIAG=1` 打开后端这一侧。
    if (msg.event === 'STAGE_DIAG') {
      if (diagEnabled) {
        log.info('舞台诊断', { diag: msg.payload?.diag ?? null });
      }
      return;
    }

    let script: PlayScriptMessage | null = null;
    try {
      script = deps.director.handleStageEvent(msg);
    } catch (err) {
      log.error('director.handleStageEvent 抛错（已吞掉，连接不受影响）', {
        error: errorMessage(err),
      });
      return;
    }
    if (script) {
      deps.bus.emitScript(script);
    }
  }

  function onMessage(ws: WebSocket, data: RawData): void {
    let raw: string;
    try {
      if (Array.isArray(data)) {
        raw = Buffer.concat(data).toString('utf8');
      } else if (Buffer.isBuffer(data)) {
        raw = data.toString('utf8');
      } else {
        raw = Buffer.from(data as Uint8Array).toString('utf8');
      }
    } catch (err) {
      log.warn('无法解码消息内容，已丢弃', { error: errorMessage(err) });
      return;
    }

    const parsed = parseWireMessage(raw);
    if (!parsed.ok) {
      log.warn('丢弃非法 JSON 消息', { error: parsed.error });
      return;
    }

    const msg: unknown = parsed.value;
    if (!isRecord(msg)) {
      log.warn('丢弃非对象消息');
      return;
    }

    switch (msg.type) {
      case 'BRIDGE_HELLO':
        handleBridgeHello(ws, msg);
        break;
      case 'FACT_EVENT':
        handleFactEvent(ws, msg);
        break;
      case 'STAGE_EVENT':
        handleStageEvent(msg);
        break;
      default:
        log.warn('丢弃未知 type 消息', { type: String(msg.type) });
    }
  }

  function onClose(ws: WebSocket): void {
    const wasBridge = bridgeSockets.delete(ws);
    socketState.delete(ws);
    if (wasBridge && bridgeSockets.size === 0) {
      // 最后一条桥接连接断开：状态回到 absent，bridge 内部会 emitBridgeStatus。
      deps.bridge.setConnected(false);
    }
  }

  function attachConnection(ws: WebSocket): void {
    socketState.set(ws, { alive: true, bridge: false });

    ws.on('message', (data: RawData) => onMessage(ws, data));
    ws.on('pong', () => {
      const state = socketState.get(ws);
      if (state) state.alive = true;
    });
    ws.on('close', () => onClose(ws));
    ws.on('error', (err: Error) => {
      // 连接级错误（如客户端重置）只记 debug，绝不能冒泡成进程崩溃。
      log.debug('WebSocket 连接错误', { error: errorMessage(err) });
    });

    // 契约 5.5：连上立刻发 HELLO，再发 SETTINGS 快照。
    sendHello(ws);
    sendSettingsSnapshot(ws);
  }

  function startHeartbeat(server: WebSocketServer): void {
    heartbeat = setInterval(() => {
      for (const ws of server.clients) {
        const state = socketState.get(ws);
        if (!state) continue;
        if (!state.alive) {
          try {
            ws.terminate();
          } catch {
            // 忽略 terminate 异常
          }
          continue;
        }
        state.alive = false;
        try {
          ws.ping();
        } catch {
          // 忽略 ping 异常，下一轮清理
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    // 不阻止进程退出；stop() 会 clearInterval。
    heartbeat.unref?.();
  }

  function attachBusSubscriptions(): void {
    unsubs.push(
      deps.bus.onScript((script) => {
        if (!isPlayScriptMessage(script)) {
          log.warn('丢弃未通过校验的 PLAY_SCRIPT（bus 通道）');
          return;
        }
        // 播出去的每一场都记一行：谁上场、第一句说了什么。
        // "小剧场到底演没演"只认这条日志，不认推测。
        log.info('下发给前端剧本', {
          scriptId: script.scriptId,
          mode: script.mode,
          cast: script.cast,
          lineCount: script.timeline.filter((b) => typeof b.bubble === 'string' && b.bubble.length > 0).length,
          firstLine: script.timeline.find((b) => typeof b.bubble === 'string' && b.bubble.length > 0)?.bubble ?? null,
        });
        broadcastToFrontend(script);
      }),
    );

    unsubs.push(
      deps.bus.onSettings((settings, reason) => {
        const message: SettingsMessage = { type: 'SETTINGS', settings, reason };
        broadcastToFrontend(message);
      }),
    );

    unsubs.push(
      deps.bus.onBridgeStatus((status) => {
        log.info('dsh 桥接状态变化，向前端重发 HELLO', { status });
        broadcastHelloToFrontends();
      }),
    );
  }

  function start(): Promise<{ host: string; port: number }> {
    if (startPromise) return startPromise;

    startPromise = new Promise((resolve, reject) => {
      const server = createServer();
      httpServer = server;

      const socketServer = new WebSocketServer({ noServer: true });
      wss = socketServer;

      // 防御：任何 wss 级错误都只记日志，绝不让进程崩。
      socketServer.on('error', (err: Error) => {
        log.error('WebSocketServer 错误（已吞掉）', { error: errorMessage(err) });
      });

      socketServer.on('connection', (ws: WebSocket) => attachConnection(ws));

      server.on('upgrade', (req, socket, head) => {
        socketServer.handleUpgrade(req, socket, head, (ws) => {
          socketServer.emit('connection', ws, req);
        });
      });

      let listening = false;

      server.on('error', (err: Error) => {
        if (!listening) {
          // 典型为 EADDRINUSE：明确报错，绝不换端口。
          try {
            server.close();
          } catch {
            // 未监听成功时 close 可能抛错，忽略。
          }
          reject(translateListenError(err, deps.config.host, deps.config.port));
        } else {
          log.error('HTTP/WebSocket 服务运行期错误', { error: errorMessage(err) });
        }
      });

      server.once('listening', () => {
        listening = true;
        const address = server.address();
        const actualPort =
          address && typeof address === 'object' ? address.port : deps.config.port;

        attachBusSubscriptions();
        startHeartbeat(socketServer);

        log.info('WebSocket 服务已监听', {
          host: deps.config.host,
          port: actualPort,
          backendVersion,
        });
        resolve({ host: deps.config.host, port: actualPort });
      });

      // 只绑定本机回环地址（契约 5.5）。
      server.listen(deps.config.port, deps.config.host);
    });

    return startPromise;
  }

  function closeOneClient(ws: WebSocket): Promise<void> {
    return new Promise((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // 忽略
        }
        resolve();
      }, SHUTDOWN_GRACE_MS);
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        ws.close(1001, 'server shutdown');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;

    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    for (const unsubscribe of unsubs) {
      try {
        unsubscribe();
      } catch {
        // 忽略退订异常
      }
    }
    unsubs.length = 0;

    const socketServer = wss;
    const http = httpServer;

    if (socketServer) {
      const clients = [...socketServer.clients];
      await Promise.allSettled(clients.map((ws) => closeOneClient(ws)));
    }

    if (http) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          if (socketServer) {
            for (const ws of socketServer.clients) {
              try {
                ws.terminate();
              } catch {
                // 忽略
              }
            }
          }
          // terminate 后给事件循环一个 tick 收尾，再放行。
          setTimeout(finish, 200);
        }, SHUTDOWN_GRACE_MS);

        http.close(() => finish());
      });
    }

    if (socketServer) {
      try {
        socketServer.close();
      } catch {
        // 忽略
      }
    }

    bridgeSockets.clear();
    wss = null;
    httpServer = null;
  }

  function port(): number {
    if (httpServer) {
      const address = httpServer.address();
      if (address && typeof address === 'object') return address.port;
    }
    return deps.config.port;
  }

  function frontendClientCount(): number {
    if (!wss) return 0;
    let count = 0;
    for (const ws of wss.clients) {
      if (bridgeSockets.has(ws)) continue;
      if (ws.readyState === WebSocket.OPEN) count += 1;
    }
    return count;
  }

  return {
    start,
    stop,
    port,
    frontendClientCount,
    broadcastToFrontend,
  };
}
