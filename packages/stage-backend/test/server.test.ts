/**
 * 传输层 server 测试（契约 5.5）：
 * - 连上先收 HELLO + SETTINGS(snapshot)，顺序正确；
 * - 非法 JSON / 未知 type / 前端发 FACT_EVENT 都不崩且被丢弃；
 * - SETTINGS_CHANGED 往返并广播给所有前端；
 * - 桥接连接发 FACT_EVENT 能进入 bus；
 * - 桥接消息不外泄给前端，桥接状态变化向前端重发 HELLO；
 * - stop() 关闭所有 socket 并释放端口；
 * - 端口被占用时 start() 明确失败，绝不偷偷换端口。
 *
 * 说明：harness 使用真实的 bus / settings / director / bridge / server，
 * 不造兄弟模块替身。导演引擎若仍是抛错 stub，相关用例会如实失败。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  ACTOR_IDS,
  DEFAULT_STAGE_SETTINGS,
  KNOWN_ACTIONS,
  QUICK_ACTION_IDS,
  STAGE_MODES,
  type FactEvent,
  type StageSettings,
} from '@dsh-stage/protocol';
import { createBridgeIngest, type BridgeIngest } from '../src/bridge';
import { createBus, type StageBus } from '../src/bus';
import { loadConfig } from '../src/config';
import { createDirector, type Director } from '../src/director';
import { createFactLog, type FactLog } from '../src/fact-log';
import { createLogger, type Logger } from '../src/logger';
import { createStageServer, type StageServer } from '../src/server';
import { createSettingsStore, type SettingsStore } from '../src/settings';

function silentLogger(): Logger {
  const noop = (): void => {};
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  };
  return logger;
}

interface Harness {
  server: StageServer;
  bus: StageBus;
  settings: SettingsStore;
  bridge: BridgeIngest;
  factLog: FactLog;
  director: Director;
  port: number;
  tmpDir: string;
}

const tempDirs: string[] = [];
const harnesses: Harness[] = [];
const clients: CollectedClient[] = [];

async function startHarness(options: { factLogEnabled?: boolean } = {}): Promise<Harness> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'stage-server-'));
  tempDirs.push(tmpDir);
  const log = silentLogger();
  const bus = createBus(log);
  const settings = createSettingsStore({ file: join(tmpDir, 'settings.json'), log });
  const director = createDirector({ bus, log });
  director.applySettings(settings.get());
  settings.onChange((s) => director.applySettings(s));
  // 与 index.ts 相同的事实管道装配（导演返回剧本才发 bus）。
  bus.onFact((fact) => {
    const script = director.handleFact(fact);
    if (script) bus.emitScript(script);
  });
  // 测试专用事实日志：落在临时目录，绝不写真实 %APPDATA%。
  // factLogEnabled=false 时构造关闭实例（不创建文件），用于 HELLO 能力位断言。
  const factLog = createFactLog({
    file: join(tmpDir, 'facts.jsonl'),
    enabled: options.factLogEnabled !== false,
    log,
  });
  const bridge = createBridgeIngest({ bus, log, factLog });
  const config = { ...loadConfig([]), port: 0 };
  const server = createStageServer({
    config,
    bus,
    director,
    settings,
    bridge,
    log,
    sensorIds: ['clipboard', 'window-activity'],
    factLogEnabled: factLog.enabled,
    backendVersion: 'test-1.0.0',
  });
  await server.start();
  const harness: Harness = {
    server,
    bus,
    settings,
    bridge,
    factLog,
    director,
    port: server.port(),
    tmpDir,
  };
  harnesses.push(harness);
  return harness;
}

interface CollectedClient {
  ws: WebSocket;
  messages: unknown[];
  opened: Promise<void>;
  closed: Promise<void>;
  waitFor: (predicate: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => Promise<void>;
}

/**
 * 建连并立刻挂好 message 监听（必须在 open 之前，否则服务端在握手同 tick
 * 发出的 HELLO 可能在监听注册前到达而丢失），然后再等 open。
 */
