/**
 * WsBridge 集成测试（假 WebSocket 传输，不连真实 dsh / 真实端口）。
 *
 * 覆盖第二轮契约：
 * - 连上先发 BRIDGE_HELLO{bridgeSessionId,lastSeq}，session 每次启动新生成、跨重连不变；
 * - seq 从 1 单调递增，FACT_EVENT 带 seq + bridgeSessionId；
 * - 收到 BRIDGE_RESUME 前不重放、不发事实（只发 HELLO）；
 * - RESUME 超时兜底（假时钟）：超时进实时模式、新事实照发但旧缓冲不重放，迟到 RESUME 仍补放；
 * - 收到 RESUME 后按 seq 升序重放 seq > fromSeq，边界正确；重放不消耗新 seq；
 * - 缓冲 200 上限与丢最旧、跳号；
 * - 断线重连后 HELLO.lastSeq 正确、RESUME 后补放；
 * - 后端没起（传输工厂失败）自动退避重试且不抛；非法消息/事件不抛；
 * - 白名单在发送边界端到端生效。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isBridgeHelloMessage,
  isFactEventMessage,
  type BridgeHelloMessage,
  type FactEventMessage,
} from '@dsh-stage/protocol';
import { WsBridge, parseBridgeResume, type Transport, type WsBridgeOptions } from '../src/bridge.js';
import { silentLogger, type PluginLogger } from '../src/util.js';

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class FakeTransport implements Transport {
  readyState = 1;
  readonly sent: string[] = [];
  private openCb: (() => void) | null = null;
  private messageCb: ((text: string) => void) | null = null;
  private errorCb: ((err: unknown) => void) | null = null;
  private closeCb: (() => void) | null = null;

  constructor(public readonly url: string) {}

  send(text: string): void {
    this.sent.push(text);
  }

  close(): void {
    this.readyState = 3;
  }

  onOpen(cb: () => void): void {
    this.openCb = cb;
  }
  onMessage(cb: (text: string) => void): void {
    this.messageCb = cb;
  }
  onError(cb: (err: unknown) => void): void {
    this.errorCb = cb;
  }
  onClose(cb: () => void): void {
    this.closeCb = cb;
  }

  async open(): Promise<void> {
    // 只走微任务，不依赖真实 setTimeout，便于 vi.useFakeTimers 下驱动。
    this.openCb?.();
    await Promise.resolve();
  }

  receive(message: unknown): void {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    this.messageCb?.(text);
  }

  emitClose(): void {
    this.readyState = 3;
    this.closeCb?.();
  }

  emitError(err: unknown = new Error('fake ws error')): void {
    this.errorCb?.(err);
  }
}

interface Harness {
  bridge: WsBridge;
  transports: FakeTransport[];
  factory: ReturnType<typeof vi.fn>;
  logger: PluginLogger;
}

const harnesses: Harness[] = [];

function createHarness(
  options: Partial<WsBridgeOptions> & { failFirst?: number; log?: PluginLogger } = {},
): Harness {
  const { failFirst = 0, log = silentLogger, ...bridgeOptions } = options;
  const transports: FakeTransport[] = [];
  let calls = 0;
  const factory = vi.fn(async (url: string): Promise<Transport> => {
    calls += 1;
    if (failFirst > 0 && calls <= failFirst) throw new Error('ECONNREFUSED');
    const transport = new FakeTransport(url);
    transports.push(transport);
    return transport;
  });

  const bridge = new WsBridge('ws://127.0.0.1:17890', {
    log,
    pluginVersion: '0.1.0-test',
    sessionId: 'sess-test-1',
    bufferCapacity: 200,
    initialBackoffMs: 1,
    maxBackoffMs: 5,
    connectTimeoutMs: 2000,
    ...bridgeOptions,
    createTransport: factory,
  });

  const harness: Harness = { bridge, transports, factory, logger: log };
  harnesses.push(harness);
  return harness;
}

async function startOpen(harness: Harness): Promise<FakeTransport> {
  harness.bridge.start();
  await tick(5);
  const transport = harness.transports[harness.transports.length - 1];
  await transport.open();
  await tick(5);
  return transport;
}

/**
 * 假时钟专用：start() 后用 advanceTimersByTimeAsync 驱动 0ms 连接定时器与微任务，
 * 再手动 open（open 不依赖真实定时器）。调用方需先 vi.useFakeTimers()。
 */
