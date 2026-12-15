/**
 * 空闲自演调度器（第三轮新增）。
 *
 * 解决的矛盾：ScriptWriter.write() 是同步的，而 LLM 调用是异步的。
 * 不把 write() 改成 Promise 去污染整条同步事实管线，而是采用「预生成 + 排队」：
 *
 *   无事件空闲达到阈值（30~60s 随机）
 *     → 异步触发 generator.generate()（LLM 或模板兜底，内部已吞异常）
 *     → 结果过守卫后放进待播队列
 *     → 同步 tick() 取出队首，经 bus.emitScript() 立即播出（复用既有 WS 广播链路）
 *
 * 打断/重置：任何 bus.onFact（传感器/桥接/演示事实）、bus.onScript（任何剧本播出）、
 * 以及 server 转发的用户 STAGE_EVENT 都会调用 notifyActivity() 重置空闲计时。
 *
 * 成本控制：总开关 + 两次空闲剧本最小间隔 + 每日上限；只在空闲触发，不做循环压测。
 * 免打扰（DND）期间不触发、不清队列外的东西，队列里的积压直接丢弃，避免打扰用户。
 */

import { isPlayScriptMessage, type PlayScriptMessage } from '@dsh-stage/protocol';
import type { StageBus } from './bus';
import type { Director } from './director';
import type { Logger } from './logger';
import type { LlmScriptGenerator } from './script-writer/llm-script';

export interface IdleStageConfig {
  /** 空闲自演总开关（settings.llm.idle.enabled，可被 DSH_STAGE_IDLE_ENABLED 覆盖）。 */
  enabled: boolean;
  /** 空闲阈值下限 ms（默认 30000）。 */
  minIntervalMs: number;
  /** 空闲阈值上限 ms（默认 60000）；每次重置在区间内随机取一个阈值。 */
  maxIntervalMs: number;
  /** 两次空闲剧本之间的最小间隔 ms（防刷屏，默认 180000）。 */
  minGapMs: number;
  /** 每个本地自然日最多播出的空闲剧本数（默认 30，一天几十次量级）。 */
  dailyLimit: number;
  /** 同步 tick 轮询间隔 ms（默认 1000）。 */
  tickMs: number;
  /** 待播队列最大长度，超出丢最旧。 */
  queueMax: number;
  /** 内存里保留的最近台词条数（去重历史）。 */
  historyStore: number;
  /** 喂给模型的最近台词条数。 */
  historyPrompt: number;
}

export interface IdleStageSnapshot {
  running: boolean;
  enabled: boolean;
  lastActivityAt: number;
  thresholdMs: number;
  lastAttemptAt: number;
  lastEmittedAt: number;
  countToday: number;
  dayKey: string;
  generating: boolean;
  queueLength: number;
  historySize: number;
}

export interface IdleStage {
  start(): void;
  stop(): void;
  /** 外来事件（事实/剧本/用户交互）重置空闲计时。 */
  notifyActivity(): void;
  /** 同步 tick：先出队播出，再判断是否发起异步生成（测试可直接调用）。 */
  tick(): void;
  recentLines(): string[];
  snapshot(): IdleStageSnapshot;
}

export interface IntervalHandle {
  unref?: () => void;
}