function connectClient(port: number): CollectedClient {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: unknown[] = [];
  const waiters: Array<{
    predicate: (m: any) => boolean;
    resolve: (m: any) => void;
    timer: NodeJS.Timeout;
  }> = [];

  ws.on('message', (data) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString('utf8'));
    } catch {
      parsed = { __raw: data.toString('utf8') };
    }
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter.predicate(parsed)) {
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      }
    }
  });

  const opened = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 3000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const closed = new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
  });

  const client: CollectedClient = {
    ws,
    messages,
    opened,
    closed,
    waitFor(predicate, timeoutMs = 3000) {
      const existing = messages.find((m) => predicate(m));
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`waitFor 超时，最近消息：${JSON.stringify(messages.slice(-5))}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
  clients.push(client);
  return client;
}

async function connectAndAttach(port: number): Promise<CollectedClient> {
  const client = connectClient(port);
  await client.opened;
  return client;
}

function makeFact(overrides: Partial<FactEvent> = {}): FactEvent {
  return {
    id: 'fact_test_1',
    ts: Date.now(),
    source: 'demo',
    kind: 'TASK_STARTED',
    hazard: 'none',
    summary: '测试事实：开始重构传输层',
    fields: { module: 'packages/stage-backend', file: 'src/server/index.ts', line: 1 },
    ...overrides,
  };
}

function sendJson(ws: WebSocket, message: unknown): void {
  ws.send(JSON.stringify(message));
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.close();
    } catch {
      // 忽略
    }
  }
  for (const harness of harnesses.splice(0)) {
    try {
      await harness.server.stop();
    } catch {
      // 忽略
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('StageServer 连接握手', () => {
  it('前端连上立刻收到 HELLO，再收到 SETTINGS(snapshot)，字段符合协议', async () => {
    const harness = await startHarness();
    const client = await connectAndAttach(harness.port);

    const hello = await client.waitFor((m) => m.type === 'HELLO');
    expect(hello.protocolVersion).toBe(1);
    expect(hello.backendVersion).toBe('test-1.0.0');
    expect(hello.serverTime).toEqual(expect.any(Number));
    expect(hello.dshBridge).toBe('absent');
    expect(hello.sensors).toEqual(['clipboard', 'window-activity']);

    const settingsMsg = await client.waitFor((m) => m.type === 'SETTINGS');
    expect(settingsMsg.reason).toBe('snapshot');
    expect(settingsMsg.settings).toEqual(DEFAULT_STAGE_SETTINGS);

    // 顺序必须是 HELLO 在前、SETTINGS 在后
    expect(client.messages.map((m: any) => m.type).slice(0, 2)).toEqual(['HELLO', 'SETTINGS']);
  });
});

describe('StageServer 非法消息容错', () => {
  it('非法 JSON / 未知 type / 前端发 FACT_EVENT 都被丢弃，连接仍然可用', async () => {
    const harness = await startHarness();
    const client = await connectAndAttach(harness.port);
    await client.waitFor((m) => m.type === 'HELLO');
    await client.waitFor((m) => m.type === 'SETTINGS');

    const factHandler = vi.fn();
    harness.bus.onFact(factHandler);

    // 1) 非法 JSON
    client.ws.send('{ this is not json,,,');
    // 2) 合法 JSON 但未知 type
    sendJson(client.ws, { type: 'WHATEVER', hello: 1 });
    // 3) 前端连接（未 BRIDGE_HELLO）发 FACT_EVENT
    sendJson(client.ws, { type: 'FACT_EVENT', fact: makeFact() });

    await waitMs(200);
    expect(factHandler).not.toHaveBeenCalled();
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    // 连接仍可正常处理 SETTINGS_CHANGED，证明进程/连接没崩
    const next: StageSettings = { ...DEFAULT_STAGE_SETTINGS, alwaysOnTop: false };
    sendJson(client.ws, {
      type: 'STAGE_EVENT',
      event: 'SETTINGS_CHANGED',
      payload: { settings: next },
    });
    const changed = await client.waitFor(
      (m) => m.type === 'SETTINGS' && m.reason === 'changed',
    );
    expect(changed.settings.alwaysOnTop).toBe(false);
    expect(harness.settings.get().alwaysOnTop).toBe(false);
  });

  it('非法 STAGE_EVENT 被丢弃且不影响后续消息', async () => {
    const harness = await startHarness();
    const client = await connectAndAttach(harness.port);
    await client.waitFor((m) => m.type === 'HELLO');

    sendJson(client.ws, { type: 'STAGE_EVENT', event: 'NOT_A_REAL_EVENT' });
    sendJson(client.ws, { type: 'STAGE_EVENT', event: 'SETTINGS_CHANGED' }); // 缺 settings

    await waitMs(150);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    const next: StageSettings = { ...DEFAULT_STAGE_SETTINGS, edgeAutoHide: false };
    sendJson(client.ws, {
      type: 'STAGE_EVENT',
      event: 'SETTINGS_CHANGED',
      payload: { settings: next },
    });
    const changed = await client.waitFor(
      (m) => m.type === 'SETTINGS' && m.reason === 'changed',
    );
    expect(changed.settings.edgeAutoHide).toBe(false);
  });
});

describe('SETTINGS_CHANGED 往返与广播', () => {
  it('一个前端改设置，所有前端收到 changed 广播，store 与 director 同步', async () => {
    const harness = await startHarness();
    const a = await connectAndAttach(harness.port);
    const b = await connectAndAttach(harness.port);
    await Promise.all([
      a.waitFor((m) => m.type === 'HELLO'),
      b.waitFor((m) => m.type === 'HELLO'),
    ]);
    await Promise.all([
      a.waitFor((m) => m.type === 'SETTINGS'),
      b.waitFor((m) => m.type === 'SETTINGS'),
    ]);

    const next: StageSettings = {
      ...DEFAULT_STAGE_SETTINGS,
      chatterLevel: 'quiet',
      clipboardWatch: false,
    };
    sendJson(a.ws, {
      type: 'STAGE_EVENT',
      event: 'SETTINGS_CHANGED',
      payload: { settings: next },
    });

    const [msgA, msgB] = await Promise.all([
      a.waitFor((m) => m.type === 'SETTINGS' && m.reason === 'changed'),
      b.waitFor((m) => m.type === 'SETTINGS' && m.reason === 'changed'),
    ]);
    expect(msgA.settings).toEqual(next);
    expect(msgB.settings).toEqual(next);

    expect(harness.settings.get()).toEqual(next);
    expect(harness.director.getSettings()).toEqual(next);
  });
});

describe('桥接连接', () => {
  it('BRIDGE_HELLO 后回 BRIDGE_RESUME，连接被标记，FACT_EVENT 进入 bus 并落盘，bridge 状态为 connected', async () => {
    const harness = await startHarness();
    const bridgeClient = await connectAndAttach(harness.port);
    await bridgeClient.waitFor((m) => m.type === 'HELLO');

    sendJson(bridgeClient.ws, {
      type: 'BRIDGE_HELLO',
      protocolVersion: 1,
      bridgeSessionId: 'sess-server-1',
      lastSeq: 0,
      dshVersion: '0.1.0-nightly',
      pluginVersion: '0.2.0',
    });

    // 新会话无历史：BRIDGE_RESUME.fromSeq 必须为 0。
    const resume = await bridgeClient.waitFor(
      (m) => m.type === 'BRIDGE_RESUME' && m.bridgeSessionId === 'sess-server-1',
    );
    expect(resume.fromSeq).toBe(0);
    await waitMs(50);

    expect(harness.bridge.isConnected()).toBe(true);
    expect(harness.bridge.info()).toEqual({
      dshVersion: '0.1.0-nightly',
      pluginVersion: '0.2.0',
    });

    const received: FactEvent[] = [];
    harness.bus.onFact((f) => received.push(f));

    const fact = makeFact({ id: 'fact_bridge_1', kind: 'CLUE_OR_ERROR' });
    sendJson(bridgeClient.ws, {
      type: 'FACT_EVENT',
      seq: 1,
      bridgeSessionId: 'sess-server-1',
      fact,
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('桥接事实未进入 bus')), 3000);
      const check = (): void => {
        if (received.length > 0) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });
    expect(received[0]).toEqual(fact);

    // 事实日志落盘：记录带 seq/session，且只含 FactEvent 字段。
    const records = harness.factLog.records();
    expect(records).toHaveLength(1);
    expect(records[0].seq).toBe(1);
    expect(records[0].bridgeSessionId).toBe('sess-server-1');
    expect(records[0].id).toBe('fact_bridge_1');
  });

  it('桥接消息绝不外泄给前端；桥接状态变化时前端收到 HELLO 重发', async () => {
    const harness = await startHarness();
    const frontend = await connectAndAttach(harness.port);
    await frontend.waitFor((m) => m.type === 'HELLO');
    await frontend.waitFor((m) => m.type === 'SETTINGS');

    const bridgeClient = await connectAndAttach(harness.port);
    await bridgeClient.waitFor((m) => m.type === 'HELLO');

    sendJson(bridgeClient.ws, {
      type: 'BRIDGE_HELLO',
      protocolVersion: 1,
      bridgeSessionId: 'sess-leak',
      lastSeq: 0,
    });
    await bridgeClient.waitFor((m) => m.type === 'BRIDGE_RESUME');

    // 前端应收到桥接状态变化后的 HELLO 重发，且 dshBridge=connected
    const helloResend = await frontend.waitFor(
      (m) => m.type === 'HELLO' && m.dshBridge === 'connected',
    );
    expect(helloResend).toBeTruthy();

    // 桥接发事实（可能触发剧本广播，PLAY_SCRIPT 允许给前端）
    sendJson(bridgeClient.ws, {
      type: 'FACT_EVENT',
      seq: 1,
      bridgeSessionId: 'sess-leak',
      fact: makeFact({ id: 'fact_leak_check' }),
    });
    await waitMs(300);

    const leakedToFrontend = frontend.messages.filter(
      (m: any) =>
        m.type === 'FACT_EVENT' ||
        m.type === 'BRIDGE_HELLO' ||
        m.type === 'BRIDGE_RESUME',
    );
    expect(leakedToFrontend).toHaveLength(0);

    // 桥接连接自己也不收前端广播（如 PLAY_SCRIPT / SETTINGS changed）
    const leakedToBridge = bridgeClient.messages.filter(
      (m: any) => m.type === 'PLAY_SCRIPT' || (m.type === 'SETTINGS' && m.reason === 'changed'),
    );
    expect(leakedToBridge).toHaveLength(0);
  });

  it('最后一条桥接连接断开后，bridge 回到 absent 并向前端重发 HELLO', async () => {
    const harness = await startHarness();
    const frontend = await connectAndAttach(harness.port);
    await frontend.waitFor((m) => m.type === 'HELLO');

    const bridgeClient = await connectAndAttach(harness.port);
    await bridgeClient.waitFor((m) => m.type === 'HELLO');
    sendJson(bridgeClient.ws, {
      type: 'BRIDGE_HELLO',
      protocolVersion: 1,
      bridgeSessionId: 'sess-disconnect',
      lastSeq: 0,
    });
    await bridgeClient.waitFor((m) => m.type === 'BRIDGE_RESUME');
    await frontend.waitFor((m) => m.type === 'HELLO' && m.dshBridge === 'connected');

    await bridgeClient.close();
    await waitMs(150);

    expect(harness.bridge.isConnected()).toBe(false);
    const helloAbsent = await frontend.waitFor(
      (m) => m.type === 'HELLO' && m.dshBridge === 'absent',
    );
    expect(helloAbsent).toBeTruthy();
  });
});

describe('HELLO 能力位（第二轮）', () => {
  it('capabilities 如实填充协议常量；features.eventBackfill/interruptibleBeats 恒 true、factLog 反映开关', async () => {
    const harness = await startHarness();
    const client = await connectAndAttach(harness.port);
    const hello = await client.waitFor((m) => m.type === 'HELLO');

    expect(hello.capabilities).toBeDefined();
    expect(hello.capabilities.stageModes).toEqual([...STAGE_MODES]);
    expect(hello.capabilities.actors).toEqual([...ACTOR_IDS]);
    expect(hello.capabilities.quickActionIds).toEqual([...QUICK_ACTION_IDS]);
    expect(hello.capabilities.actions).toEqual([...KNOWN_ACTIONS]);
    expect(hello.capabilities.features).toEqual({
      eventBackfill: true,
      interruptibleBeats: true,
      factLog: true,
      // 诊断模式默认关（后端没设 STAGE_DIAG=1）。
      // 开着时前端会主动切角色、主动播动作，所以必须默认 false。
      diag: false,
    });
    // 初始无 dsh 桥接
    expect(hello.dshBridge).toBe('absent');
    // 能力位词表非空且与协议常量长度一致（防漏填）
    expect(hello.capabilities.stageModes).toHaveLength(STAGE_MODES.length);
    expect(hello.capabilities.actors).toHaveLength(ACTOR_IDS.length);
    expect(hello.capabilities.quickActionIds).toHaveLength(QUICK_ACTION_IDS.length);
    expect(hello.capabilities.actions).toHaveLength(KNOWN_ACTIONS.length);
  });

  it('--no-fact-log 等价关闭时 features.factLog=false，其余能力位保持不变', async () => {
    const harness = await startHarness({ factLogEnabled: false });
    const client = await connectAndAttach(harness.port);
    const hello = await client.waitFor((m) => m.type === 'HELLO');

    expect(hello.capabilities.features.factLog).toBe(false);
    expect(hello.capabilities.features.eventBackfill).toBe(true);
    expect(hello.capabilities.features.interruptibleBeats).toBe(true);
    expect(hello.capabilities.stageModes).toEqual([...STAGE_MODES]);
    expect(hello.capabilities.actors).toEqual([...ACTOR_IDS]);
  });

  it('STAGE_DIAG=1 时 features.diag=true（前端据此开自动巡检）', async () => {
    // ⚠️ 这条断言依赖**进程环境变量**，所以必须直接起一个带该变量的后端进程，
    // 不能靠测试内的 createStageServer（它读的是当前进程的环境）。
    const previous = process.env.STAGE_DIAG;
    process.env.STAGE_DIAG = '1';
    try {
      const harness = await startHarness();
      const client = await connectAndAttach(harness.port);
      const hello = await client.waitFor((m) => m.type === 'HELLO');
      expect(hello.capabilities.features.diag).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.STAGE_DIAG;
      else process.env.STAGE_DIAG = previous;
    }
  });
});

describe('stop 与端口', () => {
  it('stop() 关闭所有 socket 并释放端口（之后新连接被拒绝）', async () => {
    const harness = await startHarness();
    const client = await connectAndAttach(harness.port);
    await client.waitFor((m) => m.type === 'HELLO');
    const port = harness.port;

    await harness.server.stop();
    await client.closed;
    expect(client.ws.readyState).toBe(WebSocket.CLOSED);
    expect(harness.server.frontendClientCount()).toBe(0);

    const connectError = await new Promise<Error>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(new Error('端口仍可连接，stop 未释放'));
      });
      socket.once('error', (err) => resolve(err));
    });
    expect((connectError as NodeJS.ErrnoException).code).toBe('ECONNREFUSED');

    // stop 幂等
    await expect(harness.server.stop()).resolves.toBeUndefined();
  });

  it('端口被占用时 start() 明确失败且不换端口', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const usedPort = (blocker.address() as net.AddressInfo).port;

    const tmpDir = mkdtempSync(join(tmpdir(), 'stage-port-'));
    tempDirs.push(tmpDir);
    const log = silentLogger();
    const bus = createBus(log);
    const settings = createSettingsStore({ file: join(tmpDir, 'settings.json'), log });
    const director = createDirector({ bus, log });
    const bridge = createBridgeIngest({ bus, log });
    const config = { ...loadConfig([]), port: usedPort };
    const server = createStageServer({
      config,
      bus,
      director,
      settings,
      bridge,
      log,
      sensorIds: [],
      factLogEnabled: false,
    });

    await expect(server.start()).rejects.toThrow(/端口.*已被占用|EADDRINUSE/);
    expect(server.port()).toBe(usedPort);

    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  });
});
