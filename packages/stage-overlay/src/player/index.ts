/**
 * player/index.ts — 时间轴播放器实现（满足 `./contract.ts` 的 `StagePlayer`）。
 *
 * 职责边界（严格按契约）：
 * - **只管演出**：按 `timeline` 的 `atMs/durationMs` 切帧、弹气泡、渲染快捷按钮；
 * - **不碰** Tauri 窗口/托盘/全局热键，不做点击穿透判定（那是 src/window/** 的事）；
 * - 需要回传事件时一律走 `host.send()`（StagePlayerHost）。
 *
 * 关键约定：
 * - 站位只用 `beat.slot`（协议 DEFAULT_SLOT_OF：1 Claude / 2 DeepSeek / 3 GPT /
 *   4 Gemini / 5 Qwen / 6 Grok），**不用 cast 数组下标**；
 * - 素材解析走 `../stage/actor-loader`（精确 → 待机 → 首个可用 → 空位，永不崩）；
 * - 渲染尺寸冻结 `DEFAULT_RENDER_SIZE_PX = 110`；
 * - 渲染元素打 `data-stage-hit` 标记，窗口层的 `elementFromPoint` 据此分类；
 * - 所有公开方法幂等且不抛（窗口层会 try/catch 包裹，但这里自己也不抛）。
 */

import {
  DEFAULT_AUTO_DISMISS_MS,
  DEFAULT_SLOT_OF,
  DEFAULT_STAGE_SETTINGS,
  IDLE_ACTION_OF,
} from '@dsh-stage/protocol';
import type {
  ActorId,
  PlayScriptMessage,
  QuickAction,
  StageEventMessage,
  StageSettings,
  TimelineBeat,
} from '@dsh-stage/protocol';

import { DEFAULT_RENDER_SIZE_PX } from '../stage/actor-loader';
import type { StageContainerLike, StagePlayer, StagePlayerHost } from './contract';
import { allFrameUrls, idleFrameUrl, lookupFrame } from './frames';
import {
  autoDismissDelayMs,
  beatLockUntil,
  decidePreempt,
  enqueueCapped,
  normalizePreempt,
  sortTimelineIndices,
} from './preempt';
import { PLAYER_CSS, STYLE_ID } from './styles';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyEl = any;
type SlotNo = 1 | 2 | 3 | 4 | 5 | 6;

interface SlotView {
  slot: SlotNo;
  wrap: AnyEl;
  img: AnyEl;
  bubble: AnyEl;
  actor: ActorId | null;
}

interface ActiveScript {
  script: PlayScriptMessage;
  startedAt: number;
  /** 当前拍的「最早可切走时刻」；0 表示不锁。 */
  lockedUntil: number;
  timers: any[];
}

function getDoc(): AnyEl {
  return (globalThis as any).document ?? null;
}

function log(...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console.info('[stage-player]', ...args);
}

function warn(...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console.warn('[stage-player]', ...args);
}

/** 站位解析：优先 beat.slot，非法时回退协议 DEFAULT_SLOT_OF。 */
function resolveSlot(beat: TimelineBeat | null | undefined): SlotNo | null {
  const raw = Number(beat?.slot);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 6) return raw as SlotNo;
  const actor = beat?.actor;
  if (typeof actor === 'string') {
    const mapped = (DEFAULT_SLOT_OF as unknown as Record<string, number>)[actor];
    if (Number.isInteger(mapped) && mapped >= 1 && mapped <= 6) return mapped as SlotNo;
  }
  return null;
}

export interface CreateStagePlayerOptions {
  /** 渲染尺寸，默认 DEFAULT_RENDER_SIZE_PX（契约冻结 110，不要改）。 */
  renderSize?: number;
  /** 详细日志。 */
  verbose?: boolean;
}

/**
 * 创建播放器实例。实例本身不持有全局副作用，可重复创建；
 * 真正挂载发生在 `mount(container, host)`。
 */
