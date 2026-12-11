/**
 * entry.ts — Tauri webview 的真正入口。
 *
 * 为什么需要这一层：`main.ts` 在检测到 Tauri 环境时会**自动** `bootstrap()`（不带播放器）。
 * 我们需要把播放器注入进去，所以：
 *   1. 静态 import 播放器模块（不碰 DOM，安全）；
 *   2. 先置 `__DSH_STAGE_NO_AUTOSTART__ = true`，阻止 main.ts 的自启动；
 *   3. 再**动态** import main.ts，手动 `bootstrap({ player })`。
 *
 * 动态 import 是关键：ESM 的静态 import 会被提升到模块顶部先执行，
 * 若把 main.ts 写成静态 import，标志位来不及生效。
 *
 * 开发模式下把装配进度写到页面顶部的一条自检栏（舞台窗口透明无边框，
 * 这是唯一不打断演出、又能从外部截图读到的探针）。
 */

import { createStagePlayer } from './player/index';
import { actorAssetCount, lookupFrame } from './player/frames';
import type { StageContainerLike, StagePlayer, StagePlayerHost } from './player/contract';
import type { PlayScriptMessage } from '@dsh-stage/protocol';

(globalThis as any).__DSH_STAGE_NO_AUTOSTART__ = true;

// 开发模式 = vite dev server（固定 1420 端口），或调试开关注入的标记。
// 注意：Tauri 生产页面在 Windows 上也是 http://tauri.localhost，不能只看协议。
// 本包 tsconfig 没有 DOM lib，location 必须经 globalThis 取（与 window/dom.ts 同口径）。
const loc = (globalThis as any).location;
const isDev =
  !!loc && (loc.port === '1420' || (globalThis as any).__DSH_STAGE_DEBUG__ === true);

function probe(text: string): void {
  if (!isDev) return;
  try {
    const d = (globalThis as any).document;
    if (!d || !d.body) return;
    let el = d.getElementById('dsh-devprobe');
    if (!el) {
      el = d.createElement('div');
      el.id = 'dsh-devprobe';
      el.style.cssText =
        'position:fixed;left:0;top:0;right:0;color:#0f0;background:#000;' +
        'font:16px/1.5 Consolas,monospace;padding:3px 8px;z-index:2147483647;' +
        'white-space:pre-wrap;word-break:break-all;pointer-events:none';
      d.body.appendChild(el);
    }
    el.textContent = text;
  } catch {
    /* ignore */
  }
}

function summarizeDom(): string {
  try {
    const d = (globalThis as any).document;
    if (!d) return 'no document';
    const root = d.getElementById('dsh-stage-root');
    const player = d.getElementById('dsh-stage-player');
    const slots = Array.from(d.querySelectorAll('.dsh-slot') || []);
    const parts = slots.map((s: any) => {
      const img = s.querySelector('img');
      return [
        `s${s.dataset.slot}`,
        `vis=${s.dataset.visible}`,
        `src=${img?.getAttribute('src') ? 'yes' : 'no'}`,
        `disp=${img?.style?.display ?? '?'}`,
        `nat=${img?.naturalWidth ?? 0}`,
      ].join(',');
    });
    return `rootOpacity=${root?.style?.opacity} playerKids=${player?.children?.length ?? 0} | ${parts.join(' | ')}`;
  } catch (err) {
    return 'summarize failed: ' + String(err);
  }
}

probe('entry loaded');

try {
  const f = lookupFrame('claude', 'idle_saint');
  probe(`assets=${actorAssetCount()} | claude/idle_saint url=${f.url} reason=${f.reason} fallback=${f.fallback}`);
} catch (err) {
  probe('lookup FAILED: ' + String(err));
}

async function start(): Promise<void> {
  const { bootstrap } = await import('./main');

  const player = createStagePlayer({ verbose: true });

  // 包一层，只为把关键节点写进探针；对外仍是同一个 StagePlayer 契约。
  const probed: StagePlayer = {
    mount(container: StageContainerLike, host: StagePlayerHost) {
      player.mount(container, host);
      probe('mounted | ' + summarizeDom());
    },
    playScript(script: PlayScriptMessage) {
      player.playScript(script);
      setTimeout(() => probe(`script=${script.scriptId} | ` + summarizeDom()), 1200);
    },
    clear() {
      player.clear();
    },
    setSettings(settings) {
      player.setSettings?.(settings);
    },
    getHitTargets() {
      return player.getHitTargets?.() ?? [];
    },
    destroy() {
      player.destroy?.();
    },
  };

  bootstrap({ player: probed });
  probe('bootstrapped | ' + summarizeDom());
}

void start().catch((err) => {
  probe('FATAL: ' + (err && (err.stack || err.message || err)));
  // eslint-disable-next-line no-console
  console.error('[stage] entry bootstrap failed:', err);
});