async function startOpenFake(harness: Harness): Promise<FakeTransport> {
  harness.bridge.start();
  await vi.advanceTimersByTimeAsync(0);
  const transport = harness.transports[harness.transports.length - 1];
  await transport.open();
  await vi.advanceTimersByTimeAsync(0);
  return transport;
}

function capturingLogger(): PluginLogger & { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> } {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function parseSent(transport: FakeTransport): unknown[] {
  return transport.sent.map((line) => JSON.parse(line) as unknown);
}

function fact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `fact-${Math.random().toString(36).slice(2)}`,
    ts: 1_700_000_000_000,
    source: 'dsh',
    kind: 'TASK_STARTED',
    hazard: 'none',
    summary: '主代理开始第 1 轮任务',
    fields: { agentRole: 'main' },
    ...overrides,
  };
}

function resume(fromSeq: number, sessionId = 'sess-test-1'): Record<string, unknown> {
  return { type: 'BRIDGE_RESUME', bridgeSessionId: sessionId, fromSeq };
}

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    try {
      harness.bridge.close();
    } catch {
      /* 清理忽略 */
    }
  }
  // 无论用例是否启用假时钟，都恢复真实时钟，避免污染后续用例。
  vi.useRealTimers();
});

describe('BRIDGE_HELLO 与 session', () => {
  it('连上后第一条消息是合法 BRIDGE_HELLO，带 bridgeSessionId 与 lastSeq=0', async () => {
    const h = createHarness();
    const t = await startOpen(h);

    expect(t.sent).toHaveLength(1);
    const hello = JSON.parse(t.sent[0]) as BridgeHelloMessage;
    expect(isBridgeHelloMessage(hello)).toBe(true);
    expect(hello.type).toBe('BRIDGE_HELLO');
    expect(hello.protocolVersion).toBe(1);
    expect(hello.pluginVersion).toBe('0.1.0-test');
    expect(hello.bridgeSessionId).toBe('sess-test-1');
    expect(hello.lastSeq).toBe(0);
  });

  it('每次新建 WsBridge（= 每次插件启动）生成不同 session id', () => {
    const a = new WsBridge('ws://x', { log: silentLogger, pluginVersion: 'v' });
    const b = new WsBridge('ws://x', { log: silentLogger, pluginVersion: 'v' });
    expect(a.getSessionId()).not.toBe(b.getSessionId());
    expect(a.getSessionId().length).toBeGreaterThan(0);
    a.close();
    b.close();
  });

  it('HELLO.lastSeq 反映已分配的最大 seq（含未连接时入缓冲的事实）', async () => {
    const h = createHarness();
    h.bridge.sendFact(fact());
    h.bridge.sendFact(fact());
    expect(h.bridge.getLastSeq()).toBe(2);

    const t = await startOpen(h);
    const hello = JSON.parse(t.sent[0]) as BridgeHelloMessage;
    expect(hello.lastSeq).toBe(2);
  });
});

describe('seq 单调与 FACT_EVENT 信封', () => {
  it('RESUME 后发送的事实 seq 从 1 递增且带同一 sessionId', async () => {
    const h = createHarness();
    const t = await startOpen(h);

    h.bridge.sendFact(fact({ summary: '事实一' }));
    h.bridge.sendFact(fact({ summary: '事实二' }));
    t.receive(resume(0));
    await tick(1);

    const messages = parseSent(t);
    const facts = messages.filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts).toHaveLength(2);
    facts.forEach((m, i) => {
      expect(isFactEventMessage(m)).toBe(true);
      expect(m.seq).toBe(i + 1);
      expect(m.bridgeSessionId).toBe('sess-test-1');
    });
  });

  it('RESUME 之后的新事实立即发送，seq 接续且不被重放消耗', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    h.bridge.sendFact(fact()); // seq1 缓冲
    t.receive(resume(0)); // 重放 seq1
    await tick(1);
    expect(h.bridge.getLastSeq()).toBe(1);

    h.bridge.sendFact(fact()); // seq2 立即发
    await tick(1);
    const facts = parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([1, 2]);
    expect(h.bridge.getLastSeq()).toBe(2);
  });
});

