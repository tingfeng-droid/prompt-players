/**
 * 外部软件/微信未读哨兵（方案 6.3）—— **本期不实现**，只保留接口与注册方式。
 *
 * 硬约束：
 * - 绝不注入、Hook 或读取微信等第三方客户端内存与本地数据库；
 * - start() 不抛错、不产出任何 FactEvent，只记一条「本期未启用」日志；
 * - stop() 幂等无副作用。
 *
 * 下一期若实现，仍须走 bus.emitFact() 唯一管道，并在 index.ts 的 createSensors 里显式注册。
 */

import type { Sensor, SensorContext } from './index';

export function createAppWatcherSensor(ctx: SensorContext): Sensor {
  const log = ctx.log.child('app-watcher');
  let started = false;

  return {
    id: 'app-watcher',

    start(): void {
      if (started) return;
      started = true;
      try {
        log.info('app-watcher 本期未启用（微信/外部软件未读哨兵留待后续版本），不采集任何事实');
      } catch {
        // 日志本身也不允许让 start 抛错。
      }
    },

    stop(): void {
      // 占位传感器没有定时器、子进程或订阅，无需清理。
    },
  };
}
