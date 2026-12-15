/**
 * idle-stage 调度器单测（第三轮）：
 * 空闲阈值触发 → 异步生成 → 入队 → 同步 tick 经 bus 播出；
 * 活动重置、最小间隔、每日上限、总开关、DND、生成器异常不炸主循环、
 * 台词历史收集、env 覆盖配置、stop 退订。全部用假时钟 + 不启动真实定时器。
 */

import { DEFAULT_STAGE_SETTINGS, isPlayScriptMessage, type PlayScriptMessage, type StageSettings } from '@dsh-stage/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createBus } from '../src/bus';
import { createIdleStage, loadIdleConfig, type IdleStageConfig } from '../src/idle-stage';
import type { Director } from '../src/director';
import { buildCustomIdleScript } from '../src/script-writer/timeline';
import { fakeClock } from './fixtures/clock';
import { makeFact } from './fixtures/facts';

function silentLog() {
  const noop = (): void => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLog() } as never;
}

const settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };

function makeScript(text = '空闲自演测试台词'): PlayScriptMessage {
  return buildCustomIdleScript({
    scriptId: 'script-idle-test',
    settings,
    contextRef: 'fact-idle-test',
    lines: [{ actor: 'claude', text }],
  });
}

function makeConfig(over: Partial<IdleStageConfig> = {}): IdleStageConfig {
  return {
    enabled: true,
    minIntervalMs: 30_000,
    maxIntervalMs: 60_000,
    minGapMs: 180_000,
    dailyLimit: 30,
    tickMs: 1_000,
    queueMax: 3,
    historyStore: 20,
    historyPrompt: 10,
    ...over,
  };
}

function makeDirector(dndUntil = 0): Director {
  return {
    snapshot: () => ({ resident: 'claude', dndUntil }) as ReturnType<Director['snapshot']>,
    getSettings: () => settings,
  } as unknown as Director;
}

function setup(opts: { config?: Partial<IdleStageConfig>; dndUntil?: number; generate?: ReturnType<typeof vi.fn> } = {}) {
  const clock = fakeClock(1_000_000);
  const bus = createBus(silentLog());
  const generate = opts.generate ?? vi.fn(async () => makeScript());
  const stage = createIdleStage({
    bus,
    log: silentLog(),
    director: makeDirector(opts.dndUntil ?? 0),
    generator: { generate },
    config: makeConfig(opts.config),
    clock: clock.now,
    random: () => 0.5, // 阈值固定取中点 45000ms
    setIntervalImpl: () => ({ unref() {} }), // 不启动真实定时器，手动 tick
    clearIntervalImpl: () => {},
  });
  const emitted: PlayScriptMessage[] = [];
  bus.onScript((s) => emitted.push(s));
  return { clock, bus, stage, generate, emitted };
}

async function waitForQueue(stage: ReturnType<typeof createIdleStage>, length: number): Promise<void> {
  await vi.waitFor(() => expect(stage.snapshot().queueLength).toBe(length), { timeout: 1000 });
}

