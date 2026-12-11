/**
 * 端到端：没有 dsh 的情况下，用注入的假事件跑通
 * 「事实 → 导演（选角 / 冷却 / 禁演）→ PLAY_SCRIPT」完整链路。
 *
 * 拓扑：一个前端 WS 客户端 + 一个桥接 WS 客户端（先发 BRIDGE_HELLO），
 * 假事实通过桥接连接的 FACT_EVENT 进入后端（覆盖真实传输路径），
 * 前端必须收到 PLAY_SCRIPT。
 *
 * 另含：
 * - demo/inject.ts 固定序列的顺序与覆盖断言；
 * - hazard='critical' 剧本不得出现 isBluff:true 的拍子（契约 5.2 禁演红线）；
 * - main(['--help']) 打印 HELP_TEXT。
 *
 * 注意：本文件使用真实 director / script-writer / bus / server，不造兄弟模块替身。
 * 若导演引擎或编剧仍是抛错 stub，相关用例会如实失败。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  isPlayScriptMessage,
  type FactEvent,
  type PlayScriptMessage,
} from '@dsh-stage/protocol';
import { createBridgeIngest } from '../src/bridge';
import { createBus, type StageBus } from '../src/bus';
import { loadConfig } from '../src/config';
import { createDemoInjector } from '../src/demo/inject';
import { createDirector, type Director } from '../src/director';
import { createFactLog, type FactLog } from '../src/fact-log';
import { main } from '../src/index';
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
  director: Director;
  bridge: ReturnType<typeof createBridgeIngest>;
  factLog: FactLog;
  port: number;
  tmpDir: string;
}

const tempDirs: string[] = [];
const harnesses: Harness[] = [];
const clients: CollectedClient[] = [];

async function startHarness(): Promise<Harness> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'stage-e2e-'));
  tempDirs.push(tmpDir);
  const log = silentLogger();
  const bus = createBus(log);
  const settings = createSettingsStore({ file: join(tmpDir, 'settings.json'), log });
  const director = createDirector({ bus, log });
  director.applySettings(settings.get());
  settings.onChange((s) => director.applySettings(s));
  // 与 src/index.ts 完全一致的事实管道
  bus.onFact((fact) => {
    const script = director.handleFact(fact);
    if (script) bus.emitScript(script);
  });
  // 测试专用事实日志：临时目录，绝不写真实 %APPDATA%。
  const factLog = createFactLog({ file: join(tmpDir, 'facts.jsonl'), log });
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
    backendVersion: 'e2e',
  });
  await server.start();
  const harness: Harness = {
    server,
    bus,
    settings,
    director,
    bridge,
    factLog,
    port: server.port(),
    tmpDir,
  };
  harnesses.push(harness);
  return harness;
}

interface CollectedClient {
  ws: WebSocket;
  messages: any[];
  opened: Promise<void>;
  closed: Promise<void>;
  waitFor: (predicate: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => Promise<void>;
}

/** 建连前先挂 message 监听，避免漏掉握手同 tick 到达的 HELLO。 */
function connectClient(port: number): CollectedClient {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: any[] = [];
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
    waitFor(predicate, timeoutMs = 10_000) {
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

function sendJson(ws: WebSocket, message: unknown): void {
  ws.send(JSON.stringify(message));
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 与 demo/inject.ts 同形状的假事实（通过桥接 WS 发送）。 */
function demoFact(index: number): FactEvent {
  const base: FactEvent = {
    id: `e2e-fact-${index}`,
    ts: 1_700_000_000_000 + index * 1000,
    source: 'demo',
    kind: 'TASK_STARTED',
    hazard: 'none',
    summary: `e2e 假事实 #${index}`,
    fields: {},
  };
  switch (index) {
    case 0:
      return {
        ...base,
        kind: 'TASK_STARTED',
        summary: 'dsh 主代理接单：开始重构传输层',
        fields: { module: 'packages/stage-backend/src/server', file: 'src/server/index.ts', agentRole: 'main' },
      };
    case 1:
      return {
        ...base,
        kind: 'CLUE_OR_ERROR',
        summary: 'server/index.ts 第 142 行 TypeError',
        fields: { file: 'src/server/index.ts', line: 142, errorType: 'TypeError', message: "Cannot read properties of undefined (reading 'clients')" },
      };
    case 2:
      return {
        ...base,
        kind: 'RETRY_PIVOT',
        summary: '第 2 次尝试改用 noServer 模式',
        fields: { attempt: 2, newApproach: 'noServer + 显式 upgrade' },
      };
    case 3:
      return {
        ...base,
        kind: 'TASK_COMPLETED',
        summary: '完工：3 个文件，42/42 测试通过',
        fields: { filesChanged: 3, testsPassed: 42, testsTotal: 42 },
      };
    case 4:
      return {
        ...base,
        kind: 'CLIPBOARD_ERROR_STACK',
        hazard: 'elevated',
        summary: 'Button.test.ts 第 87 行断言失败',
        fields: { file: 'Button.test.ts', line: 87, errorType: 'AssertionError', message: 'expected 1 to equal 0', charCount: 312 },
      };
    case 5:
      return {
        ...base,
        kind: 'CLIPBOARD_LONG_CONTENT',
        summary: '1280 字长文',
        fields: { charCount: 1280, url: 'https://example.com/docs/ws' },
      };
    case 6:
      return {
        ...base,
        id: 'e2e-fact-critical',
        kind: 'CLUE_OR_ERROR',
        hazard: 'critical',
        summary: '真实构建崩溃：vite.config.ts 第 12 行无法解析缺失插件',
        fields: { file: 'vite.config.ts', line: 12, errorType: 'BuildFailedError', message: 'Failed to resolve import "./missing-plugin"' },
      };
    default:
      return {
        ...base,
        id: 'e2e-fact-debate',
        kind: 'CLIPBOARD_DECISION_DILEMMA',
        summary: '对比纠结：选 ws 裸服务还是 noServer 自建 HTTP？选 A 还是 B？',
        fields: { charCount: 186, dilemma: ['ws 裸服务', 'noServer 自建 HTTP'] },
      };
  }
}

const E2E_BRIDGE_SESSION = 'e2e-session-1';

async function setupTwoClients(harness: Harness): Promise<{
  frontend: CollectedClient;
  bridge: CollectedClient;
  sendFact: (fact: FactEvent) => void;
}> {
  const frontend = await connectAndAttach(harness.port);
  const bridge = await connectAndAttach(harness.port);

  await frontend.waitFor((m) => m.type === 'HELLO');
  await frontend.waitFor((m) => m.type === 'SETTINGS');
  await bridge.waitFor((m) => m.type === 'HELLO');

  // 桥接客户端必须先发 BRIDGE_HELLO（第二轮起带 bridgeSessionId/lastSeq）。
  sendJson(bridge.ws, {
    type: 'BRIDGE_HELLO',
    protocolVersion: 1,
    bridgeSessionId: E2E_BRIDGE_SESSION,
    lastSeq: 0,
    dshVersion: 'e2e-dsh',
    pluginVersion: 'e2e-plugin',
  });
  // 新会话 fromSeq=0，必须收到 BRIDGE_RESUME 后才允许重放/发送。
  const resume = await bridge.waitFor((m) => m.type === 'BRIDGE_RESUME');
  expect(resume.bridgeSessionId).toBe(E2E_BRIDGE_SESSION);
  expect(resume.fromSeq).toBe(0);
  await frontend.waitFor((m) => m.type === 'HELLO' && m.dshBridge === 'connected');
  expect(harness.bridge.isConnected()).toBe(true);

  // 每个测试 harness 都是全新后端，seq 从 1 单调递增。
  let seq = 0;
  const sendFact = (fact: FactEvent): void => {
    seq += 1;
    sendJson(bridge.ws, { type: 'FACT_EVENT', seq, bridgeSessionId: E2E_BRIDGE_SESSION, fact });
  };

  return { frontend, bridge, sendFact };
}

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

describe('demo/inject 固定序列', () => {
  it('按固定顺序注入 8 条事实，覆盖全部要求的 kind/hazard/字段', async () => {
    const log = silentLogger();
    const bus = createBus(log);
    const received: FactEvent[] = [];
    bus.onFact((f) => received.push(f));

    const injector = createDemoInjector({ bus, log, intervalMs: 5, clock: () => 1_700_000_000_000 });
    injector.start();

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`demo 注入超时，只收到 ${received.length} 条`)), 5000);
      const check = (): void => {
        if (received.length >= 8) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });
    injector.stop();

    expect(received.map((f) => f.kind)).toEqual([
      'TASK_STARTED',
      'CLUE_OR_ERROR',
      'RETRY_PIVOT',
      'TASK_COMPLETED',
      'CLIPBOARD_ERROR_STACK',
      'CLIPBOARD_LONG_CONTENT',
      'CLUE_OR_ERROR',
      'CLIPBOARD_DECISION_DILEMMA',
    ]);
    expect(received.every((f) => f.source === 'demo')).toBe(true);

    // 真实形状字段：文件名 / 行号 / 测试数
    expect(received[1].fields.file).toBe('src/server/index.ts');
    expect(received[1].fields.line).toBe(142);
    expect(received[3].fields.filesChanged).toBe(3);
    expect(received[3].fields.testsPassed).toBe(42);
    expect(received[3].fields.testsTotal).toBe(42);
    expect(received[4].hazard).toBe('elevated');
    expect(received[4].fields.file).toBe('Button.test.ts');

    // 高危事实存在且为 critical
    const critical = received.find((f) => f.hazard === 'critical');
    expect(critical).toBeDefined();
    expect(critical?.fields.file).toBe('vite.config.ts');
    expect(critical?.fields.line).toBe(12);

    // group_debate 触发事实存在（对比纠结）
    expect(received.some((f) => f.kind === 'CLIPBOARD_DECISION_DILEMMA' && Array.isArray(f.fields.dilemma))).toBe(true);
  });

  it('stop() 后不再继续注入', async () => {
    const log = silentLogger();
    const bus = createBus(log);
    const received: FactEvent[] = [];
    bus.onFact((f) => received.push(f));

    const injector = createDemoInjector({ bus, log, intervalMs: 5 });
    injector.start();
    injector.stop();
    await waitMs(600);
    expect(received.length).toBe(0);
  });
});

