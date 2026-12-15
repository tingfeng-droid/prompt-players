/**
 * main.ts — Tauri 舞台窗口层组合根（允许 import `@tauri-apps/api`）。
 *
 * 本文件只做「装配」，不写具体窗口/托盘/热键/网络细节：
 * - 纯逻辑（src/window/*.ts 非 tauri-*）负责判定与状态机，可单测；
 * - tauri-window / tauri-tray / tauri-hotkey 是薄 Tauri glue；
 * - stage-bridge 是 WebSocket 传输；
 * - 时间轴播放器由 MainAgent 实现并以可选 `player` 注入（见 src/player/contract.ts），
 *   本文件**不实现播放器**，也不 import `src/stage/actor-loader`。
 *
 * 启动：仅在 Tauri webview（存在 __TAURI_INTERNALS__）自动 bootstrap；
 * 普通浏览器/测试 import 不会自动起 Tauri 窗口。可用 `bootstrap({ autoStart: true })` 强制。
 */

import {
  DEFAULT_STAGE_SETTINGS,
  isActorId,
  type PlayScriptMessage,
  type StageSettings,
} from '@dsh-stage/protocol';

import { createTauriStageWindow, type TauriStageWindow } from './window/tauri-window';
import { createTray, type TrayHandle } from './window/tauri-tray';
import { registerPanicHotkey, type HotkeyHandle } from './window/tauri-hotkey';
import { createStageBridge, type StageBridge } from './window/stage-bridge';
import { applyTrayAction } from './window/tray-model';
import { buildActorClicked, buildPanicClear, buildSettingsChanged } from './window/events';
import * as dom from './window/dom';
import type { StagePlayer, StagePlayerHost } from './player/contract';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface BootstrapOptions {
  /** 可选的时间轴播放器实现（MainAgent 交付）；不传则窗口层只做透明穿透与托盘/热键。 */
  player?: StagePlayer;
  /** 后端 WebSocket 地址，默认 ws://127.0.0.1:17890。 */
  wsUrl?: string;
  /** 是否自动启动；默认仅在 Tauri 环境自动启动。 */
  autoStart?: boolean;
}

export interface StageApp {
  readonly isTauri: boolean;
  readonly settings: StageSettings;
  /** 本地清场 + 发 PANIC_CLEAR（热键/托盘/按钮/API 共用）。 */
  doPanic(source?: string): void;
  /** 更新设置并（默认）回传 SETTINGS_CHANGED；fromBackend=true 表示后端广播回声，不再回发。 */
  updateSettings(next: StageSettings, options?: { fromBackend?: boolean }): void;
  stop(): void;
}

function isTauriRuntime(): boolean {
  const g = globalThis as any;
  return typeof g.__TAURI_INTERNALS__ !== 'undefined' || typeof g.__TAURI__ !== 'undefined';
}