describe('createIdleStage 触发与播出', () => {
  it('空闲达到阈值 → 异步生成入队 → 下一次同步 tick 经 bus 播出合法剧本', async () => {
    const { clock, stage, generate, emitted } = setup();
    stage.start();

    clock.advance(45_000);
    stage.tick(); // 触发异步生成
    await waitForQueue(stage, 1);
    expect(generate).toHaveBeenCalledTimes(1);

    stage.tick(); // 同步出口播出
    expect(emitted).toHaveLength(1);
    expect(isPlayScriptMessage(emitted[0])).toBe(true);
    expect(emitted[0].timeline.some((b) => b.bubble === '空闲自演测试台词')).toBe(true);
    expect(stage.snapshot().countToday).toBe(1);
  });

  it('任何 bus 事实都重置空闲计时：未到阈值不触发，到阈值才触发', async () => {
    const { clock, bus, stage, generate } = setup();
    stage.start();

    clock.advance(20_000);
    bus.emitFact(makeFact()); // 活动重置
    clock.advance(40_000); // 距重置仅 40s < 45s
    stage.tick();
    expect(generate).not.toHaveBeenCalled();

    clock.advance(5_000); // 距重置 45s
    stage.tick();
    await waitForQueue(stage, 1);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('两次空闲剧本之间受 minGap 限制，不刷屏', async () => {
    const { clock, stage, generate } = setup();
    stage.start();

    clock.advance(45_000);
    stage.tick();
    await waitForQueue(stage, 1);
    stage.tick(); // 播出第一份

    // 立刻再 tick：距上次尝试 < minGap(180s)，不生成
    stage.tick();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('达到每日上限后不再生成（本地日计数）', async () => {
    const { clock, stage, generate } = setup({ config: { dailyLimit: 1 } });
    stage.start();

    clock.advance(45_000);
    stage.tick();
    await waitForQueue(stage, 1);
    stage.tick();
    expect(stage.snapshot().countToday).toBe(1);

    clock.advance(200_000); // 超过阈值与 minGap
    stage.tick();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('enabled=false 时完全不触发', () => {
    const { clock, stage, generate } = setup({ config: { enabled: false } });
    stage.start();
    clock.advance(120_000);
    stage.tick();
    expect(generate).not.toHaveBeenCalled();
  });

  it('DND 免打扰期间不触发', () => {
    const { clock, stage, generate } = setup({ dndUntil: 9_999_999_999_999 });
    stage.start();
    clock.advance(120_000);
    stage.tick();
    expect(generate).not.toHaveBeenCalled();
  });

  it('生成器抛错不炸调度器：generating 复位，后续仍可工作', async () => {
    const generate = vi.fn(async () => {
      throw new Error('boom');
    });
    const { clock, stage } = setup({ generate });
    stage.start();
    clock.advance(45_000);
    expect(() => stage.tick()).not.toThrow();
    await vi.waitFor(() => expect(stage.snapshot().generating).toBe(false), { timeout: 1000 });
    expect(stage.snapshot().queueLength).toBe(0);
    // 再 tick 也不抛
    expect(() => stage.tick()).not.toThrow();
  });

  it('播出的台词进入最近历史，供下次喂回提示词防复读', async () => {
    const { clock, stage } = setup();
    stage.start();
    clock.advance(45_000);
    stage.tick();
    await waitForQueue(stage, 1);
    stage.tick();
    expect(stage.recentLines()).toContain('空闲自演测试台词');
  });

  it('stop 后退订 bus：之后的事实不再重置计时，running=false', () => {
    const { bus, stage } = setup();
    stage.start();
    expect(stage.snapshot().running).toBe(true);
    const before = stage.snapshot().lastActivityAt;
    stage.stop();
    expect(stage.snapshot().running).toBe(false);
    bus.emitFact(makeFact());
    expect(stage.snapshot().lastActivityAt).toBe(before);
  });
});

describe('loadIdleConfig', () => {
  it('env 覆盖 settings 与默认值', () => {
    const cfg = loadIdleConfig(
      {
        DSH_STAGE_IDLE_ENABLED: '0',
        DSH_STAGE_IDLE_MIN_MS: '5000',
        DSH_STAGE_IDLE_MAX_MS: '9000',
        DSH_STAGE_IDLE_MIN_GAP_MS: '12000',
        DSH_STAGE_IDLE_DAILY_LIMIT: '7',
        DSH_STAGE_IDLE_TICK_MS: '250',
      } as NodeJS.ProcessEnv,
      { enabled: true, minIntervalMs: 30_000, maxIntervalMs: 60_000 },
    );
    expect(cfg).toMatchObject({
      enabled: false,
      minIntervalMs: 5000,
      maxIntervalMs: 9000,
      minGapMs: 12_000,
      dailyLimit: 7,
      tickMs: 250,
    });
  });

  it('无 env 时用 settings.idle，再缺省用内置默认', () => {
    const fromSettings = loadIdleConfig({} as NodeJS.ProcessEnv, {
      enabled: false,
      minIntervalMs: 1000,
      maxIntervalMs: 2000,
    });
    expect(fromSettings.enabled).toBe(false);
    expect(fromSettings.minIntervalMs).toBe(1000);
    expect(fromSettings.maxIntervalMs).toBe(2000);

    const fallback = loadIdleConfig({} as NodeJS.ProcessEnv);
    expect(fallback).toMatchObject({
      enabled: true,
      minIntervalMs: 30_000,
      maxIntervalMs: 60_000,
      minGapMs: 180_000,
      dailyLimit: 30,
      tickMs: 1000,
    });
  });

  it('min>max 时自动交换，保证区间合法', () => {
    const cfg = loadIdleConfig(
      { DSH_STAGE_IDLE_MIN_MS: '9000', DSH_STAGE_IDLE_MAX_MS: '5000' } as NodeJS.ProcessEnv,
    );
    expect(cfg.minIntervalMs).toBe(5000);
    expect(cfg.maxIntervalMs).toBe(9000);
  });
});