export interface IdleStageDeps {
  bus: StageBus;
  log: Logger;
  director: Director;
  generator: LlmScriptGenerator;
  config: IdleStageConfig;
  clock?: () => number;
  /** [0,1) 随机源，测试可注入确定性值。 */
  random?: () => number;
  setIntervalImpl?: (fn: () => void, ms: number) => IntervalHandle;
  clearIntervalImpl?: (handle: IntervalHandle) => void;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

/**
 * 组装空闲调度配置。settings 段（已由 resolveLlmConfig 归一化）为底，
 * DSH_STAGE_IDLE_* 环境变量覆盖，便于实跑时把 30~60s 阈值临时调小做验证。
 */
export function loadIdleConfig(
  env: NodeJS.ProcessEnv = process.env,
  idle?: { enabled?: boolean; minIntervalMs?: number; maxIntervalMs?: number },
): IdleStageConfig {
  const enabled = parseBool(env.DSH_STAGE_IDLE_ENABLED) ?? idle?.enabled ?? true;
  const min = parsePositiveInt(env.DSH_STAGE_IDLE_MIN_MS) ?? idle?.minIntervalMs ?? 30_000;
  const max = parsePositiveInt(env.DSH_STAGE_IDLE_MAX_MS) ?? idle?.maxIntervalMs ?? 60_000;
  return {
    enabled,
    minIntervalMs: Math.min(min, max),
    maxIntervalMs: Math.max(min, max),
    minGapMs: parsePositiveInt(env.DSH_STAGE_IDLE_MIN_GAP_MS) ?? 180_000,
    dailyLimit: parsePositiveInt(env.DSH_STAGE_IDLE_DAILY_LIMIT) ?? 30,
    tickMs: parsePositiveInt(env.DSH_STAGE_IDLE_TICK_MS) ?? 1_000,
    queueMax: 3,
    historyStore: 20,
    historyPrompt: 10,
  };
}

function dayKeyOf(now: number): string {
  const d = new Date(now);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function createIdleStage(deps: IdleStageDeps): IdleStage {
  const log = deps.log.child('idle-stage');
  const cfg = deps.config;
  const clock = deps.clock ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const setIntervalImpl = deps.setIntervalImpl ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearIntervalImpl = deps.clearIntervalImpl ?? ((h: IntervalHandle) => clearInterval(h as unknown as NodeJS.Timeout));

  let started = false;
  let timer: IntervalHandle | null = null;
  let unsubFact: (() => void) | null = null;
  let unsubScript: (() => void) | null = null;

  let lastActivityAt = clock();
  let thresholdMs = rollThreshold();
  let lastAttemptAt = 0;
  let lastEmittedAt = 0;
  let dayKey = dayKeyOf(clock());
  let countToday = 0;
  let generating = false;
  const queue: PlayScriptMessage[] = [];
  const history: string[] = [];

  function rollThreshold(): number {
    if (cfg.maxIntervalMs <= cfg.minIntervalMs) return cfg.minIntervalMs;
    return Math.round(cfg.minIntervalMs + random() * (cfg.maxIntervalMs - cfg.minIntervalMs));
  }

  function isDnd(now: number): boolean {
    try {
      return deps.director.snapshot().dndUntil > now;
    } catch {
      // 导演快照异常时按「不拦截」处理，避免空闲功能被连带卡死。
      return false;
    }
  }

  function collectHistory(script: PlayScriptMessage): void {
    for (const beat of script.timeline) {
      if (typeof beat.bubble === 'string' && beat.bubble.trim().length > 0) {
        history.push(beat.bubble.trim());
        while (history.length > cfg.historyStore) history.shift();
      }
    }
  }

  function notifyActivity(): void {
    const now = clock();
    lastActivityAt = now;
    thresholdMs = rollThreshold();
  }

  function rollDayIfNeeded(now: number): void {
    const key = dayKeyOf(now);
    if (key !== dayKey) {
      dayKey = key;
      countToday = 0;
    }
  }

  async function runGeneration(): Promise<void> {
    try {
      const ctx = {
        now: clock(),
        resident: deps.director.snapshot().resident,
        settings: deps.director.getSettings(),
        history: history.slice(-cfg.historyPrompt),
      };
      const script = await deps.generator.generate(ctx);
      if (script) {
        if (queue.length >= cfg.queueMax) queue.shift();
        queue.push(script);
      }
    } catch (err) {
      // 双保险：生成器内部已吞异常，这里再兜一层，绝不让异步路径炸到主循环。
      log.error('空闲生成异常（已吞掉）', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      generating = false;
    }
  }

  /** 同步 tick：先播队列，再决定是否触发异步生成。 */
  function tick(): void {
    const now = clock();
    rollDayIfNeeded(now);

    // 1) 同步侧出口：把预生成好的剧本取出来立即播出。
    if (queue.length > 0) {
      if (isDnd(now)) {
        queue.length = 0;
      } else {
        const script = queue.shift();
        if (script && isPlayScriptMessage(script)) {
          deps.bus.emitScript(script);
          lastEmittedAt = now;
          countToday += 1;
        } else {
          log.warn('待播队列里的剧本未过守卫，已丢弃');
        }
      }
    }

    // 2) 触发判定。
    if (!cfg.enabled || generating) return;
    if (queue.length > 0) return; // 有积压先不生成，避免越堆越多。
    if (isDnd(now)) return;
    if (now - lastActivityAt < thresholdMs) return;
    if (now - lastAttemptAt < cfg.minGapMs) return;
    if (countToday >= cfg.dailyLimit) return;

    lastAttemptAt = now;
    generating = true;
    log.info('空闲自演触发生成', { idleMs: now - lastActivityAt, thresholdMs, countToday });
    void runGeneration();
  }

  function start(): void {
    if (started) return;
    started = true;
    // 任何事实/剧本播出都算「有活动」，重置空闲计时。
    unsubFact = deps.bus.onFact(() => notifyActivity());
    unsubScript = deps.bus.onScript((script) => {
      collectHistory(script);
      notifyActivity();
    });
    timer = setIntervalImpl(tick, cfg.tickMs);
    timer.unref?.();
    log.info('空闲自演调度器已启动', {
      enabled: cfg.enabled,
      thresholdMs: `${cfg.minIntervalMs}~${cfg.maxIntervalMs}`,
      minGapMs: cfg.minGapMs,
      dailyLimit: cfg.dailyLimit,
    });
  }

  function stop(): void {
    if (!started) return;
    started = false;
    if (timer) clearIntervalImpl(timer);
    timer = null;
    unsubFact?.();
    unsubScript?.();
    unsubFact = null;
    unsubScript = null;
    queue.length = 0;
  }

  return {
    start,
    stop,
    notifyActivity,
    tick,
    recentLines: () => [...history],
    snapshot: () => ({
      running: started,
      enabled: cfg.enabled,
      lastActivityAt,
      thresholdMs,
      lastAttemptAt,
      lastEmittedAt,
      countToday,
      dayKey,
      generating,
      queueLength: queue.length,
      historySize: history.length,
    }),
  };
}
