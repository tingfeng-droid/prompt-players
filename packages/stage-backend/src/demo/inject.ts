/**
 * 演示注入器：--demo 时按固定顺序往 bus 注入假事实。
 *
 * 覆盖（契约任务书）：
 * TASK_STARTED → CLUE_OR_ERROR → RETRY_PIVOT → TASK_COMPLETED、
 * CLIPBOARD_ERROR_STACK、CLIPBOARD_LONG_CONTENT、
 * 一条 hazard='critical' 的高危事实（验证禁演红线）、
 * 一条触发 group_debate 的事实（CLIPBOARD_DECISION_DILEMMA 对比纠结）。
 *
 * 所有事实都带真实形状的 fields（文件名 / 行号 / 测试数），
 * 用来证明剧本模板是从字段填充而不是编造；source 一律 'demo'。
 * 注入器只负责 bus.emitFact，不直接调导演（事实只有一条管道）。
 */

import type { FactEvent } from '@dsh-stage/protocol';
import type { StageBus } from '../bus';
import type { Logger } from '../logger';
import { newId } from '../util';

export interface DemoInjector {
  start(): void;
  stop(): void;
}

export interface DemoInjectorDeps {
  bus: StageBus;
  log: Logger;
  clock?: () => number;
  /** 相邻两条事实之间的间隔毫秒，默认 1200ms（测试可调小）。 */
  intervalMs?: number;
  /**
   * 循环注入（默认 false = 一轮打完就停）。
   *
   * 用途：真机验收。默认一轮 8 条事实在 10 秒内打完就停了，
   * 之后舞台上没剧本、气泡不显示，诊断快照量到的气泡宽度永远是
   * "未显示状态"的 60px，看不出真实布局对不对。
   * 循环起来才能持续拿到"气泡正在显示"的真机数据。
   */
  loop?: boolean;
}

/**
 * 演示节奏：1200ms 一条太快——每条事实都可能触发一整套剧本，交叉过渡 900ms，
 * 结果就是动作永远在"切"，观感极乱（用户实测反馈"动作非常违和"）。
 * 放到 2600ms 让每个动作至少完整播一半再切。
 */
const DEFAULT_INTERVAL_MS = 2_600;
const START_DELAY_MS = 400;

type FactFactory = (now: number) => FactEvent;