describe('BRIDGE_RESUME 回填协议', () => {
  it('收到 RESUME 前不重放、不发任何 FACT_EVENT（只发 HELLO）', async () => {
    // 注：本用例用真实时钟且毫秒内结束，默认 5000ms 的 RESUME 超时兜底不会触发，
    // 因此验证的是「RESUME 先到」主路径的严格语义；超时兜底由下方
    // describe('RESUME 超时兜底（假时钟）') 的三个用例专门覆盖。
    const h = createHarness();
    const t = await startOpen(h);
    h.bridge.sendFact(fact());
    h.bridge.sendFact(fact());
    h.bridge.sendFact(fact());

    expect(t.sent).toHaveLength(1);
    expect(JSON.parse(t.sent[0]).type).toBe('BRIDGE_HELLO');
    expect(h.bridge.getBufferSize()).toBe(3);
  });

  it('按 seq 升序重放 seq > fromSeq，边界正确', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    for (let i = 1; i <= 5; i += 1) h.bridge.sendFact(fact({ summary: `f${i}` }));

    t.receive(resume(2));
    await tick(1);
    let facts = parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([3, 4, 5]);

    // 再次 RESUME fromSeq=5：没有新的可重放
    t.receive(resume(5));
    await tick(1);
    facts = parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([3, 4, 5]);

    // fromSeq=0 全量重放（后端去重，插件侧照发）
    t.receive(resume(0));
    await tick(1);
    facts = parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([3, 4, 5, 1, 2, 3, 4, 5]);
  });

  it('fromSeq 等于最大 seq 时不重放', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    for (let i = 0; i < 3; i += 1) h.bridge.sendFact(fact());
    t.receive(resume(3));
    await tick(1);
    const facts = parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT');
    expect(facts).toHaveLength(0);
  });

  it('bridgeSessionId 不匹配的 RESUME 被忽略', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    h.bridge.sendFact(fact());
    t.receive(resume(0, 'another-session'));
    await tick(1);
    expect(parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT')).toHaveLength(0);

    // 正确 session 的 RESUME 仍可触发
    t.receive(resume(0, 'sess-test-1'));
    await tick(1);
    expect(parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT')).toHaveLength(1);
  });

  it('缓冲溢出丢最旧，重放时跳过已丢弃 seq（允许跳号）', async () => {
    const h = createHarness({ bufferCapacity: 3 });
    const t = await startOpen(h);
    for (let i = 1; i <= 6; i += 1) h.bridge.sendFact(fact());
    expect(h.bridge.getBufferSize()).toBe(3);

    t.receive(resume(0));
    await tick(1);
    const facts = parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([4, 5, 6]);
  });

  it('断线重连后：HELLO 带最新 lastSeq，RESUME 后只补 fromSeq 之后的事实', async () => {
    const h = createHarness();
    const t1 = await startOpen(h);

    // 首次连接 RESUME 后发 3 条
    t1.receive(resume(0));
    await tick(1);
    for (let i = 0; i < 3; i += 1) h.bridge.sendFact(fact());
    await tick(1);
    expect(h.bridge.getLastSeq()).toBe(3);

    // 后端断线
    t1.emitClose();
    await tick(30);
    expect(h.transports).toHaveLength(2);

    // 断线期间又产生 2 条（入缓冲，不发送）
    h.bridge.sendFact(fact());
    h.bridge.sendFact(fact());
    expect(h.bridge.getLastSeq()).toBe(5);

    const t2 = h.transports[1];
    await t2.open();
    await tick(5);

    // 新连接 HELLO 带 lastSeq=5，且 RESUME 前只有 HELLO
    const hello = JSON.parse(t2.sent[0]) as BridgeHelloMessage;
    expect(hello.type).toBe('BRIDGE_HELLO');
    expect(hello.bridgeSessionId).toBe('sess-test-1');
    expect(hello.lastSeq).toBe(5);
    expect(t2.sent).toHaveLength(1);

    // 后端告知已收到 seq=3（重启恢复），只补 4、5
    t2.receive(resume(3));
    await tick(1);
    const facts = parseSent(t2).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([4, 5]);
  });

  it('后端重启且 session 不匹配时 fromSeq=0，插件重放整个缓冲（后端去重）', async () => {
    const h = createHarness({ bufferCapacity: 200 });
    const t1 = await startOpen(h);
    t1.receive(resume(0));
    await tick(1);
    for (let i = 0; i < 3; i += 1) h.bridge.sendFact(fact());
    await tick(1);

    t1.emitClose();
    await tick(30);
    const t2 = h.transports[1];
    await t2.open();
    await tick(5);
    t2.receive(resume(0));
    await tick(1);
    const facts = parseSent(t2).filter((m) => (m as { type?: string }).type === 'FACT_EVENT') as FactEventMessage[];
    expect(facts.map((m) => m.seq)).toEqual([1, 2, 3]);
  });
});

