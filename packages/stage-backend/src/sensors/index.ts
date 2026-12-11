/**
 * 传感器注册接口（乐高式可扩展）。
 *
 * 硬约定：
 * - 传感器只往 bus.emitFact() 写，绝不直接调导演引擎或 WebSocket。
 * - 纯本地、零 Token、零入侵：不注入/不 Hook 第三方客户端内存与数据库。
 * - start()/stop() 失败不得让进程崩溃；启动失败要记日志并降级为「该传感器缺席」。
 * - 剪贴板与窗口标题正常读取，不做敏感信息过滤；clipboardWatch=false 时剪贴板哨兵必须停采。
 * - app-watcher 本期不实现：不注册、不产出事实，仅保留工厂与接口。
 */

import type { StageSettings } from '@dsh-stage/protocol';
import type { StageBus } from '../bus';
import type { Logger } from '../logger';
import { createAppWatcherSensor } from './app-watcher';
import { createClipboardSensor } from './clipboard';
import { createWindowActivitySensor } from './window-activity';

export interface Sensor {
  /** 唯一 id，会出现在 HELLO.sensors 里。 */
  readonly id: string;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

export interface SensorContext {
  bus: StageBus;
  log: Logger;
  /** 读当前设置（每次轮询都读，保证托盘开关即时生效）。 */
  getSettings(): StageSettings;
  /** 注入时钟（epoch ms）。 */
  clock(): number;
}

/** 剪贴板读取器：返回当前剪贴板文本；读不到返回 null。默认实现走系统剪贴板。 */
export type ClipboardReader = () => string | null;

export interface ClipboardSensorOptions {
  /** 注入读取器（测试用）。 */
  readText?: ClipboardReader;
  /** 轮询间隔，默认 800ms。 */
  intervalMs?: number;
}

/** 前台窗口快照。 */
export interface WindowProbeResult {
  processName: string;
  title: string;
  /** 是否全屏（独占全屏或无边框全屏）。 */
  isFullscreen: boolean;
  /** 距上次键鼠输入的毫秒数；拿不到则为 undefined。 */
  idleMs?: number;
}

export type WindowProbe = () => WindowProbeResult | null;

export interface WindowActivitySensorOptions {
  /** 注入探针（测试用）。 */
  probe?: WindowProbe;
  /** 轮询间隔，默认 2000ms。 */
  intervalMs?: number;
}

// 工厂与纯函数从各实现模块转出，保持 `@/sensors` 单一入口可用。
export { createClipboardSensor, classifyClipboardText, extractErrorLocation, extractDilemma, extractUrl } from './clipboard';
export { createWindowActivitySensor, classifyWindow } from './window-activity';
export { createAppWatcherSensor } from './app-watcher';

export interface SensorSelection {
  clipboard: boolean;
  windowActivity: boolean;
}

/**
 * 按配置组装传感器列表；app-watcher 本期不注册。
 * 任一传感器创建/启动失败：记日志并降级为缺席（不放进返回列表），
 * 其余传感器照常启动，绝不让进程崩溃。
 */
export function createSensors(ctx: SensorContext, selection: SensorSelection): Sensor[] {
  const sensors: Sensor[] = [];

  if (selection.clipboard) {
    try {
      const sensor = createClipboardSensor(ctx);
      const result = sensor.start();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((err: unknown) => {
          ctx.log.error('剪贴板传感器异步启动失败，已降级为缺席', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      sensors.push(sensor);
    } catch (err) {
      ctx.log.error('剪贴板传感器启动失败，已降级为缺席', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (selection.windowActivity) {
    try {
      const sensor = createWindowActivitySensor(ctx);
      const result = sensor.start();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((err: unknown) => {
          ctx.log.error('窗口活动传感器异步启动失败，已降级为缺席', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      sensors.push(sensor);
    } catch (err) {
      ctx.log.error('窗口活动传感器启动失败，已降级为缺席', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 注意：app-watcher 本期不注册（createAppWatcherSensor 仅保留接口与注册方式）。
  return sensors;
}