function buildFactSequence(): FactFactory[] {
  return [
    // 1) 接单开工：明确准备修改的模块
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'TASK_STARTED',
      hazard: 'none',
      summary: 'dsh 主代理接单：开始重构本地 WebSocket 传输层，目标模块 server/index.ts',
      fields: {
        module: 'packages/stage-backend/src/server',
        file: 'src/server/index.ts',
        agentRole: 'main',
        agentName: 'main-agent',
      },
    }),

    // 2) 关键线索 / 报错：带真实文件名与行号
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'CLUE_OR_ERROR',
      hazard: 'none',
      summary: '子代理在 server/index.ts 第 142 行发现 TypeError：读取 undefined 的 clients 属性',
      fields: {
        module: 'packages/stage-backend/src/server',
        file: 'src/server/index.ts',
        line: 142,
        errorType: 'TypeError',
        message: "Cannot read properties of undefined (reading 'clients')",
        agentRole: 'subagent',
        agentName: 'transport-subagent',
      },
    }),

    // 3) 首次尝试未通过，切换新方案重试
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'RETRY_PIVOT',
      hazard: 'none',
      summary: '第一次方案未通过，第 2 次尝试改用 noServer 模式自建 HTTP 服务并显式绑定 127.0.0.1',
      fields: {
        module: 'packages/stage-backend/src/server',
        file: 'src/server/index.ts',
        attempt: 2,
        newApproach: '改用 WebSocketServer({ noServer: true }) + http.createServer 显式 upgrade 路由',
        agentRole: 'subagent',
        agentName: 'transport-subagent',
      },
    }),

    // 4) 验收完工：修改文件数与测试结果
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'TASK_COMPLETED',
      hazard: 'none',
      summary: '传输层重构完工：修改 3 个文件，42 项测试全部通过（42/42）',
      fields: {
        module: 'packages/stage-backend',
        filesChanged: 3,
        testsPassed: 42,
        testsTotal: 42,
        agentRole: 'main',
        agentName: 'main-agent',
      },
    }),

    // 5) 剪贴板报错堆栈：hazard=elevated（不是高危，grok 可以吓唬，契约 5.2）
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'CLIPBOARD_ERROR_STACK',
      hazard: 'elevated',
      summary: '剪贴板里有一段报错堆栈：Button.test.ts 第 87 行 AssertionError，期望 1 实际 0',
      fields: {
        file: 'Button.test.ts',
        line: 87,
        errorType: 'AssertionError',
        message: 'expected 1 to equal 0',
        charCount: 312,
      },
    }),

    // 6) 剪贴板长文 / URL
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'CLIPBOARD_LONG_CONTENT',
      hazard: 'none',
      summary: '剪贴板里是一段 1280 字的长文，附带一个本地文档链接',
      fields: {
        charCount: 1280,
        url: 'https://example.com/docs/ws-transport',
      },
    }),

    // 7) 高危事实：真实构建崩溃（契约 5.2 红线触发条件之一），必须禁演 grok 造谣
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'CLUE_OR_ERROR',
      hazard: 'critical',
      summary: '真实构建崩溃：vite build 在 vite.config.ts 第 12 行失败，无法解析缺失插件',
      fields: {
        file: 'vite.config.ts',
        line: 12,
        errorType: 'BuildFailedError',
        message:
          'Failed to resolve import "./missing-plugin" from "vite.config.ts". Does the file exist?',
        module: 'packages/stage-overlay',
      },
    }),

    // 8) 对比纠结句式：触发全员圆桌 group_debate（方案 6.1：选 A 还是 B / 对比）
    (now) => ({
      id: newId('fact'),
      ts: now,
      source: 'demo',
      kind: 'CLIPBOARD_DECISION_DILEMMA',
      hazard: 'none',
      summary: '剪贴板里是一段对比纠结：WebSocket 服务到底用 ws 裸服务还是 noServer 自建 HTTP？选 A 还是 B？',
      fields: {
        charCount: 186,
        dilemma: ['用 ws 裸服务（port 选项）', '用 noServer 自建 HTTP 服务'],
      },
    }),
  ];
}

export function createDemoInjector(deps: DemoInjectorDeps): DemoInjector {
  const log = deps.log.child('demo');
  const clock = deps.clock ?? (() => Date.now());
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const sequence = buildFactSequence();
  const loop = deps.loop === true;

  let timer: NodeJS.Timeout | null = null;
  let index = 0;
  let running = false;

  function emitNext(): void {
    if (!running) return;
    if (index >= sequence.length) {
      if (!loop) {
        timer = null;
        running = false;
        log.info('演示假事实序列已全部注入完毕', { count: sequence.length });
        return;
      }
      // 循环模式：回到开头继续（先歇一轮间隔，别把总线打爆）。
      index = 0;
      log.info('演示假事实序列已打完，循环下一轮', { count: sequence.length });
    }

    const factory = sequence[index];
    index += 1;
    let fact: FactEvent;
    try {
      fact = factory(clock());
    } catch (err) {
      log.error('构造演示事实失败（跳过该条）', { error: err instanceof Error ? err.message : String(err) });
      scheduleNext();
      return;
    }

    try {
      deps.bus.emitFact(fact);
      log.info('注入演示事实', { index, kind: fact.kind, hazard: fact.hazard, id: fact.id });
    } catch (err) {
      // bus 自身已吞订阅者异常，这里再兜一层，保证注入器不崩。
      log.error('注入演示事实失败（已忽略）', { error: err instanceof Error ? err.message : String(err) });
    }
    scheduleNext();
  }

  function scheduleNext(): void {
    if (!running) return;
    timer = setTimeout(emitNext, intervalMs);
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      index = 0;
      log.info('演示注入器启动，将按固定顺序注入假事实', { count: sequence.length, intervalMs, loop });
      timer = setTimeout(emitNext, START_DELAY_MS);
    },

    stop(): void {
      running = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