export function createStagePlayer(options: CreateStagePlayerOptions = {}): StagePlayer {
  const renderSize =
    Number.isFinite(options.renderSize) && (options.renderSize as number) > 0
      ? (options.renderSize as number)
      : DEFAULT_RENDER_SIZE_PX;
  const verbose = options.verbose === true;

  let containerEl: AnyEl = null;
  let layerEl: AnyEl = null;
  let quickbarEl: AnyEl = null;
  let hostRef: StagePlayerHost | null = null;
  let settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };
  let slots: SlotView[] = [];
  let active: ActiveScript | null = null;
  let queue: PlayScriptMessage[] = [];
  let pendingReplace: PlayScriptMessage | null = null;
  let pendingTimer: any = null;
  let mounted = false;
  let destroyed = false;

  /* ────────────────────────────── DOM 构建 ────────────────────────────── */

  function ensureStyle(): void {
    const d = getDoc();
    if (!d || !d.head) return;
    if (d.getElementById(STYLE_ID)) return;
    const style = d.createElement('style');
    style.id = STYLE_ID;
    style.textContent = PLAYER_CSS;
    d.head.appendChild(style);
  }

  function buildDom(): void {
    const d = getDoc();
    if (!d || !containerEl) return;

    if (layerEl && layerEl.parentNode) {
      layerEl.parentNode.removeChild(layerEl);
    }
    slots = [];

    const layer = d.createElement('div');
    layer.className = 'dsh-layer';

    for (let i = 1; i <= 6; i += 1) {
      const slot = i as SlotNo;
      const wrap = d.createElement('div');
      wrap.className = 'dsh-slot';
      wrap.dataset.slot = String(slot);
      wrap.dataset.visible = 'false';
      wrap.style.left = `${((slot - 0.5) / 6) * 100}%`;

      const img = d.createElement('img');
      img.className = 'dsh-actor';
      img.width = renderSize;
      img.height = renderSize;
      img.draggable = false;
      img.alt = '';
      img.dataset.stageHit = 'actor';
      img.dataset.slot = String(slot);
      img.style.display = 'none';
      img.addEventListener('error', () => {
        img.style.display = 'none';
      });

      const bubble = d.createElement('div');
      bubble.className = 'dsh-bubble';
      bubble.dataset.stageHit = 'bubble';
      bubble.dataset.slot = String(slot);
      bubble.dataset.show = 'false';
      bubble.dataset.bluff = 'false';

      wrap.appendChild(bubble);
      wrap.appendChild(img);
      layer.appendChild(wrap);

      slots.push({ slot, wrap, img, bubble, actor: null });
    }

    const bar = d.createElement('div');
    bar.className = 'dsh-quickbar';
    bar.dataset.show = 'false';
    layer.appendChild(bar);
    quickbarEl = bar;

    containerEl.appendChild(layer);
    layerEl = layer;
  }

  /* ────────────────────────────── 视觉操作 ────────────────────────────── */

  function showBubble(view: SlotView, text: string, isBluff: boolean): void {
    if (!view.bubble) return;
    if (settings.silentMotionOnly || !text) {
      hideBubble(view);
      return;
    }
    view.bubble.textContent = text;
    view.bubble.dataset.bluff = isBluff ? 'true' : 'false';
    view.bubble.dataset.show = 'true';
  }

  function hideBubble(view: SlotView): void {
    if (!view.bubble) return;
    view.bubble.dataset.show = 'false';
    view.bubble.dataset.bluff = 'false';
    view.bubble.textContent = '';
  }

  function setActorFrame(view: SlotView, actor: ActorId, actionId: string): void {
    const frame = lookupFrame(actor, actionId);
    if (verbose && frame.fallback) {
      log(`frame fallback: ${actor}/${actionId} -> ${frame.actionId || '(none)'} (${frame.reason})`);
    }
    if (!frame.url) {
      view.img.style.display = 'none';
      return;
    }
    if (view.img.getAttribute('src') !== frame.url) {
      view.img.setAttribute('src', frame.url);
    }
    view.img.style.display = 'block';
    view.img.dataset.actor = actor;
    view.img.dataset.action = frame.actionId || actionId;
    view.wrap.dataset.actor = actor;
  }

  function showActor(actor: ActorId, slot: SlotNo, actionId: string): SlotView | null {
    const view = slots[slot - 1];
    if (!view) return null;
    view.actor = actor;
    view.wrap.dataset.visible = 'true';
    setActorFrame(view, actor, actionId);
    return view;
  }

  function clearVisuals(): void {
    for (const view of slots) {
      hideBubble(view);
      view.actor = null;
      if (view.img) {
        view.img.removeAttribute('data-actor');
        view.img.removeAttribute('data-action');
        view.img.removeAttribute('src');
        view.img.style.display = 'none';
      }
      if (view.wrap) {
        view.wrap.dataset.visible = 'false';
        view.wrap.removeAttribute('data-actor');
      }
    }
    if (quickbarEl) {
      quickbarEl.dataset.show = 'false';
      quickbarEl.innerHTML = '';
    }
  }

  function fadeOutVisuals(): void {
    for (const view of slots) {
      if (view.wrap) view.wrap.dataset.visible = 'false';
      hideBubble(view);
    }
    if (quickbarEl) quickbarEl.dataset.show = 'false';
  }

  /* ────────────────────────────── 定时器管理 ────────────────────────────── */

  function schedule(state: ActiveScript, delayMs: number, fn: () => void): void {
    const id = setTimeout(
      () => {
        try {
          fn();
        } catch (err) {
          warn('scheduled task failed:', err);
        }
      },
      Math.max(0, Math.floor(delayMs)),
    );
    state.timers.push(id);
  }

  function stopActive(): void {
    if (active) {
      for (const id of active.timers) {
        try {
          clearTimeout(id);
        } catch {
          /* ignore */
        }
      }
      active.timers = [];
      active = null;
    }
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  }

  /* ────────────────────────────── 剧本执行 ────────────────────────────── */

  function renderQuickActions(actions: QuickAction[] | undefined): void {
    const d = getDoc();
    if (!d || !quickbarEl) return;
    quickbarEl.innerHTML = '';
    const list = Array.isArray(actions) ? actions.filter((a) => a && typeof a.id === 'string') : [];
    if (list.length === 0) {
      quickbarEl.dataset.show = 'false';
      return;
    }
    for (const action of list.slice(0, 4)) {
      const btn = d.createElement('button');
      btn.type = 'button';
      btn.className = 'dsh-quick';
      btn.dataset.stageHit = 'quick-action';
      btn.dataset.targetId = action.id;
      btn.dataset.style = action.style ?? 'default';
      btn.textContent = String(action.label ?? action.id);
      btn.addEventListener('click', (event: any) => {
        event?.stopPropagation?.();
        sendActionClicked(action.id);
      });
      quickbarEl.appendChild(btn);
    }
    quickbarEl.dataset.show = 'true';
  }

  function sendActionClicked(actionId: string): void {
    if (!hostRef) return;
    const event: StageEventMessage = {
      type: 'STAGE_EVENT',
      event: 'ACTION_CLICKED',
      actionId,
      ...(hostRef.getScriptId() ? { scriptId: hostRef.getScriptId() as string } : {}),
    };
    try {
      hostRef.send(event);
    } catch (err) {
      warn('send ACTION_CLICKED failed:', err);
    }
  }

  function applyBeat(state: ActiveScript, beatIndex: number): void {
    if (active !== state) return;
    const beat = state.script.timeline?.[beatIndex];
    if (!beat) return;

    const slot = resolveSlot(beat);
    if (!slot) {
      warn('beat without valid slot, skipped:', beat);
      return;
    }
    const view = showActor(beat.actor, slot, beat.action);
    if (!view) return;

    // 说话中的角色做一次轻微弹跳
    try {
      view.img.dataset.speaking = 'true';
      const target = view.img;
      setTimeout(() => {
        if (target?.dataset) target.dataset.speaking = 'false';
      }, 500);
    } catch {
      /* ignore */
    }

    showBubble(view, beat.bubble ?? '', beat.isBluff === true);

    // 本拍结束隐藏该角色气泡（若期间没有新拍覆盖）
    const dur = Number(beat.durationMs);
    if (Number.isFinite(dur) && dur > 0) {
      schedule(state, dur, () => {
        if (active === state && view.bubble?.textContent === String(beat.bubble ?? '')) {
          hideBubble(view);
        }
      });
    }

    // 更新「最早可切走时刻」
    state.lockedUntil = beatLockUntil(beat, state.startedAt);
    if (state.lockedUntil > 0) flushPendingWhenFree();
  }

  function flushPendingWhenFree(): void {
    if (!pendingReplace) return;
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    const waitUntil = active?.lockedUntil ?? 0;
    const delay = Math.max(0, waitUntil - Date.now()) + 16;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (!pendingReplace) return;
      if (active && active.lockedUntil > Date.now()) {
        flushPendingWhenFree();
        return;
      }
      const next = pendingReplace;
      pendingReplace = null;
      startScript(next);
    }, delay);
  }

  function startScript(script: PlayScriptMessage): void {
    stopActive();
    clearVisuals();

    const state: ActiveScript = {
      script,
      startedAt: Date.now(),
      lockedUntil: 0,
      timers: [],
    };
    active = state;

    // 1) cast 全员先以待机帧摆上台（避免开场空台）
    const cast = Array.isArray(script.cast) ? script.cast : [];
    const seated = new Set<number>();
    for (const actor of cast) {
      if (typeof actor !== 'string') continue;
      const idle = (IDLE_ACTION_OF as unknown as Record<string, string>)[actor];
      const slot = (DEFAULT_SLOT_OF as unknown as Record<string, number>)[actor];
      if (!Number.isInteger(slot) || seated.has(slot)) continue;
      if (!idle) continue;
      const view = slots[(slot as SlotNo) - 1];
      if (!view) continue;
      seated.add(slot);
      view.actor = actor as ActorId;
      view.wrap.dataset.visible = 'true';
      const url = idleFrameUrl(actor, idle);
      if (url) {
        view.img.setAttribute('src', url);
        view.img.style.display = 'block';
        view.img.dataset.actor = actor;
      }
    }

    // 2) 排程每一拍
    const order = sortTimelineIndices(script.timeline);
    for (const idx of order) {
      const at = Math.max(0, Number(script.timeline[idx]?.atMs) || 0);
      schedule(state, at, () => applyBeat(state, idx));
    }

    // 3) 自动退场
    const dismissDelay = autoDismissDelayMs(script, DEFAULT_AUTO_DISMISS_MS);
    schedule(state, dismissDelay, () => dismiss(state, 'timeout'));

    // 4) 快捷按钮
    renderQuickActions(script.quickActions);

    if (verbose) log('script started', script.scriptId, 'beats=', order.length);
  }

  function dismiss(state: ActiveScript, reason: string): void {
    if (active !== state) return;
    const scriptId = state.script.scriptId;
    stopActive();
    fadeOutVisuals();

    const finishTimer = setTimeout(() => {
      if (destroyed) return;
      if (!active) clearVisuals();
    }, 280);
    // 这个定时器不属于任何剧本，用全局兜底清理即可（destroy 时也会被浏览器回收）

    if (hostRef) {
      const event: StageEventMessage = {
        type: 'STAGE_EVENT',
        event: 'SCRIPT_DISMISSED',
        ...(scriptId ? { scriptId } : {}),
      };
      try {
        hostRef.send(event);
      } catch (err) {
        warn('send SCRIPT_DISMISSED failed:', err);
      }
    }
    if (verbose) log('script dismissed', scriptId, reason);
    void finishTimer;
    drainQueue();
  }

  function drainQueue(): void {
    if (pendingReplace) {
      const next = pendingReplace;
      pendingReplace = null;
      startScript(next);
      return;
    }
    if (queue.length > 0) {
      const next = queue.shift() as PlayScriptMessage;
      startScript(next);
    }
  }

  /* ────────────────────────────── 公开方法 ────────────────────────────── */

  return {
    mount(container: StageContainerLike, host: StagePlayerHost): void {
      try {
        const d = getDoc();
        if (!d || !container) {
          mounted = false;
          return;
        }
        ensureStyle();
        containerEl = container as AnyEl;
        hostRef = host ?? null;
        buildDom();
        mounted = true;
        destroyed = false;

        // 预热素材（23 张 256×256 PNG，避免首次切帧闪白）
        try {
          for (const url of allFrameUrls()) {
            const probe = new (globalThis as any).Image();
            if (probe) probe.src = url;
          }
        } catch {
          /* 预热失败不影响演出 */
        }
      } catch (err) {
        warn('mount failed:', err);
        mounted = false;
      }
    },

    playScript(script: PlayScriptMessage): void {
      if (!mounted || destroyed) return;
      if (!script || typeof script !== 'object' || !Array.isArray(script.timeline)) {
        warn('ignore malformed script');
        return;
      }
      const hasActive = active !== null;
      const decision = decidePreempt({
        hasActive,
        lockedUntil: active?.lockedUntil ?? 0,
        now: Date.now(),
        incomingPreempt: normalizePreempt(script.preempt),
      });

      if (decision === 'start-now') {
        startScript(script);
        return;
      }
      if (decision === 'queue') {
        queue = enqueueCapped(queue, script);
        if (verbose) log('script queued', script.scriptId, 'queue=', queue.length);
        return;
      }
      // wait-current：等当前这一拍播完
      pendingReplace = script;
      flushPendingWhenFree();
      if (verbose) log('script waits for current beat', script.scriptId);
    },

    clear(): void {
      queue = [];
      pendingReplace = null;
      stopActive();
      if (mounted) clearVisuals();
    },

    setSettings(next: StageSettings): void {
      const prev = settings;
      settings = { ...DEFAULT_STAGE_SETTINGS, ...(next ?? {}) };
      // 从「弹气泡」切到「纯动作」时，立刻收起所有气泡
      if (settings.silentMotionOnly && !prev.silentMotionOnly) {
        for (const view of slots) hideBubble(view);
      }
    },

    destroy(): void {
      destroyed = true;
      queue = [];
      pendingReplace = null;
      stopActive();
      try {
        if (layerEl && layerEl.parentNode) layerEl.parentNode.removeChild(layerEl);
      } catch {
        /* ignore */
      }
      layerEl = null;
      quickbarEl = null;
      slots = [];
      containerEl = null;
      hostRef = null;
      mounted = false;
    },
  };
}

export type { StagePlayer } from './contract';