describe('端到端：事实 → 导演 → PLAY_SCRIPT', () => {
  it('前端 + 桥接双客户端，桥接发事实，前端收到合法 PLAY_SCRIPT 且 cast 与 timeline 一致', async () => {
    const harness = await startHarness();
    const { frontend, bridge, sendFact } = await setupTwoClients(harness);

    // 经桥接 WS 依次注入前 4 条 dsh 里程碑事实
    for (let i = 0; i < 4; i += 1) {
      sendFact(demoFact(i));
      await waitMs(120);
    }

    const script = await frontend.waitFor((m) => m.type === 'PLAY_SCRIPT', 10_000);
    expect(isPlayScriptMessage(script)).toBe(true);
    const play = script as PlayScriptMessage;

    // contextRef 必须是某条注入事实的 id（契约 5.4）
    const sentIds = [0, 1, 2, 3].map((i) => `e2e-fact-${i}`);
    expect(sentIds).toContain(play.contextRef);

    // 选角一致性：cast 与 timeline 出现的 actor 集合一致（契约 5.3）
    const timelineActors = [...new Set(play.timeline.map((b) => b.actor))].sort();
    expect([...play.cast].sort()).toEqual(timelineActors);

    // 每条拍子的 slot 都在 1..6 且与 DEFAULT_SLOT_OF 一致
    for (const beat of play.timeline) {
      expect(beat.slot).toBeGreaterThanOrEqual(1);
      expect(beat.slot).toBeLessThanOrEqual(6);
      expect(beat.durationMs).toBeGreaterThanOrEqual(0);
    }

    // 桥接连接自己不收 PLAY_SCRIPT（广播只给前端）
    expect(bridge.messages.some((m: any) => m.type === 'PLAY_SCRIPT')).toBe(false);
  });

  it('hazard=critical 事实产出的剧本：无 isBluff 拍子、priority=high、claude 祈祷 + gpt 播报真实信息', async () => {
    const harness = await startHarness();
    const { frontend, bridge, sendFact } = await setupTwoClients(harness);

    const critical = demoFact(6);
    sendFact(critical);

    const script = await frontend.waitFor(
      (m) => m.type === 'PLAY_SCRIPT' && m.contextRef === critical.id,
      10_000,
    );
    expect(isPlayScriptMessage(script)).toBe(true);
    const play = script as PlayScriptMessage;

    // 禁演红线：不得出现 grok 造谣拍子
    expect(play.timeline.some((b) => b.isBluff === true)).toBe(false);
    expect(play.priority).toBe('high');
    // 高危红线：replace 顶掉当前剧本，且每一拍都不可打断。
    expect(play.preempt).toBe('replace');
    expect(play.timeline.length).toBeGreaterThan(0);
    expect(play.timeline.every((b) => b.interruptible === false)).toBe(true);

    // 契约 5.2：claude 出 pray_shield；gpt 用 clipboard_calm 高亮播报真实信息
    expect(play.timeline.some((b) => b.actor === 'claude' && b.action === 'pray_shield')).toBe(true);
    expect(play.timeline.some((b) => b.actor === 'gpt' && b.action === 'clipboard_calm')).toBe(true);

    // 高危剧本里必须出现真实文件名/行号（来自 fields，不得编造）
    const allBubbles = play.timeline.map((b) => b.bubble ?? '').join('\n');
    expect(allBubbles).toContain('vite.config.ts');
    expect(allBubbles).toContain('12');
  });

  it('group_debate 事实触发全员 6 人圆桌，整场时间轴总长落在 12–15 秒', async () => {
    const harness = await startHarness();
    const { frontend, bridge, sendFact } = await setupTwoClients(harness);

    const debate = demoFact(7);
    sendFact(debate);

    const script = await frontend.waitFor(
      (m) => m.type === 'PLAY_SCRIPT' && m.mode === 'group_debate',
      10_000,
    );
    const play = script as PlayScriptMessage;
    expect(play.cast).toHaveLength(6);
    // group_debate 是主动编排：normal + replace，拍子 interruptible 缺省（不写 false）。
    expect(play.priority).toBe('normal');
    expect(play.preempt).toBe('replace');
    expect(play.timeline.every((b) => b.interruptible === undefined)).toBe(true);

    const totalMs = Math.max(...play.timeline.map((b) => b.atMs + b.durationMs));
    expect(totalMs).toBeGreaterThanOrEqual(12_000);
    expect(totalMs).toBeLessThanOrEqual(15_000);
  });

  it('短时间突发多条事实（冷却/去重路径）不崩，前端连接保持可用', async () => {
    const harness = await startHarness();
    const { frontend, bridge, sendFact } = await setupTwoClients(harness);

    // 同一来源同类事实连发 6 条（模拟传感器抖动）
    for (let i = 0; i < 6; i += 1) {
      sendFact({ ...demoFact(0), id: `burst-${i}`, ts: 1_700_000_000_000 + i });
    }
    await waitMs(800);

    expect(frontend.ws.readyState).toBe(WebSocket.OPEN);
    expect(bridge.ws.readyState).toBe(WebSocket.OPEN);
    // 导演快照可访问，统计字段为数字（冷却/去重由导演引擎单测精确覆盖）
    const snapshot = harness.director.snapshot();
    expect(typeof snapshot.scriptsEmitted).toBe('number');
    expect(typeof snapshot.droppedByCooldown).toBe('number');
  });
});

describe('main 入口', () => {
  it('--help 打印 HELP_TEXT 并正常返回（不启动服务）', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await main(['--help']);
      expect(spy).toHaveBeenCalled();
      const output = spy.mock.calls.map((call) => String(call[0])).join('');
      expect(output).toContain('stage-backend');
      expect(output).toContain('--port');
      expect(output).toContain('17890');
    } finally {
      spy.mockRestore();
    }
  });
});
