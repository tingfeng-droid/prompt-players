/**
 * dsh 侧极薄 Cordis 插件入口。
 *
 * 官方插件形态（asar 内 dsh-doc 模板与 host-plugin.md 原文）：
 *   export function apply(ctx, config) { ... }
 * 在 apply 内用 ctx.on(...) 订阅事件、用 ctx.effect(...) 注册清理。
 *
 * 本插件只做一件事：订阅 dsh 主/子代理里程碑 → 转 FactEvent → WS 发给 stage-backend。
 * 任何启动期异常都在 apply 内隔离，绝不向 dsh 抛出。
 */

import type { FactEvent } from '@dsh-stage/protocol';
import { WsBridge } from './bridge.js';
import { DshObserver, type DshCordisContext } from './observer.js';
import { PLUGIN_VERSION, detectDshVersion, silentLogger, type PluginLogger } from './util.js';

/** 可选配置（cordis.patch.yml 的 config 或环境变量）。 */
export interface PluginConfig {
  /** 后端地址，默认 ws://127.0.0.1:17890；仅在需要时覆盖。 */
  url?: string;
  /** 打开调试日志（也可用环境变量 DSH_STAGE_DEBUG=1）。 */
  debug?: boolean;
}

function createLogger(debug: boolean): PluginLogger {
  if (!debug) return silentLogger;
  const prefix = '[dsh-stage-bridge]';
  return {
    debug: (...args: unknown[]) => {
      try {
        console.debug(prefix, ...args);
      } catch {
        /* 忽略日志异常 */
      }
    },
    info: (...args: unknown[]) => {
      try {
        console.info(prefix, ...args);
      } catch {
        /* 忽略日志异常 */
      }
    },
    warn: (...args: unknown[]) => {
      try {
        console.warn(prefix, ...args);
      } catch {
        /* 忽略日志异常 */
      }
    },
    error: (...args: unknown[]) => {
      try {
        console.error(prefix, ...args);
      } catch {
        /* 忽略日志异常 */
      }
    },
  };
}

export function apply(ctx: DshCordisContext, config?: PluginConfig): void {
  try {
    const url = config?.url || process.env.DSH_STAGE_WS_URL || 'ws://127.0.0.1:17890';
    const debug = config?.debug === true || process.env.DSH_STAGE_DEBUG === '1';
    const log = createLogger(debug);
    const dshVersion = detectDshVersion(log);

    const bridge = new WsBridge(url, { log, pluginVersion: PLUGIN_VERSION, dshVersion });
    const observer = new DshObserver(ctx, (fact: FactEvent) => bridge.sendFact(fact), log);

    observer.start();
    bridge.start();

    // Cordis fiber 卸载（插件停用/重载）时清理监听器与 socket。
    try {
      const effectCtx = ctx as unknown as {
        effect?: (execute: () => (() => void) | void) => unknown;
      };
      effectCtx.effect?.(() => () => {
        try {
          observer.dispose();
        } catch {
          /* 忽略清理异常 */
        }
        try {
          bridge.close();
        } catch {
          /* 忽略清理异常 */
        }
      });
    } catch (error) {
      log.error('注册清理 effect 失败（不影响事件转发）', error);
    }
  } catch (error) {
    // 最后一道防线：插件启动的任何意外都不得影响 dsh 主流程。
    try {
      console.error('[dsh-stage-bridge] apply 启动失败（已隔离，不影响 dsh）', error);
    } catch {
      /* 连日志都失败时也不再抛出 */
    }
  }
}

// 刻意只保留命名导出 `apply`，与 asar 内官方模板一致：
// dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/templates/decoration/index.js
// 全文仅 `export function apply() {}`。cordis-plugin-loader 的 unwrapExports 会把 ESM 模块
// 命名空间（含 apply 函数）交给 registry.plugin，由 registry.resolve 识别为对象插件。