describe('韧性：不抛异常、自动重连', () => {
  it('传输工厂连续失败时按退避重试，不抛异常', async () => {
    const h = createHarness({ failFirst: 2 });
    expect(() => h.bridge.start()).not.toThrow();
    await tick(80);
    expect(h.factory).toHaveBeenCalledTimes(3);
    expect(h.transports).toHaveLength(1);
    const t = h.transports[0];
    await t.open();
    expect(t.sent[0]).toContain('BRIDGE_HELLO');
  });

  it('非法 JSON / 未知消息 / 非法 RESUME 都不抛，后续合法 RESUME 仍生效', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    h.bridge.sendFact(fact());

    expect(() => {
      t.receive('{not-json');
      t.receive({ type: 'HELLO', protocolVersion: 1 });
      t.receive({ type: 'SETTINGS' });
      t.receive({ type: 'BRIDGE_RESUME', bridgeSessionId: 'sess-test-1', fromSeq: 'x' });
      t.receive(null);
      t.receive(42);
    }).not.toThrow();

    t.receive(resume(0));
    await tick(1);
    expect(parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT')).toHaveLength(1);
  });

  it('sendFact 收到 null/垃圾/非法事件不抛，且不计入 seq、不发送', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    t.receive(resume(0));
    await tick(1);

    expect(() => {
      h.bridge.sendFact(null);
      h.bridge.sendFact(undefined);
      h.bridge.sendFact('garbage');
      h.bridge.sendFact({ id: 'x' }); // 缺字段
      h.bridge.sendFact(fact({ kind: 'CHAT_MESSAGE' })); // 枚举越界
    }).not.toThrow();

    expect(h.bridge.getRejectedCount()).toBe(5);
    expect(h.bridge.getLastSeq()).toBe(0);
    expect(parseSent(t).filter((m) => (m as { type?: string }).type === 'FACT_EVENT')).toHaveLength(0);
  });

  it('transport error 事件不抛', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    expect(() => t.emitError(new Error('boom'))).not.toThrow();
  });
});

