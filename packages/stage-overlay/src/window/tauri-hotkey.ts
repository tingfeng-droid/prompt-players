/**
 * tauri-hotkey.ts — 全局清场热键 glue（允许 import `@tauri-apps/api`）。
 *
 * 关键事实（已核对 @tauri-apps/api@2.13.0 与官方插件源码）：
 * - `@tauri-apps/api@2.13.0` 已**移除** global-shortcut 模块，官方把它拆到独立插件
 *   `@tauri-apps/plugin-global-shortcut`；但本任务**不许新增 npm 依赖**，
 *   因此这里直接用已装的 `@tauri-apps/api/core` 的 `invoke` + `Channel` 调插件 IPC：
 *     invoke('plugin:global-shortcut|register', { shortcuts: string[], handler: Channel })
 *     invoke('plugin:global-shortcut|unregister', { shortcuts: string[] })
 *   Rust 侧只需在 src-tauri 注册 `tauri-plugin-global-shortcut`（见 src-tauri/src/lib.rs）。
 * - 插件事件形状：{ shortcut: string; id: number; state: 'Pressed' | 'Released' }，只在 Pressed 触发。
 * - 主组合 Ctrl+Alt+Shift+P，失败自动试备选 Ctrl+Alt+Shift+X；**禁止 Alt+Esc**（纯逻辑 hotkey.ts 已拦截）。
 * - 全部失败返回 degraded，由 main 挂载窗口内清场按钮 + 提示（契约 §5.6）。
 *
 * 本机无 cargo，本文件未编译/未运行；注册是否成功只能在装好 Rust 的 Tauri 运行时实测。
 */

import { Channel, invoke } from '@tauri-apps/api/core';

import {
  classifyRegistrationOutcome,
  initHotkeyReg,
  planHotkeyRegistration,
  reduceHotkeyReg,
  toPluginAccelerator,
  type HotkeyRegState,
} from './hotkey';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface HotkeyHandle {
  readonly accelerator: string;
  unregister(): Promise<void>;
}

export interface RegisterPanicHotkeyResult {
  /** registered=主组合成功；fallback-registered=备选成功；degraded=全部失败需窗口内按钮。 */
  state: HotkeyRegState;
  accelerator: string | null;
  usedFallback: boolean;
  handle: HotkeyHandle | null;
  /** 失败原因（degraded 时可能有值），用于提示。 */
  reason?: string;
}

interface ShortcutEvent {
  shortcut: string;
  id: number;
  state: 'Pressed' | 'Released';
}

export async function registerPanicHotkey(
  onPanic: () => void,
): Promise<RegisterPanicHotkeyResult> {
  const plan = planHotkeyRegistration();
  let primaryOk = false;
  let fallbackOk = false;
  let registeredAcc: string | null = null;
  let activeChannel: Channel<ShortcutEvent> | null = null;
  let lastError: unknown = null;

  // ⚠️ 先清掉上一次注册（2026-12-14 实测定位）。
  //
  // 症状：启动时热键是好的，改一行前端代码触发 vite 整页重载之后，
  // 右上角就冒出「立即清场」按钮 + "热键注册失败（可能被占用）"提示。
  // 原因不是被别的软件占了，而是**本进程上一轮注册还挂在 global-hotkey 里**：
  // 页面重载只重建了 JS 侧，Rust 侧那张快捷键表没动，
  // 第二次 register 同一组合直接报 already registered。
  // 插件提供了 unregister_all，这里先清一遍；清不掉（隔离/权限）也不影响继续试。
  try {
    await invoke('plugin:global-shortcut|unregister_all');
  } catch {
    /* 没有可清的或插件不让清，都不致命 */
  }

  for (let i = 0; i < plan.attempts.length; i += 1) {
    const acc = plan.attempts[i];
    const pluginAcc = toPluginAccelerator(acc);
    try {
      const channel = new Channel<ShortcutEvent>();
      channel.onmessage = (msg) => {
        if (msg && msg.state === 'Pressed') {
          try {
            onPanic();
          } catch {
            /* 清场回调异常不能影响热键通道 */
          }
        }
      };
      // 保活：handle 与本闭包都持有 channel 引用，避免被 GC 回收导致回调失效。
      activeChannel = channel;
      await invoke('plugin:global-shortcut|register', {
        shortcuts: [pluginAcc],
        handler: channel,
      });
      registeredAcc = acc;
      if (i === 0) primaryOk = true;
      else fallbackOk = true;
      break;
    } catch (err) {
      lastError = err;
      activeChannel = null;
      // 主组合被占用/权限不足 → 继续尝试备选。
    }
  }

  const outcome = classifyRegistrationOutcome(primaryOk, fallbackOk);
  if (outcome.state === 'degraded' || !registeredAcc) {
    return {
      state: 'degraded',
      accelerator: null,
      usedFallback: false,
      handle: null,
      reason: lastError instanceof Error ? lastError.message : lastError ? String(lastError) : 'unknown',
    };
  }

  const state = reduceHotkeyReg(initHotkeyReg(), {
    type: 'registered',
    accelerator: registeredAcc,
    usedFallback: outcome.usedFallback,
  });
  const acc = registeredAcc;
  const channel = activeChannel;

  const handle: HotkeyHandle = {
    accelerator: acc,
    async unregister(): Promise<void> {
      try {
        await invoke('plugin:global-shortcut|unregister', {
          shortcuts: [toPluginAccelerator(acc)],
        });
      } catch {
        /* 注销失败不致命 */
      }
      // 显式释放通道引用。
      if (channel) {
        try {
          (channel as any).onmessage = null;
        } catch {
          /* ignore */
        }
      }
    },
  };

  return { state, accelerator: acc, usedFallback: outcome.usedFallback, handle };
}