export function bootstrap(options: BootstrapOptions = {}): StageApp {
  let settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };
  const player: StagePlayer | null = options.player ?? null;
  let currentScriptId: string | null = null;
  let tray: TrayHandle | null = null;
  let hotkey: HotkeyHandle | null = null;
  let unmountPanicButton: (() => void) | null = null;
  let stopped = false;
  /** 舞台是否处于"清场"状态（热键开关用，2026-12-14）。 */
  let panicCleared = false;

  const bridge: StageBridge = createStageBridge({
    url: options.wsUrl,
    onHello: (hello) => {
      // 能力位仅记录，不做强制降级（窗口层不依赖具体能力渲染）。
      // eslint-disable-next-line no-console
      console.info('[stage] HELLO', {
        backendVersion: hello.backendVersion,
        dshBridge: hello.dshBridge,
        capabilities: hello.capabilities,
      });
      // 诊断模式：后端说开就开"右键菜单自动巡检"。
      //
      // 为什么走 HELLO 而不是 URL 参数：前端读不到自己的进程环境变量，
      // 而改 URL 要靠 Rust 侧在页面 ready 之前动手 —— 时序不可靠。
      // 后端本来就给前端发 HELLO，这是最稳的通道。
      // 后端（重新）连接后补发当前常驻角色；手动锁定状态也一起同步。
      player?.syncResident?.();

      if (hello.capabilities?.features?.diag === true) {
        player?.enableDiag?.();
        // 自动巡检验会**主动切角色、主动播动作**（有副作用），所以它和"只上报状态"
        // 分开开关：STAGE_DIAG=1 只开上报；要跑巡检必须页面 URL 带 `?diag=1`。
        // （踩过的坑：两者一起开的话，任何人为了看日志重启后端，舞台就会自己乱切角色。）
        let probeByUrl = false;
        try {
          const search = String((globalThis as any)?.location?.search ?? '');
          probeByUrl = new URLSearchParams(search).get('diag') === '1';
        } catch {
          probeByUrl = false;
        }
        if (probeByUrl) player?.enableAutoProbe?.();
      }
    },
    onSettings: (msg) => {
      // 后端快照/变更广播：以完整对象为准更新本地，且不再回发（避免回声循环）。
      updateSettings(msg.settings, { fromBackend: true });
    },
    onScript: (script) => {
      void handleScript(script);
    },
    onStatus: (status, detail) => {
      // 连接状态只打日志；不弹打扰式提示，避免无人值守时刷屏。
      // eslint-disable-next-line no-console
      console.info(`[stage] bridge ${status}`, detail ?? '');
    },
  });

  const win: TauriStageWindow = createTauriStageWindow({
    getHitTargets: () => player?.getHitTargets?.() ?? [],
    // 像素级命中：立绘四周的透明区不拦截点击，直接穿到下层窗口。
    // 播放器没实现（或采样失败）时按命中处理，避免角色抓不住。
    isPointOpaque: (x, y) => {
      const probe = (player as unknown as { isOpaqueAt?: (x: number, y: number) => boolean })?.isOpaqueAt;
      if (typeof probe !== 'function') return true;
      try {
        return probe.call(player, x, y);
      } catch {
        return true;
      }
    },
    onStageClick: (node) => {
      // 角色点击 → ACTOR_CLICKED。
      //
      // ⚠️ 只有"无声 peek 剧本等展开"时才上报（播放器自己的判断口径）。
      //
      // 为什么不再无条件上报：播放器点击时本地已经会随机说一句（`sayLine`），
      // 后端收到 ACTOR_CLICKED 又会回一个 USER_INTERACTION 剧本；
      // 两边叠在一起既会出现"点一下说两句"，又曾因为后端那句是写死的单句，
      // 被用户判定为"点角色台词固定不跳"。空闲点击纯本地反馈即可。
      // 小剧场演到一半点击也不上报：后端会拿 solo_probe 把小剧场顶掉。
      if (node.dataset?.stageHit === 'actor') {
        const actor = node.dataset.actor;
        if (actor && isActorId(actor) && player?.shouldReportClick?.()) {
          bridge.send(buildActorClicked(actor, currentScriptId ?? undefined));
        }
      }
      // 气泡/快捷按钮的点击由播放器自行通过 host.send 发 ACTION_CLICKED 等。
    },
  });

  // 播放器通过自定义事件请求窗口尺寸（它不碰 Tauri，窗口层也不碰播放器内部）。
  // 事件名必须与 player/index.ts 的 STAGE_LAYOUT_EVENT 一致。
  try {
    (globalThis as any).addEventListener?.('dsh-stage:layout', (ev: any) => {
      const count = Number(ev?.detail?.count);
      const size = Number(ev?.detail?.size);
      void win.prepareLayout(Number.isFinite(count) ? count : 1, Number.isFinite(size) ? size : undefined);
    });
  } catch {
    /* 非浏览器环境忽略 */
  }

  const playerHost: StagePlayerHost = {
    send: (event) => bridge.send(event),
    getScriptId: () => currentScriptId,
    // 右键菜单改设置：走和托盘同一条 updateSettings（窗口属性 / 托盘勾选 / 持久化 / 通知后端）
    updateSettings: (next) => {
      void updateSettings(next);
    },
  };

  async function handleScript(script: PlayScriptMessage): Promise<void> {
    currentScriptId = script.scriptId;
    await win.setStageVisible(true);
    try {
      player?.playScript(script);
    } catch (err) {
      // 播放器异常不能拖垮窗口层与连接。
      // eslint-disable-next-line no-console
      console.error('[stage] player.playScript failed:', err);
    }
  }

  async function updateSettings(next: StageSettings, opts: { fromBackend?: boolean } = {}): Promise<void> {
    settings = { ...next };
    try {
      await win.setSettings(settings);
    } catch {
      /* 窗口设置失败不影响托盘/网络 */
    }
    try {
      await tray?.update(settings);
    } catch {
      /* 托盘重建失败不影响设置状态 */
    }
    try {
      player?.setSettings?.(settings);
    } catch {
      /* ignore */
    }
    if (!opts.fromBackend) {
      bridge.send(buildSettingsChanged(settings));
    }
  }

  async function doPanic(source: string = 'manual'): Promise<void> {
    if (stopped) return;
    // 1) 本地立即清场：透明度 0 + 穿透（不 hide 窗口），并清空播放器。
    await win.triggerPanicClearLocal();
    try {
      player?.clear();
    } catch {
      /* ignore */
    }
    currentScriptId = null;
    // 2) 发无载荷 PANIC_CLEAR：后端进 60 分钟 DND 且不广播，前端必须自己清场。
    bridge.send(buildPanicClear());
    // 3) 轻量反馈（PROTOCOL §9.2）。
    dom.setNotice('已清场：舞台已清空，后端进入 60 分钟免打扰（自动演出暂停，手动操作不受影响）。', 7000);
    panicCleared = true;
    // eslint-disable-next-line no-console
    console.info(`[stage] PANIC_CLEAR triggered by ${source}`);
  }

  /**
   * 召回：把舞台从清场状态拉回来（2026-12-14 用户要求"按两次 = 收起/召回"）。
   *
   * 三件事缺一不可：
   * 1. 窗口层回到可见（清场时透明度置 0 + 强制穿透，光恢复播放器是看不见的）；
   * 2. 播放器 `resume()` 重新进待机（清场把 2D/3D 角色都藏了）；
   * 3. 本地开关复位，下次热键又变成"清场"。
   *
   * ⚠️ 不给后端发"我回来了"：协议里没有 RESUME，PANIC_CLEAR 造成的
   * 60 分钟 DND 只能等它自己过期。表现就是召回后角色会待机、能互动，
   * 但不会自己开小剧场。
   */
  async function recallStage(notice: boolean): Promise<void> {
    if (stopped) return;
    panicCleared = false;
    await win.setStageVisible(true);
    try {
      player?.resume?.();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[stage] player.resume failed:', err);
    }
    if (notice) dom.setNotice('已召回：舞台恢复待机。', 4000);
    // eslint-disable-next-line no-console
    console.info('[stage] stage recalled');
  }

  async function onTrayAction(id: string): Promise<void> {
    const result = applyTrayAction(settings, id);
    switch (result.kind) {
      case 'settings':
        await updateSettings(result.settings);
        break;
      case 'panic':
        await doPanic('tray');
        break;
      case 'show':
        // 清场状态下"显示舞台"必须连角色一起请回来，否则只剩一个空窗口。
        if (panicCleared) await recallStage(false);
        else await win.setStageVisible(true);
        break;
      case 'quit':
        await win.close();
        break;
      case 'none':
      default:
        break;
    }
  }

  async function start(): Promise<void> {
    dom.ensureStageDom();

    if (player) {
      try {
        player.mount(dom.getPlayerContainer() as never, playerHost);
        player.setSettings?.(settings);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[stage] player.mount failed:', err);
      }
    }

    bridge.connect();
    await win.start();
    await win.setSettings(settings);
    // 启动即常驻：不等第一条剧本，先把常驻角色显示出来（透明度 1，仅命中时才放开穿透）。
    await win.setStageVisible(true);

    tray = await createTray({
      initialSettings: settings,
      onAction: (id) => {
        void onTrayAction(id);
      },
    });

    const hk = await registerPanicHotkey(() => {
      // 开关而不是单向清场（2026-12-14 用户要求）：已清场 ⇒ 召回，否则 ⇒ 清场。
      if (panicCleared) {
        void recallStage(true);
        return;
      }
      void doPanic('hotkey');
    });
    if (hk.state === 'degraded') {
      // 注册失败降级：窗口内按钮 + 提示（契约 §5.6）。
      unmountPanicButton = dom.mountPanicButton(() => {
        void doPanic('button');
      });
      dom.setNotice(
        '全局热键 Ctrl+Alt+Shift+P 注册失败（可能被占用或缺少 global-shortcut 权限），已在右上角提供「立即清场」按钮；可检查占用后重启。',
        9000,
      );
      // eslint-disable-next-line no-console
      console.warn('[stage] hotkey degraded:', hk.reason);
    } else {
      hotkey = hk.handle;
      // eslint-disable-next-line no-console
      console.info(`[stage] panic hotkey registered: ${hk.accelerator} (fallback=${hk.usedFallback})`);
    }
  }

  function stop(): void {
    stopped = true;
    unmountPanicButton?.();
    unmountPanicButton = null;
    if (hotkey) {
      void hotkey.unregister().catch(() => {});
      hotkey = null;
    }
    if (tray) {
      void tray.destroy().catch(() => {});
      tray = null;
    }
    win.stop();
    bridge.close();
    try {
      player?.destroy?.();
    } catch {
      /* ignore */
    }
  }

  const app: StageApp = {
    isTauri: win.isTauri,
    get settings() {
      return settings;
    },
    doPanic: (source) => {
      void doPanic(source);
    },
    updateSettings: (next, opts) => {
      void updateSettings(next, opts);
    },
    stop,
  };

  const shouldAutoStart = options.autoStart ?? isTauriRuntime();
  if (shouldAutoStart) {
    void start();
  }

  return app;
}

// 浏览器/Tauri 入口：Tauri webview 加载本模块时自动装配。
if (typeof globalThis !== 'undefined' && isTauriRuntime()) {
  const g = globalThis as any;
  if (!g.__DSH_STAGE_NO_AUTOSTART__) {
    bootstrap();
  }
}