describe('发送边界白名单端到端', () => {
  it('带对话/凭据/命令/原始错误的假事件在 wire 上被剥离', async () => {
    const h = createHarness();
    const t = await startOpen(h);
    const malicious = fact({
      summary: '工具 bash 执行失败：EXIT_1',
      fields: {
        errorType: 'EXIT_1',
        file: 'src/a.ts',
        conversation: '完整对话原文',
        prompt: '系统提示词',
        command: 'rm -rf /',
        arguments: '{"command":"rm -rf /"}',
        apiKey: 'sk-ABCDEF1234567890abcdef',
        password: 'p@ssw0rd',
        rawError: '上游原始错误全文'.repeat(100),
        stackTrace: 'at secret (/x.js:1:1)',
        userPrompt: '用户提示词',
        message: 'error: sk-ABCDEF1234567890abcdef and password=hunter2hunter2',
      },
    });
    h.bridge.sendFact(malicious);
    t.receive(resume(0));
    await tick(1);

    const messages = parseSent(t) as FactEventMessage[];
    const factMsg = messages.find((m) => m.type === 'FACT_EVENT');
    expect(factMsg).toBeDefined();
    const wire = JSON.stringify(factMsg);
    expect(wire).not.toContain('conversation');
    expect(wire).not.toContain('系统提示词');
    expect(wire).not.toContain('rm -rf');
    expect(wire).not.toContain('sk-ABCDEF1234567890abcdef');
    expect(wire).not.toContain('p@ssw0rd');
    expect(wire).not.toContain('hunter2hunter2');
    expect(wire).not.toContain('userPrompt');
    expect(wire).not.toContain('stackTrace');
    // 合法字段保留，message 被脱敏
    expect(factMsg!.fact.fields.errorType).toBe('EXIT_1');
    expect(factMsg!.fact.fields.file).toBe('src/a.ts');
    expect(factMsg!.fact.fields.message).toContain('REDACTED');
  });
});

describe('parseBridgeResume', () => {
  it('合法/非法输入', () => {
    expect(parseBridgeResume({ type: 'BRIDGE_RESUME', bridgeSessionId: 's', fromSeq: 3 })).toEqual({
      bridgeSessionId: 's',
      fromSeq: 3,
    });
    expect(parseBridgeResume({ type: 'BRIDGE_RESUME', bridgeSessionId: 's', fromSeq: 0 })).toEqual({
      bridgeSessionId: 's',
      fromSeq: 0,
    });
    expect(parseBridgeResume(null)).toBeNull();
    expect(parseBridgeResume({ type: 'HELLO' })).toBeNull();
    expect(parseBridgeResume({ type: 'BRIDGE_RESUME', bridgeSessionId: '', fromSeq: 0 })).toBeNull();
    expect(parseBridgeResume({ type: 'BRIDGE_RESUME', bridgeSessionId: 's', fromSeq: -1 })).toBeNull();
    expect(parseBridgeResume({ type: 'BRIDGE_RESUME', bridgeSessionId: 's', fromSeq: '1' })).toBeNull();
  });
});

