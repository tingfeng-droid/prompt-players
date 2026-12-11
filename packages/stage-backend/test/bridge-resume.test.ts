/**
 * 桥接序号 / 去重 / 跳号 / 断线回填测试（第二轮新增，ROUND2-CONTRACT §4.3）：
 *
 * 单元层（createBridgeIngest）：
 * - 按 (bridgeSessionId, seq) 去重，重复丢弃并记 debug；
 * - 不同 session 的相同 seq 互不影响；
 * - 允许跳号：seq > lastSeq+1 接受、更新最大 seq、只记 warn；乱序补洞也接受；
 * - registerHello 返回 fromSeq=该 session 已收最大 seq（忽略插件自报 lastSeq）；
 * - 后端重启后从事实日志恢复 maxSeq 与去重集合；session 不匹配历史时 fromSeq=0；
 * - 事实日志关闭时退化为纯内存去重，仍可用。
 *
 * 传输层（真实 WS + 真实 dist 同源 server）：
 * - BRIDGE_HELLO 后必回 BRIDGE_RESUME{bridgeSessionId, fromSeq}；
 * - 后端重启（新 server/新 bridge，共享同一 facts.jsonl）后同 session 重连，
 *   fromSeq 从日志恢复；插件重放的旧 seq 被去重，新 seq 正常进入 bus 并落盘；
 * - BRIDGE_RESUME 只发给桥接连接，绝不转发给前端。
 *
 * 全部文件落在 os.tmpdir()，不写真实 %APPDATA%。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { FactEvent, FactEventMessage } from '@dsh-stage/protocol';
import { createBridgeIngest, type BridgeIngest } from '../src/bridge';
import { createBus, type StageBus } from '../src/bus';
import { loadConfig } from '../src/config';
import { createDirector, type Director } from '../src/director';
import { createFactLog, type FactLog } from '../src/fact-log';
import type { Logger } from '../src/logger';
import { createStageServer, type StageServer } from '../src/server';
import { createSettingsStore, type SettingsStore } from '../src/settings';
import { makeFact } from './fixtures/facts';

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

interface RecordingLogger extends Logger {
  warns: Array<{ msg: string; meta?: unknown }>;
  debugs: Array<{ msg: string; meta?: unknown }>;
}

function recordingLogger(): RecordingLogger {
  const warns: Array<{ msg: string; meta?: unknown }> = [];
  const debugs: Array<{ msg: string; meta?: unknown }> = [];
  const logger: RecordingLogger = {
    warns,
    debugs,
    debug: (msg, meta) => debugs.push({ msg, meta }),
    info: () => undefined,
    warn: (msg, meta) => warns.push({ msg, meta }),
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

const tempDirs: string[] = [];
const harnesses: WsHarness[] = [];
const clients: WsClient[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stage-resume-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const c of clients.splice(0)) {
    try {
      await c.close();
    } catch {
      // 忽略
    }
  }
  for (const h of harnesses.splice(0)) {
    try {
      await h.server.stop();
    } catch {
      // 忽略
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function factMessage(seq: number, session: string, fact: FactEvent = makeFact()): FactEventMessage {
  return { type: 'FACT_EVENT', seq, bridgeSessionId: session, fact };
}

// ---------- 单元层 ----------

describe('bridge 去重 / 跳号 / 序号', () => {
  it('同一 (session, seq) 重复到达只投递一次，重复记 debug', () => {
    const log = recordingLogger();
    const bus = createBus(log);
    const bridge = createBridgeIngest({ bus, log });
    const received: FactEvent[] = [];
    bus.onFact((f) => received.push(f));

    const r1 = bridge.ingestMessage(factMessage(1, 'S', makeFact({ id: 'a' })));
    const r2 = bridge.ingestMessage(factMessage(1, 'S', makeFact({ id: 'a' })));

    expect(r1.accepted).toBe(true);
    expect(r1.reason).toBe('accepted');
    expect(r2.accepted).toBe(false);
    expect(r2.reason).toBe('duplicate');
    expect(received).toHaveLength(1);
    expect(log.debugs.some((d) => d.msg.includes('重复'))).toBe(true);
  });

  it('不同 session 的相同 seq 互不影响，各自投递', () => {
    const log = silentLogger();
    const bus = createBus(log);
    const bridge = createBridgeIngest({ bus, log });
    const received: string[] = [];
    bus.onFact((f) => received.push(f.id));

    bridge.ingestMessage(factMessage(1, 'S1', makeFact({ id: 'one' })));
    bridge.ingestMessage(factMessage(1, 'S2', makeFact({ id: 'two' })));

    expect(received.sort()).toEqual(['one', 'two']);
    expect(bridge.maxSeqOf('S1')).toBe(1);
    expect(bridge.maxSeqOf('S2')).toBe(1);
  });

  it('跳号容忍：seq=3 接在 1 后接受并 warn，随后补 seq=2 也接受，maxSeq=3', () => {
    const log = recordingLogger();
    const bus = createBus(log);
    const bridge = createBridgeIngest({ bus, log });
    const received: number[] = [];
    bus.onFact((f) => received.push(f.ts));

    bridge.ingestMessage(factMessage(1, 'S', makeFact({ id: 'f1', ts: 100 })));
    const gap = bridge.ingestMessage(factMessage(3, 'S', makeFact({ id: 'f3', ts: 300 })));
    expect(gap.accepted).toBe(true);
    expect(log.warns.some((w) => w.msg.includes('跳号'))).toBe(true);
    expect(bridge.maxSeqOf('S')).toBe(3);

    // 乱序补洞：seq=2 不重复，接受；max 不回退
    const fill = bridge.ingestMessage(factMessage(2, 'S', makeFact({ id: 'f2', ts: 200 })));
    expect(fill.accepted).toBe(true);
    expect(bridge.maxSeqOf('S')).toBe(3);
    expect(received).toHaveLength(3);
  });

  it('registerHello 返回该 session 已收最大 seq；插件自报 lastSeq 不影响 fromSeq', () => {
    const bridge = createBridgeIngest({ bus: createBus(silentLogger()), log: silentLogger() });
    expect(bridge.registerHello('S', 0)).toBe(0);

    bridge.ingestMessage(factMessage(1, 'S'));
    bridge.ingestMessage(factMessage(2, 'S'));
    // 插件自报 lastSeq=999（异常/误导）也不能抬高后端 fromSeq
    expect(bridge.registerHello('S', 999)).toBe(2);
  });

  it('非法 FACT_EVENT 消息被拒且不投递', () => {
    const log = silentLogger();
    const bus = createBus(log);
    const bridge = createBridgeIngest({ bus, log });
    let count = 0;
    bus.onFact(() => {
      count += 1;
    });

    const bad = { type: 'FACT_EVENT', seq: 0, bridgeSessionId: 'S', fact: makeFact() } as unknown as FactEventMessage;
    const result = bridge.ingestMessage(bad);
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('invalid');
    expect(count).toBe(0);
  });

  it('事实日志关闭时退化为纯内存去重，registerHello 仍可用', () => {
    const bridge = createBridgeIngest({ bus: createBus(silentLogger()), log: silentLogger(), factLog: null });
    bridge.ingestMessage(factMessage(1, 'S'));
    expect(bridge.registerHello('S', 1)).toBe(1);
    expect(bridge.ingestMessage(factMessage(1, 'S')).reason).toBe('duplicate');
  });
});

describe('bridge 重启后从事实日志恢复', () => {
  it('新 bridge 实例共享同一 facts.jsonl：fromSeq 恢复为最大 seq，旧 seq 去重', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');

    const log1 = silentLogger();
    const fl1 = createFactLog({ file, log: log1 });
    const bus1 = createBus(log1);
    const b1 = createBridgeIngest({ bus: bus1, log: log1, factLog: fl1 });
    b1.ingestMessage(factMessage(1, 'S', makeFact({ id: 'a' })));
    b1.ingestMessage(factMessage(2, 'S', makeFact({ id: 'b' })));
    expect(fl1.records()).toHaveLength(2);

    // 模拟后端重启：全新 FactLog（从文件读回）+ 全新 bridge（内存为空）
    const log2 = silentLogger();
    const fl2 = createFactLog({ file, log: log2 });
    const bus2 = createBus(log2);
    const b2 = createBridgeIngest({ bus: bus2, log: log2, factLog: fl2 });

    expect(b2.registerHello('S', 0)).toBe(2);
    expect(b2.maxSeqOf('S')).toBe(2);

    // 重放旧 seq 1/2：恢复的去重集合应拦下，不重复投递、不重复落盘
    const received: FactEvent[] = [];
    bus2.onFact((f) => received.push(f));
    expect(b2.ingestMessage(factMessage(1, 'S', makeFact({ id: 'a' }))).reason).toBe('duplicate');
    expect(b2.ingestMessage(factMessage(2, 'S', makeFact({ id: 'b' }))).reason).toBe('duplicate');
    expect(received).toHaveLength(0);

    // 新 seq 3 正常接受并追加
    const r3 = b2.ingestMessage(factMessage(3, 'S', makeFact({ id: 'c' })));
    expect(r3.accepted).toBe(true);
    expect(fl2.records().map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('session 不匹配历史时 fromSeq=0（旧 session 日志不污染新会话）', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const fl = createFactLog({ file, log: silentLogger() });
    const bridge = createBridgeIngest({ bus: createBus(silentLogger()), log: silentLogger(), factLog: fl });
    bridge.ingestMessage(factMessage(1, 'old-session'));
    bridge.ingestMessage(factMessage(2, 'old-session'));

    expect(bridge.registerHello('new-session', 0)).toBe(0);
    expect(bridge.maxSeqOf('new-session')).toBe(0);
  });
});

// ---------- 传输层：真实 WS + 重启回填 ----------

interface WsHarness {
  server: StageServer;
  bus: StageBus;
  bridge: BridgeIngest;
  factLog: FactLog;
  settings: SettingsStore;
  director: Director;
  port: number;
  tmpDir: string;
  factCount: number;
}

interface WsClient {
  ws: WebSocket;
  messages: any[];
  waitFor: (predicate: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => Promise<void>;
}

async function startWsHarness(options: { factLogFile?: string } = {}): Promise<WsHarness> {
  const tmpDir = makeTempDir();
  const log = silentLogger();
  const bus = createBus(log);
  const settings = createSettingsStore({ file: join(tmpDir, 'settings.json'), log });
  const director = createDirector({ bus, log });
  director.applySettings(settings.get());
  settings.onChange((s) => director.applySettings(s));

  const factLog = createFactLog({
    file: options.factLogFile ?? join(tmpDir, 'facts.jsonl'),
    log,
  });
  const bridge = createBridgeIngest({ bus, log, factLog });

  const harness: WsHarness = {
    server: null as unknown as StageServer,
    bus,
    bridge,
    factLog,
    settings,
    director,
    port: 0,
    tmpDir,
    factCount: 0,
  };

  bus.onFact((fact) => {
    harness.factCount += 1;
    director.handleFact(fact);
  });

  const config = { ...loadConfig([]), port: 0 };
  const server = createStageServer({
    config,
    bus,
    director,
    settings,
    bridge,
    log,
    sensorIds: [],
    factLogEnabled: factLog.enabled,
    backendVersion: 'resume-test',
  });
  await server.start();
  harness.server = server;
  harness.port = server.port();
  harnesses.push(harness);
  return harness;
}

function connectWs(port: number): WsClient {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: any[] = [];
  const waiters: Array<{ predicate: (m: any) => boolean; resolve: (m: any) => void; timer: NodeJS.Timeout }> = [];

  ws.on('message', (data) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString('utf8'));
    } catch {
      parsed = { __raw: data.toString('utf8') };
    }
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(parsed)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(parsed);
      }
    }
  });

  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const client: WsClient = {
    ws,
    messages,
    waitFor(predicate, timeoutMs = 5000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('waitFor 超时'));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    close() {
      return new Promise<void>((resolve) => {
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

function send(ws: WebSocket, message: unknown): void {
  ws.send(JSON.stringify(message));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil 超时');
}

describe('传输层 BRIDGE_RESUME 与重连回填', () => {
  it('BRIDGE_HELLO 后立即回 BRIDGE_RESUME；新会话 fromSeq=0；且不转发给前端', async () => {
    const h = await startWsHarness();
    const frontend = connectWs(h.port);
    await frontend.waitFor((m) => m.type === 'HELLO');

    const bridge = connectWs(h.port);
    await bridge.waitFor((m) => m.type === 'HELLO');
    send(bridge.ws, {
      type: 'BRIDGE_HELLO',
      protocolVersion: 1,
      bridgeSessionId: 'S1',
      lastSeq: 0,
    });

    const resume = await bridge.waitFor((m) => m.type === 'BRIDGE_RESUME');
    expect(resume).toEqual({ type: 'BRIDGE_RESUME', bridgeSessionId: 'S1', fromSeq: 0 });

    // 给前端一点时间，确认它永远收不到桥接控制消息
    await new Promise((r) => setTimeout(r, 150));
    expect(frontend.messages.some((m) => m.type === 'BRIDGE_RESUME')).toBe(false);
    expect(frontend.messages.some((m) => m.type === 'BRIDGE_HELLO')).toBe(false);
  });

  it('后端重启后同 session 重连：fromSeq 从事实日志恢复，插件重放旧 seq 被去重，新 seq 补发', async () => {
    // 1) 第一个后端：会话 S 收到 seq 1、2
    const h1 = await startWsHarness();
    const b1 = connectWs(h1.port);
    await b1.waitFor((m) => m.type === 'HELLO');
    send(b1.ws, { type: 'BRIDGE_HELLO', protocolVersion: 1, bridgeSessionId: 'S', lastSeq: 0 });
    await b1.waitFor((m) => m.type === 'BRIDGE_RESUME');

    send(b1.ws, { type: 'FACT_EVENT', seq: 1, bridgeSessionId: 'S', fact: makeFact({ id: 'f1' }) });
    send(b1.ws, { type: 'FACT_EVENT', seq: 2, bridgeSessionId: 'S', fact: makeFact({ id: 'f2' }) });
    await waitUntil(() => h1.factCount === 2);
    expect(h1.factLog.records().map((r) => r.seq)).toEqual([1, 2]);

    // 2) 桥接断开 + 后端停止（模拟后端重启），事实日志文件保留
    await b1.close();
    await h1.server.stop();

    // 3) 第二个后端：共享同一 facts.jsonl，全新内存
    const h2 = await startWsHarness({ factLogFile: h1.factLog.path() ?? undefined });
    const b2 = connectWs(h2.port);
    await b2.waitFor((m) => m.type === 'HELLO');
    send(b2.ws, { type: 'BRIDGE_HELLO', protocolVersion: 1, bridgeSessionId: 'S', lastSeq: 2 });

    const resume = await b2.waitFor((m) => m.type === 'BRIDGE_RESUME');
    expect(resume.fromSeq).toBe(2);

    // 4) 插件按 BRIDGE_RESUME 重放：这里故意把旧 seq 1/2 也发一遍，验证后端去重；
    //    seq 3 是重启后新事实，应进入 bus 并落盘。
    send(b2.ws, { type: 'FACT_EVENT', seq: 1, bridgeSessionId: 'S', fact: makeFact({ id: 'f1' }) });
    send(b2.ws, { type: 'FACT_EVENT', seq: 2, bridgeSessionId: 'S', fact: makeFact({ id: 'f2' }) });
    send(b2.ws, { type: 'FACT_EVENT', seq: 3, bridgeSessionId: 'S', fact: makeFact({ id: 'f3' }) });

    await waitUntil(() => h2.factCount === 1);
    expect(h2.factCount).toBe(1); // 只有 seq3 进入 bus
    expect(h2.factLog.records().map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(h2.bridge.maxSeqOf('S')).toBe(3);
  });

  it('重启后换了新 session（插件重启）：fromSeq=0，旧 session 历史不串号', async () => {
    const h1 = await startWsHarness();
    const b1 = connectWs(h1.port);
    await b1.waitFor((m) => m.type === 'HELLO');
    send(b1.ws, { type: 'BRIDGE_HELLO', protocolVersion: 1, bridgeSessionId: 'old', lastSeq: 0 });
    await b1.waitFor((m) => m.type === 'BRIDGE_RESUME');
    send(b1.ws, { type: 'FACT_EVENT', seq: 1, bridgeSessionId: 'old', fact: makeFact() });
    await waitUntil(() => h1.factCount === 1);
    await b1.close();
    await h1.server.stop();

    const h2 = await startWsHarness({ factLogFile: h1.factLog.path() ?? undefined });
    const b2 = connectWs(h2.port);
    await b2.waitFor((m) => m.type === 'HELLO');
    send(b2.ws, { type: 'BRIDGE_HELLO', protocolVersion: 1, bridgeSessionId: 'new', lastSeq: 0 });
    const resume = await b2.waitFor((m) => m.type === 'BRIDGE_RESUME');
    expect(resume.bridgeSessionId).toBe('new');
    expect(resume.fromSeq).toBe(0);
  });
});
