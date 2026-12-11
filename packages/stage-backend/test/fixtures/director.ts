/**
 * director 测试装配：真实 bus + 静默 logger + 假时钟 + 确定性 scriptId。
 * 不使用任何兄弟模块（settings/server/sensors 均不参与）。
 */

import { DEFAULT_STAGE_SETTINGS, type StageSettings } from '@dsh-stage/protocol';
import { createBus } from '../../src/bus';
import { createLogger } from '../../src/logger';
import { createDirector, type Director } from '../../src/director';
import { fakeClock, type FakeClock } from './clock';

export interface DirectorHarness {
  director: Director;
  clock: FakeClock;
  bus: ReturnType<typeof createBus>;
  scriptIds: string[];
}

export function setupDirector(opts: { level?: StageSettings['chatterLevel']; start?: number } = {}): DirectorHarness {
  const clock = fakeClock(opts.start ?? 1_000_000);
  const bus = createBus(createLogger('error'));
  let n = 0;
  const scriptIds: string[] = [];
  const director = createDirector({
    bus,
    log: createLogger('error'),
    clock: clock.now,
    idGen: () => {
      const id = `script-${++n}`;
      scriptIds.push(id);
      return id;
    },
  });
  if (opts.level) {
    director.applySettings({ ...DEFAULT_STAGE_SETTINGS, chatterLevel: opts.level });
  }
  return { director, clock, bus, scriptIds };
}