describe('RESUME 超时兜底（假时钟，不真等 5 秒）', () => {
  it('无 RESUME 超时后：新事实实时发到 wire，缓冲旧事实不被重放', async () => {
    vi.useFakeTimers();
    const log = capturingLogger();
    const h = createHarness({ log, resumeTimeoutMs: 5000 });
    const t = await startOpenFake(h);

    // 超时前：两条旧事实进缓冲，wire 上只有 HELLO。
    h.bridge.sendFact(fact({ summary: 'old-1' }));
    h.bridge.sendFact(fact({ summary: 'old-2' }));
    expect(t.sent).toHaveLength(1);
    expect(h.bridge.getBufferSize()).toBe(2);

    // 4999ms 仍在等待窗口内：不 warn、不发事实。
    await vi.advanceTimersByTimeAsync(4999);
    expect(log.warn).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(1);

    // 到 5000ms 定时器先触发：warn 一次并进入实时模式，但旧缓冲仍不重放。
    await vi.advanceTimersByTimeAsync(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(t.sent).toHaveLength(1);

    // 超时后新事实（seq=3）立即发到 wire；旧 seq1/2 仍不在 wire。
    h.bridge.sendFact(fact({ summary: 'new-after-timeout' }));
    await vi.advanceTimersByTimeAsync(0);
    let facts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(facts.map((m) => m.seq)).toEqual([3]);
    expect(facts[0]?.fact.summary).toBe('new-after-timeout');
    // 缓冲仍是 3 条（旧 2 + 新 1），超时既不清空也不重放。
    expect(h.bridge.getBufferSize()).toBe(3);

    // 再推进远超超时窗口，也不会自动重放旧缓冲。
    await vi.advanceTimersByTimeAsync(10_000);
    facts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(facts.map((m) => m.seq)).toEqual([3]);
  });

  it('超时后 RESUME 迟到：仍按 seq>fromSeq 升序重放（含已实时发出的重复 seq，由后端去重）', async () => {
    vi.useFakeTimers();
    const h = createHarness({ resumeTimeoutMs: 5000 });
    const t = await startOpenFake(h);

    h.bridge.sendFact(fact({ summary: 'old-1' })); // seq1（等待期入缓冲）
    h.bridge.sendFact(fact({ summary: 'old-2' })); // seq2
    await vi.advanceTimersByTimeAsync(5000); // 超时进入实时模式
    h.bridge.sendFact(fact({ summary: 'live-3' })); // seq3 实时发出
    expect(
      (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT').map((m) => m.seq),
    ).toEqual([3]);

    // 迟到 RESUME，fromSeq=0：重放缓冲全部 seq1/2/3（seq3 与实时那条重复）。
    const beforeResume = t.sent.length;
    t.receive(resume(0));
    await vi.advanceTimersByTimeAsync(0);

    const replay = (parseSent(t).slice(beforeResume) as FactEventMessage[]).filter(
      (m) => m.type === 'FACT_EVENT',
    );
    expect(replay.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(replay.map((m) => m.fact.summary)).toEqual(['old-1', 'old-2', 'live-3']);

    // RESUME 处理完后新事实继续实时发送（seq4），不会再触发重放。
    h.bridge.sendFact(fact({ summary: 'after-resume-4' }));
    await vi.advanceTimersByTimeAsync(0);
    const allFacts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(allFacts.map((m) => m.seq)).toEqual([3, 1, 2, 3, 4]);
  });

  it('超时后迟到 RESUME 的 fromSeq 边界同样生效（只重放 seq>fromSeq）', async () => {
    vi.useFakeTimers();
    const h = createHarness({ resumeTimeoutMs: 5000 });
    const t = await startOpenFake(h);

    for (let i = 1; i <= 4; i += 1) h.bridge.sendFact(fact({ summary: `f${i}` })); // seq1..4
    await vi.advanceTimersByTimeAsync(5000); // 超时；等待期事实均未实时发出
    expect(t.sent).toHaveLength(1);

    t.receive(resume(2)); // 只重放 seq3、4
    await vi.advanceTimersByTimeAsync(0);
    const facts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(facts.map((m) => m.seq)).toEqual([3, 4]);
  });

  it('RESUME 在超时前到达：严格行为不变，定时器被清除，超时不再触发', async () => {
    vi.useFakeTimers();
    const log = capturingLogger();
    const h = createHarness({ log, resumeTimeoutMs: 5000 });
    const t = await startOpenFake(h);

    h.bridge.sendFact(fact({ summary: 'a' }));
    h.bridge.sendFact(fact({ summary: 'b' }));

    // 推进到 4999ms（< 5000）：仍无 RESUME，不发事实、不 warn。
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.sent).toHaveLength(1);
    expect(log.warn).not.toHaveBeenCalled();

    // RESUME 先到：立即按序重放 seq1、2。
    t.receive(resume(0));
    await vi.advanceTimersByTimeAsync(0);
    let facts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(facts.map((m) => m.seq)).toEqual([1, 2]);

    // 再推进超过 5000ms：定时器已被清除，不 warn、不重复重放。
    await vi.advanceTimersByTimeAsync(6000);
    expect(log.warn).not.toHaveBeenCalled();
    facts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(facts.map((m) => m.seq)).toEqual([1, 2]);

    // RESUME 之后新事实实时发送（seq3）。
    h.bridge.sendFact(fact({ summary: 'c' }));
    await vi.advanceTimersByTimeAsync(0);
    facts = (parseSent(t) as FactEventMessage[]).filter((m) => m.type === 'FACT_EVENT');
    expect(facts.map((m) => m.seq)).toEqual([1, 2, 3]);
  });
});
