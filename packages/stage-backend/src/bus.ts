/**
 * 进程内事件总线：事实（FactEvent）进、剧本（PlayScriptMessage）出、设置同步。
 *
 * 约定：
 * - 事实只有一条管道：传感器 / dsh 桥接 / 演示注入 一律 bus.emitFact()；
 *   由 index.ts 统一订阅并交给导演引擎。
 * - 导演引擎产出的剧本一律 bus.emitScript()，由 WebSocket 服务广播给前端。
 * - 任何订阅者抛异常都不能影响发布者，也不能让进程崩溃。
 */

import type { FactEvent, PlayScriptMessage, StageSettings } from '@dsh-stage/protocol';
import type { Logger } from './logger';

export type SettingsReason = 'snapshot' | 'changed';
export type BridgeStatus = 'connected' | 'absent';

export interface StageBus {
  emitFact(fact: FactEvent): void;
  onFact(handler: (fact: FactEvent) => void): () => void;

  emitScript(script: PlayScriptMessage): void;
  onScript(handler: (script: PlayScriptMessage) => void): () => void;

  emitSettings(settings: StageSettings, reason: SettingsReason): void;
  onSettings(handler: (settings: StageSettings, reason: SettingsReason) => void): () => void;

  emitBridgeStatus(status: BridgeStatus): void;
  onBridgeStatus(handler: (status: BridgeStatus) => void): () => void;
}

type Unsub = () => void;

function createChannel<T>(log: Logger, name: string) {
  const handlers = new Set<(value: T) => void>();
  return {
    emit(value: T): void {
      for (const h of [...handlers]) {
        try {
          h(value);
        } catch (err) {
          log.error(`bus handler failed on ${name}`, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    },
    on(handler: (value: T) => void): Unsub {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}

export function createBus(log: Logger): StageBus {
  const facts = createChannel<FactEvent>(log, 'fact');
  const scripts = createChannel<PlayScriptMessage>(log, 'script');
  const settings = createChannel<{ settings: StageSettings; reason: SettingsReason }>(log, 'settings');
  const bridge = createChannel<BridgeStatus>(log, 'bridge-status');

  return {
    emitFact: facts.emit,
    onFact: facts.on,
    emitScript: scripts.emit,
    onScript: scripts.on,
    emitSettings: (s, reason) => settings.emit({ settings: s, reason }),
    onSettings: (h) => settings.on((v) => h(v.settings, v.reason)),
    emitBridgeStatus: bridge.emit,
    onBridgeStatus: bridge.on,
  };
}
