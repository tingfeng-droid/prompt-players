/**
 * 后端进程入口。
 *
 * 装配顺序（契约第 3 节数据管道）：
 *   config → logger → bus → settings → director(applySettings)
 *          → bus.onFact → director.handleFact → bus.emitScript
 *          → sensors(start) → server(start) → demo(可选)
 *
 * 无 dsh 时必须能独立启动并正常工作（bridge 初始 absent，等 BRIDGE_HELLO 才变 connected）。
 * SIGINT / SIGTERM 优雅退出：停 demo、停传感器、关 WebSocket，不留孤儿进程。
 */

import { createBridgeIngest } from './bridge';
import { createBus } from './bus';
import { HELP_TEXT, loadConfig } from './config';
import { createDemoInjector, type DemoInjector } from './demo/inject';
import { createDirector } from './director';
import { createFactLog } from './fact-log';
import { createIdleStage, loadIdleConfig, type IdleStage } from './idle-stage';
import { createLlmRouter, resolveLlmConfig } from './llm-client';
import { createLogger } from './logger';
import { createSensors, type Sensor } from './sensors';
import { createLlmScriptGenerator, createTemplateScriptWriter } from './script-writer';
import { createStageServer, type StageServer } from './server';
import { createSettingsStore } from './settings';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.stack ?? err.message : String(err);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const config = loadConfig(argv);

  if (config.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }

  const log = createLogger(config.logLevel);
  log.info('stage-backend 启动中', {
    host: config.host,
    port: config.port,
    demo: config.demo,
    clipboard: config.enableClipboard,
    windowActivity: config.enableWindowActivity,
    settingsFile: config.settingsFile ?? '(默认 %APPDATA%/dsh-desktop-stage/settings.json)',
  });

  // 1) 进程内总线
  const bus = createBus(log);

  // 2) 设置存储（读盘失败自动降级默认值，不崩）
  const settings = createSettingsStore({ file: config.settingsFile, log });

  // 3) 导演引擎：只返回剧本，不自己发 bus
  const director = createDirector({ bus, log });
  director.applySettings(settings.get());
  settings.onChange((next) => {
    try {
      director.applySettings(next);
    } catch (err) {
      log.error('director.applySettings 抛错（已吞掉）', { error: errorMessage(err) });
    }
  });

  // 3.5) 第三轮：可插拔 LLM + 空闲自演调度器。
  //   llm 段是后端私有配置（不进跨包 StageSettings 契约），由 settings.readLlm() 单独读、
  //   单独校验；主设置写盘时读回合并，不会冲掉它。
  const llmConfig = resolveLlmConfig({
    cli: config.llm,
    env: process.env,
    settings: settings.readLlm(),
  });
  const llmRouter = createLlmRouter({ config: llmConfig, log });
  // 网关发现是异步的（总预算 ≤3s），不阻塞 server 启动；ready 后向 stdout 打一行可 grep 日志。
  void llmRouter.ready
    .then((client) => {
      process.stdout.write(`${client.startupLine}\n`);
    })
    .catch(() => {
      // ready 设计上永不 reject；这里仅兜底，绝不让启动日志异常影响进程。
    });

  const templateWriter = createTemplateScriptWriter();
  const llmGenerator = createLlmScriptGenerator({
    router: llmRouter,
    writer: templateWriter,
    log,
  });
  const idleStage: IdleStage = createIdleStage({
    bus,
    log,
    director,
    generator: llmGenerator,
    config: loadIdleConfig(process.env, llmConfig.idle),
  });
  idleStage.start();

  // 4) 唯一事实管道：bus.onFact → director.handleFact → bus.emitScript
  bus.onFact((fact) => {
    let script = null;
    try {
      script = director.handleFact(fact);
    } catch (err) {
      log.error('director.handleFact 抛错（已吞掉，事实管道继续）', {
        error: errorMessage(err),
        factId: fact.id,
        kind: fact.kind,
      });
      return;
    }
    if (script) {
      bus.emitScript(script);
    }
  });

  // 5) 事实日志（第二轮）：默认落盘 %APPDATA%/dsh-desktop-stage/facts.jsonl，
  //    供桥接断线回填恢复 fromSeq；--no-fact-log 关闭。写失败内部吞掉，不影响主流程。
  const factLog = createFactLog({
    file: config.factLogFile,
    enabled: config.factLogEnabled,
    log,
  });
  log.info('事实日志状态', {
    enabled: factLog.enabled,
    file: factLog.path() ?? '(已关闭)',
  });

  // 6) dsh 桥接摄入（初始 absent；BRIDGE_HELLO 后由 server 调 setConnected）
  const bridge = createBridgeIngest({ bus, log, factLog });

  // 6) 传感器：工厂或启动失败都降级为「该传感器缺席」，进程继续跑（契约 5.6）
  let sensors: Sensor[] = [];
  try {
    sensors = createSensors(
      {
        bus,
        log,
        getSettings: () => settings.get(),
        clock: () => Date.now(),
      },
      {
        clipboard: config.enableClipboard,
        windowActivity: config.enableWindowActivity,
      },
    );
  } catch (err) {
    log.error('传感器工厂 createSensors 抛错，降级为无传感器运行', { error: errorMessage(err) });
    sensors = [];
  }

  const sensorIds: string[] = [];
  for (const sensor of sensors) {
    sensorIds.push(sensor.id);
    try {
      await sensor.start();
      log.info('传感器已启动', { id: sensor.id });
    } catch (err) {
      log.error(`传感器 ${sensor.id} 启动失败，降级为缺席`, { error: errorMessage(err) });
    }
  }

  // 7) WebSocket 服务（只监听 127.0.0.1；端口占用直接失败，不换端口）
  let server: StageServer | null = null;
  let demo: DemoInjector | null = null;
  let shuttingDown = false;

  const cleanup = async (): Promise<void> => {
    // 先停空闲调度器（清定时器、退订 bus），避免退出过程中再触发异步生成。
    try {
      idleStage.stop();
    } catch (err) {
      log.error('idleStage.stop 抛错（已忽略）', { error: errorMessage(err) });
    }
    if (demo) {
      demo.stop();
      demo = null;
    }
    await Promise.allSettled(
      sensors.map((sensor) => Promise.resolve(sensor.stop()).catch(() => undefined)),
    );
    if (server) {
      await server.stop().catch((err: unknown) => {
        log.error('server.stop 抛错（已忽略）', { error: errorMessage(err) });
      });
      server = null;
    }
  };

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`收到 ${signal}，开始优雅退出...`);
    await cleanup();
    log.info('stage-backend 已退出');
    // 显式退出，避免传感器/定时器残留句柄导致进程不退（不留孤儿进程）。
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  try {
    server = createStageServer({
      config,
      bus,
      director,
      settings,
      bridge,
      log,
      sensorIds,
      factLogEnabled: factLog.enabled,
      // 任意合法用户事件（点击/拖拽/设置变更/清场）都重置空闲自演计时。
      onActivity: () => idleStage.notifyActivity(),
    });
    const address = await server.start();
    log.info('stage-backend 就绪', {
      url: `ws://${address.host}:${address.port}`,
      sensorIds,
      dshBridge: bridge.isConnected() ? 'connected' : 'absent',
    });
  } catch (err) {
    log.error('WebSocket 服务启动失败，进程退出（后端不会自动更换端口）', {
      error: errorMessage(err),
    });
    await cleanup();
    process.exitCode = 1;
    return;
  }

  // 8) 可选：--demo 注入假事实（在 server 就绪后启动，保证前端能收到剧本）
  if (config.demo) {
    demo = createDemoInjector({ bus, log, loop: config.demoLoop });
    demo.start();
  }
}

// typeof 守卫同时兼容编译后的 CommonJS（require.main === module）与 vitest 的 ESM 转换环境。
if (typeof require !== 'undefined' && require.main === module) {
  void main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[stage-backend] fatal: ${msg}\n`);
    process.exitCode = 1;
  });
}
