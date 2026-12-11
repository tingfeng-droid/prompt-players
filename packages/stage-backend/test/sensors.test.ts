/**
 * 传感器单元测试（契约 5.6）。
 *
 * 约定：
 * - 全部用注入的 reader / probe，配合 vi.useFakeTimers() 推进轮询，禁止真实等待；
 * - 不启动真实 PowerShell 子进程（默认实现的真机实测在交付报告里单独说明）；
 * - 事实用协议自带的 isFactEvent 校验，保证字段结构合法。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  DEFAULT_STAGE_SETTINGS,
  isFactEvent,
  type FactEvent,
  type StageSettings,
} from '@dsh-stage/protocol';
import { createBus } from '../src/bus';
import type { Logger } from '../src/logger';
import {
  createAppWatcherSensor,
  createClipboardSensor,
  createSensors,
  createWindowActivitySensor,
  type SensorContext,
  type WindowProbeResult,
} from '../src/sensors';
import { classifyClipboardText, extractErrorLocation } from '../src/sensors/clipboard';
import { classifyWindow } from '../src/sensors/window-activity';

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sensors');
const readFixture = (name: string): string => readFileSync(path.join(fixtureDir, name), 'utf8');

interface SpyLogger extends Logger {
  calls: Record<'debug' | 'info' | 'warn' | 'error', unknown[][]>;
}

function spyLogger(): SpyLogger {
  const calls: SpyLogger['calls'] = { debug: [], info: [], warn: [], error: [] };
  const log: SpyLogger = {
    debug: (...args: unknown[]) => {
      calls.debug.push(args);
    },
    info: (...args: unknown[]) => {
      calls.info.push(args);
    },
    warn: (...args: unknown[]) => {
      calls.warn.push(args);
    },
    error: (...args: unknown[]) => {
      calls.error.push(args);
    },
    child: () => log,
    calls,
  };
  return log;
}

interface Harness {
  ctx: SensorContext;
  facts: FactEvent[];
  log: SpyLogger;
  setNow: (n: number) => void;
  setSettings: (patch: Partial<StageSettings>) => void;
}

function makeHarness(initial: { now?: number; settings?: Partial<StageSettings> } = {}): Harness {
  const log = spyLogger();
  const bus = createBus(log);
  const facts: FactEvent[] = [];
  bus.onFact((fact) => facts.push(fact));

  // 默认白天 10:00，避免深夜守护干扰场景测试。
  let now = initial.now ?? new Date(2026, 11, 12, 10, 0, 0).getTime();
  const settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS, ...initial.settings };

  const ctx: SensorContext = {
    bus,
    log,
    getSettings: () => settings,
    clock: () => now,
  };

  return {
    ctx,
    facts,
    log,
    setNow: (n: number) => {
      now = n;
    },
    setSettings: (patch) => {
      Object.assign(settings, patch);
    },
  };
}

function expectValidFact(fact: FactEvent): void {
  expect(isFactEvent(fact)).toBe(true);
  expect(fact.id).toBeTruthy();
  expect(fact.ts).toBeGreaterThan(0);
  expect(typeof fact.summary).toBe('string');
  expect(fact.summary.length).toBeGreaterThan(0);
}

// ───────────────────────── 剪贴板纯函数 ─────────────────────────

describe('classifyClipboardText / extractErrorLocation 纯函数', () => {
  it('Node 报错堆栈（真实文件名+行号）→ ERROR_STACK，字段提取正确', () => {
    const text = readFixture('error-stack-node.txt');
    expect(classifyClipboardText(text)).toBe('CLIPBOARD_ERROR_STACK');

    const location = extractErrorLocation(text);
    expect(location.errorType).toBe('TypeError');
    expect(location.file).toMatch(/[\\/]clipboard\.ts$/);
    expect(location.line).toBe(128);
  });

  it('Python 报错堆栈 → ERROR_STACK，提取 .py 文件与行号', () => {
    const text = readFixture('error-stack-python.txt');
    expect(classifyClipboardText(text)).toBe('CLIPBOARD_ERROR_STACK');

    const location = extractErrorLocation(text);
    expect(location.errorType).toBe('ValueError');
    expect(location.file).toMatch(/daily_report\.py$/);
    expect(location.line).toBe(42);
  });

  it('长普通文本 → LONG_CONTENT', () => {
    const text = readFixture('long-content.txt');
    expect(text.length).toBeGreaterThan(15);
    expect(classifyClipboardText(text)).toBe('CLIPBOARD_LONG_CONTENT');
  });

  it('含 URL 的长文本 → LONG_CONTENT', () => {
    const text = '请看这个链接 https://example.com/docs/guide?x=1 里面写得很详细';
    expect(classifyClipboardText(text)).toBe('CLIPBOARD_LONG_CONTENT');
  });

  it('「选 A 还是 B」纠结句式 → DECISION_DILEMMA', () => {
    expect(classifyClipboardText('这个方案到底选 React 还是 Vue 呢？')).toBe(
      'CLIPBOARD_DECISION_DILEMMA',
    );
    expect(classifyClipboardText(readFixture('dilemma.txt'))).toBe(
      'CLIPBOARD_DECISION_DILEMMA',
    );
  });

  it('短文本（<=15 字符）一律不产出；16 字符起进入分类', () => {
    expect(classifyClipboardText('')).toBeNull();
    expect(classifyClipboardText('短文本')).toBeNull();
    expect(classifyClipboardText('123456789012345')).toBeNull(); // 恰好 15
    expect(classifyClipboardText('1234567890123456')).toBe('CLIPBOARD_LONG_CONTENT'); // 16
  });
});

// ───────────────────────── 剪贴板传感器 ─────────────────────────

describe('剪贴板传感器（注入 reader + 假时钟）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('clipboardWatch=false 时不读取、不产出；开启后变更才产出，重复内容不重复产出', () => {
    const h = makeHarness({ settings: { clipboardWatch: false } });
    let current: string | null = null;
    const reader = vi.fn(() => current);
    const sensor = createClipboardSensor(h.ctx, { readText: reader, intervalMs: 800 });
    sensor.start();

    vi.advanceTimersByTime(4000);
    expect(reader).not.toHaveBeenCalled();
    expect(h.facts).toHaveLength(0);

    // 开启后首次读到长文本 → 产出
    h.setSettings({ clipboardWatch: true });
    current = 'x'.repeat(200);
    vi.advanceTimersByTime(800);
    expect(reader).toHaveBeenCalled();
    expect(h.facts).toHaveLength(1);
    expectValidFact(h.facts[0]);
    expect(h.facts[0].source).toBe('clipboard');
    expect(h.facts[0].kind).toBe('CLIPBOARD_LONG_CONTENT');
    expect(h.facts[0].hazard).toBe('none');
    expect(h.facts[0].fields.charCount).toBe(200);

    // 重复内容不重复产出
    vi.advanceTimersByTime(1600);
    expect(h.facts).toHaveLength(1);

    // 变更为报错堆栈：hazard 必须是 elevated（不是 critical）
    current = readFixture('error-stack-node.txt');
    vi.advanceTimersByTime(800);
    expect(h.facts).toHaveLength(2);
    const errorFact = h.facts[1];
    expectValidFact(errorFact);
    expect(errorFact.kind).toBe('CLIPBOARD_ERROR_STACK');
    expect(errorFact.hazard).toBe('elevated');
    expect(errorFact.fields.file).toMatch(/[\\/]clipboard\.ts$/);
    expect(errorFact.fields.line).toBe(128);
    expect(errorFact.fields.errorType).toBe('TypeError');
    expect(errorFact.fields.charCount).toBe(current.length);

    // 变更为 URL 长文本
    current = '文档地址 https://example.com/a?b=1 请查收';
    vi.advanceTimersByTime(800);
    expect(h.facts).toHaveLength(3);
    expect(h.facts[2].kind).toBe('CLIPBOARD_LONG_CONTENT');
    expect(h.facts[2].fields.url).toBe('https://example.com/a?b=1');
    expect(h.facts[2].fields.charCount).toBe(current.length);

    // 变更为纠结句式（必须 >15 字符才会进入分类）
    current = '我现在有点纠结，选 A 还是 B 呢？';
    vi.advanceTimersByTime(800);
    expect(h.facts).toHaveLength(4);
    expect(h.facts[3].kind).toBe('CLIPBOARD_DECISION_DILEMMA');
    expect(h.facts[3].fields.dilemma).toEqual(['A', 'B']);
    expect(h.facts[3].fields.charCount).toBe(current.length);

    // 变更为短文本：不产出
    current = '短';
    vi.advanceTimersByTime(800);
    expect(h.facts).toHaveLength(4);

    sensor.stop();
    const callsAfterStop = reader.mock.calls.length;
    vi.advanceTimersByTime(5000);
    expect(reader.mock.calls.length).toBe(callsAfterStop);
  });

  it('关闭期间不读取；重新开启后相同内容不重复产出（哈希保留）', () => {
    const h = makeHarness();
    let current: string | null = 'y'.repeat(100);
    const reader = vi.fn(() => current);
    const sensor = createClipboardSensor(h.ctx, { readText: reader, intervalMs: 800 });
    sensor.start();

    vi.advanceTimersByTime(800);
    expect(h.facts).toHaveLength(1);

    h.setSettings({ clipboardWatch: false });
    vi.advanceTimersByTime(2400);
    const callsWhenOff = reader.mock.calls.length;
    expect(callsWhenOff).toBe(1);

    h.setSettings({ clipboardWatch: true });
    vi.advanceTimersByTime(800);
    expect(reader.mock.calls.length).toBe(callsWhenOff + 1); // 恢复读取
    expect(h.facts).toHaveLength(1); // 相同内容不重复产出

    sensor.stop();
  });

  it('reader 抛错时不崩、不产出，stop 正常', () => {
    const h = makeHarness();
    const reader = vi.fn(() => {
      throw new Error('clipboard boom');
    });
    const sensor = createClipboardSensor(h.ctx, { readText: reader, intervalMs: 800 });

    expect(() => sensor.start()).not.toThrow();
    expect(() => vi.advanceTimersByTime(4000)).not.toThrow();
    expect(h.facts).toHaveLength(0);
    expect(h.log.calls.warn.length).toBeGreaterThan(0);
    expect(() => sensor.stop()).not.toThrow();
  });
});

// ───────────────────────── 窗口场景纯函数 ─────────────────────────

describe('classifyWindow 纯函数（五场景映射）', () => {
  it('编程 / 写作 / 浏览器 / 桌面 / 会议全屏 各自命中', () => {
    expect(classifyWindow('Code.exe', 'render.ts - Visual Studio Code', false)).toBe('coding');
    expect(classifyWindow('code', 'app.ts', false)).toBe('coding');
    expect(classifyWindow('cursor.exe', 'x.py', false)).toBe('coding');

    expect(classifyWindow('WINWORD.EXE', '季度报告.docx - Word', false)).toBe('writing');
    expect(classifyWindow('wps.exe', '文档1 - WPS文字', false)).toBe('writing');
    expect(classifyWindow('notepad.exe', '备忘.txt', false)).toBe('writing');

    expect(classifyWindow('chrome.exe', '淘宝 - Google Chrome', false)).toBe('browser');
    expect(classifyWindow('msedge.exe', '新闻 - Microsoft Edge', false)).toBe('browser');
    expect(classifyWindow('firefox.exe', 'MDN - Mozilla Firefox', false)).toBe('browser');

    expect(classifyWindow('explorer.exe', '', false)).toBe('desktop');
    expect(classifyWindow('', '', false)).toBe('desktop');

    expect(classifyWindow('zoom.exe', '产品周会', false)).toBe('meeting_or_fullscreen');
    expect(classifyWindow('wemeetapp.exe', '腾讯会议', false)).toBe('meeting_or_fullscreen');
    expect(classifyWindow('chrome.exe', '全屏视频', true)).toBe('meeting_or_fullscreen');
  });
});

// ───────────────────────── 窗口传感器 ─────────────────────────

describe('窗口活动传感器（注入 probe + 假时钟）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('场景变化产出 WINDOW_SCENE_CHANGED；同场景换标题不重复；五个场景都产出', () => {
    const h = makeHarness();
    let snap: WindowProbeResult | null = null;
    const probe = vi.fn(() => snap);
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });
    sensor.start();

    snap = {
      processName: 'Code.exe',
      title: 'a.ts - Visual Studio Code',
      isFullscreen: false,
      idleMs: 1000,
    };
    vi.advanceTimersByTime(2000);
    expect(h.facts).toHaveLength(1);
    const first = h.facts[0];
    expectValidFact(first);
    expect(first.kind).toBe('WINDOW_SCENE_CHANGED');
    expect(first.source).toBe('window');
    expect(first.fields).toMatchObject({
      appName: 'Code.exe',
      windowTitle: 'a.ts - Visual Studio Code',
      scene: 'coding',
    });

    // 同场景换标题：不产出
    snap = { ...snap, title: 'b.ts - Visual Studio Code' };
    vi.advanceTimersByTime(2000);
    expect(h.facts).toHaveLength(1);

    const transitions: Array<[WindowProbeResult, string]> = [
      [{ processName: 'WINWORD.EXE', title: '报告.docx', isFullscreen: false }, 'writing'],
      [{ processName: 'chrome.exe', title: '页面 - Google Chrome', isFullscreen: false }, 'browser'],
      [{ processName: 'explorer.exe', title: '', isFullscreen: false }, 'desktop'],
      [{ processName: 'zoom.exe', title: '周会', isFullscreen: false }, 'meeting_or_fullscreen'],
    ];
    for (const [next, scene] of transitions) {
      snap = next;
      vi.advanceTimersByTime(2000);
      const last = h.facts[h.facts.length - 1];
      expect(last.kind).toBe('WINDOW_SCENE_CHANGED');
      expect(last.fields.scene).toBe(scene);
      expect(last.fields.appName).toBe(next.processName);
      expect(last.fields.windowTitle).toBe(next.title);
    }

    const sceneFacts = h.facts.filter((f) => f.kind === 'WINDOW_SCENE_CHANGED');
    expect(sceneFacts).toHaveLength(5);
    // 白天不应有深夜守护事实
    expect(h.facts.some((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toBe(false);

    sensor.stop();
  });

  it('凌晨 1 点后高频输入 → 只产出 LATE_NIGHT_ACTIVE，字段正确且 30 分钟内不刷屏', () => {
    const night = new Date(2026, 11, 12, 1, 30, 0).getTime();
    const h = makeHarness({ now: night });
    const snap: WindowProbeResult = {
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
      idleMs: 60_000, // 恰好 1 分钟内有输入，属于高频活跃
    };
    const probe = vi.fn(() => snap);
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });
    sensor.start();

    vi.advanceTimersByTime(2000);
    const late = h.facts.filter((f) => f.kind === 'LATE_NIGHT_ACTIVE');
    expect(late).toHaveLength(1);
    expectValidFact(late[0]);
    expect(late[0].source).toBe('window');
    expect(late[0].hazard).toBe('none');
    expect(late[0].fields.localHour).toBe(1);
    expect(late[0].fields.idleMinutes).toBe(1);

    // 30 分钟内重复轮询不重复提醒
    vi.advanceTimersByTime(2000 * 10);
    expect(h.facts.filter((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toHaveLength(1);

    // 超过 30 分钟再次提醒
    h.setNow(night + 31 * 60_000);
    vi.advanceTimersByTime(2000);
    expect(h.facts.filter((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toHaveLength(2);

    sensor.stop();
  });

  it('白天即使高频输入也不产出深夜守护', () => {
    const day = new Date(2026, 11, 12, 10, 0, 0).getTime();
    const h = makeHarness({ now: day });
    const probe = vi.fn(() => ({
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
      idleMs: 1000,
    }));
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });
    sensor.start();

    vi.advanceTimersByTime(6000);
    expect(h.facts.some((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toBe(false);
    expect(h.facts.some((f) => f.kind === 'WINDOW_SCENE_CHANGED')).toBe(true);

    sensor.stop();
  });

  it('深夜但长时间无输入（idle > 60s）不产出守护事实；6 点后也不产出', () => {
    const h = makeHarness({ now: new Date(2026, 11, 12, 2, 0, 0).getTime() });
    const probe = vi.fn(() => ({
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
      idleMs: 300_000,
    }));
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });
    sensor.start();
    vi.advanceTimersByTime(4000);
    expect(h.facts.some((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toBe(false);
    sensor.stop();

    const h2 = makeHarness({ now: new Date(2026, 11, 12, 6, 0, 0).getTime() });
    const probe2 = vi.fn(() => ({
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
      idleMs: 1000,
    }));
    const sensor2 = createWindowActivitySensor(h2.ctx, { probe: probe2, intervalMs: 2000 });
    sensor2.start();
    vi.advanceTimersByTime(4000);
    expect(h2.facts.some((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toBe(false);
    sensor2.stop();
  });

  it('深夜守护只产出事实：事实种类受限，且传感器源码不含任何写盘/备份调用', () => {
    const night = new Date(2026, 11, 12, 1, 15, 0).getTime();
    const h = makeHarness({ now: night });
    const probe = vi.fn(() => ({
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
      idleMs: 1000,
    }));
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });
    sensor.start();
    vi.advanceTimersByTime(6000);

    // 深夜时段只允许出现场景事实与深夜守护事实，不得有任何备份/快照类事实。
    expect(h.facts.some((f) => f.kind === 'LATE_NIGHT_ACTIVE')).toBe(true);
    for (const fact of h.facts) {
      expect(['WINDOW_SCENE_CHANGED', 'LATE_NIGHT_ACTIVE']).toContain(fact.kind);
    }
    sensor.stop();

    // 源码级护栏：窗口传感器与其 PS 子进程 helper 不允许 import fs 或出现写/备份 API。
    const sourceDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'sensors');
    for (const fileName of ['window-activity.ts', 'ps-child.ts']) {
      const source = readFileSync(path.join(sourceDir, fileName), 'utf8');
      expect(source).not.toMatch(/from 'node:fs'|require\('fs'\)/);
      expect(source).not.toMatch(
        /writeFileSync|writeFile\(|appendFileSync|appendFile\(|copyFileSync|copyFile\(|mkdirSync|mkdir\(|renameSync|rename\(|backup/i,
      );
    }
  });

  it('probe 抛错时不崩、不产出，stop 正常', () => {
    const h = makeHarness();
    const probe = vi.fn(() => {
      throw new Error('probe boom');
    });
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });

    expect(() => sensor.start()).not.toThrow();
    expect(() => vi.advanceTimersByTime(6000)).not.toThrow();
    expect(h.facts).toHaveLength(0);
    expect(h.log.calls.warn.length).toBeGreaterThan(0);
    expect(() => sensor.stop()).not.toThrow();
  });

  it('stop 后不再轮询', () => {
    const h = makeHarness();
    const probe = vi.fn(() => ({
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
    }));
    const sensor = createWindowActivitySensor(h.ctx, { probe, intervalMs: 2000 });
    sensor.start();
    vi.advanceTimersByTime(2000);
    const callsBeforeStop = probe.mock.calls.length;

    sensor.stop();
    vi.advanceTimersByTime(10000);
    expect(probe.mock.calls.length).toBe(callsBeforeStop);
  });
});

// ───────────────────────── app-watcher 占位 ─────────────────────────

describe('app-watcher 占位传感器', () => {
  it('start/stop 不抛错、不产出事实，只记一条「本期未启用」日志', () => {
    const h = makeHarness();
    const watcher = createAppWatcherSensor(h.ctx);
    expect(watcher.id).toBe('app-watcher');

    expect(() => watcher.start()).not.toThrow();
    expect(() => watcher.start()).not.toThrow(); // 重复 start 也只记一条
    expect(() => watcher.stop()).not.toThrow();

    expect(h.facts).toHaveLength(0);
    const infoMessages = h.log.calls.info.map((args) => String(args[0]));
    expect(infoMessages.some((m) => m.includes('未启用'))).toBe(true);
    expect(h.log.calls.info).toHaveLength(1);
  });
});

// ───────────────────────── createSensors 组装与降级 ─────────────────────────

describe('createSensors 组装', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('两个开关都关时返回空数组，不启动任何传感器/子进程', () => {
    const h = makeHarness();
    const sensors = createSensors(h.ctx, { clipboard: false, windowActivity: false });
    expect(sensors).toEqual([]);
  });

  it('不注册 app-watcher：返回列表中不存在该 id', () => {
    const h = makeHarness();
    const sensors = createSensors(h.ctx, { clipboard: false, windowActivity: false });
    expect(sensors.some((s) => s.id === 'app-watcher')).toBe(false);
  });

  it('一个传感器 reader 持续抛错，不影响另一个传感器照常产出', () => {
    const h = makeHarness();
    const badReader = vi.fn(() => {
      throw new Error('reader down');
    });
    const goodProbe = vi.fn(() => ({
      processName: 'Code.exe',
      title: 'a.ts',
      isFullscreen: false,
      idleMs: 1000,
    }));

    const clipboard = createClipboardSensor(h.ctx, { readText: badReader, intervalMs: 800 });
    const windowActivity = createWindowActivitySensor(h.ctx, { probe: goodProbe, intervalMs: 2000 });

    expect(() => {
      clipboard.start();
      windowActivity.start();
    }).not.toThrow();

    vi.advanceTimersByTime(4000);

    expect(
      h.facts.some((f) => f.source === 'window' && f.kind === 'WINDOW_SCENE_CHANGED'),
    ).toBe(true);
    expect(h.facts.some((f) => f.source === 'clipboard')).toBe(false);

    expect(() => {
      clipboard.stop();
      windowActivity.stop();
    }).not.toThrow();
  });
});
