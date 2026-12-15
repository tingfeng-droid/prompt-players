/**
 * 常驻角色锁定的前端回归：
 * - setResident/菜单切换会发出 RESIDENT_CHANGED(locked=true)；
 * - 后端剧本里的 solo 演员不能静默改写当前常驻角色。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

function installDomStub() {
  const storage = new Map<string, string>();
  const makeDataset = () => new Proxy({} as Record<string, string>, {
    set(target, prop, value) {
      target[prop as string] = String(value);
      return true;
    },
  });
  const makeEl = (): any => {
    const el: any = {
      style: { setProperty() {}, removeProperty() {} },
      dataset: makeDataset(),
      classList: { add() {}, remove() {} },
      children: [],
      appendChild(c: any) { el.children.push(c); return c; },
      removeChild() {},
      setAttribute() {},
      getAttribute() { return null; },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 140, height: 140, right: 140, bottom: 140 }),
      querySelectorAll: () => [],
      querySelector: () => null,
      remove() {},
    };
    return el;
  };
  const doc: any = {
    documentElement: { dataset: makeDataset() },
    createElement: makeEl,
    createTextNode: (text: string) => ({ textContent: text }),
    head: makeEl(),
    body: makeEl(),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const win: any = {
    innerWidth: 460,
    innerHeight: 400,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getComputedStyle: () => ({ visibility: 'visible' }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  };
  const g = globalThis as any;
  g.document = doc;
  g.window = win;
  g.localStorage = win.localStorage;
  g.HTMLElement = class {};
  g.CustomEvent = class {
    type: string;
    detail: unknown;
    constructor(type: string, init?: any) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  g.fetch = async () => ({ ok: true });
  return {
    storage,
    restore() {
      delete g.document;
      delete g.window;
      delete g.localStorage;
      delete g.HTMLElement;
      delete g.CustomEvent;
      delete g.fetch;
    },
  };
}

function fakeStage3D(): any {
  return {
    setSlots() {},
    play() {},
    setTalking() {},
    setSigh() {},
    setDragged() {},
    feedDragVelocity() {},
    land() {},
    setVisible() {},
    setCursorPos() {},
    hitTest: () => null,
    currentAction: () => 'idle_fan',
    actors: () => [],
    debugSceneCounts: () => ({ actors: 0, groups: 0, meshes: 0 }),
    debugAllGroups: () => [],
    debugGroups: () => [],
    debugHair: () => ({}),
    status: () => [
      { actor: 'qwen', loaded: true, ready: true, error: null },
      { actor: 'grok', loaded: true, ready: true, error: null },
    ],
    whenReady: () => Promise.resolve(),
    metrics: () => null,
    freezeRest() {},
    probeBone: () => null,
    dispose() {},
  };
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe('前端常驻角色锁定', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('切换后上报 locked；播放别人的 solo 剧本不改当前 resident', async () => {
    vi.useFakeTimers();
    const dom = installDomStub();
    const events: any[] = [];
    try {
      const { createStagePlayer } = await import('../src/player/index');
      const player = createStagePlayer({
        verbose: false,
        renderSize: 140,
        stage3dFactory: async () => fakeStage3D(),
      });
      const container: any = {
        appendChild() {},
        removeChild() {},
        children: [],
        style: {},
        dataset: {},
      };
      player.mount(container, {
        send: (event: unknown) => events.push(event),
        getScriptId: () => null,
      } as any);
      await flushMicrotasks();

      player.setResident?.('qwen');
      expect(player.getResident?.()).toBe('qwen');
      expect(dom.storage.get('dsh-stage:resident')).toBe('qwen');
      expect(dom.storage.get('dsh-stage:resident-manual')).toBe('1');
      expect(events).toContainEqual({
        type: 'STAGE_EVENT',
        event: 'RESIDENT_CHANGED',
        actor: 'qwen',
        payload: { locked: true },
      });

      player.playScript({
        type: 'PLAY_SCRIPT',
        scriptId: 'grok-solo',
        mode: 'solo_idle',
        priority: 'low',
        autoDismissMs: 60_000,
        cast: ['grok'],
        timeline: [
          {
            atMs: 0,
            actor: 'grok',
            slot: 6,
            action: 'axe_smirk',
            bubble: '我只是来客串的。',
            durationMs: 3000,
          },
        ],
      } as any);

      expect(player.getResident?.()).toBe('qwen');
      player.destroy?.();
    } finally {
      dom.restore();
    }
  });

  it('自动模式接受后端换班剧本的 nextResident，且不回发 RESIDENT_CHANGED', async () => {
    vi.useFakeTimers();
    const dom = installDomStub();
    dom.storage.set('dsh-stage:resident', 'qwen');
    dom.storage.set('dsh-stage:resident-manual', '0');
    const events: any[] = [];
    try {
      const { createStagePlayer } = await import('../src/player/index');
      const player = createStagePlayer({
        verbose: false,
        renderSize: 140,
        stage3dFactory: async () => fakeStage3D(),
      });
      player.mount({ appendChild() {}, removeChild() {}, children: [], style: {}, dataset: {} } as any, {
        send: (event: unknown) => events.push(event),
        getScriptId: () => null,
      } as any);
      await flushMicrotasks();

      player.playScript({
        type: 'PLAY_SCRIPT',
        scriptId: 'auto-handoff',
        mode: 'solo_idle',
        priority: 'low',
        autoDismissMs: 60_000,
        cast: ['claude', 'deepseek'],
        nextResident: 'claude',
        timeline: [
          { atMs: 0, actor: 'claude', slot: 1, action: 'highfive', durationMs: 3000 },
        ],
      } as any);

      expect(player.getResident?.()).toBe('claude');
      expect(dom.storage.get('dsh-stage:resident')).toBe('claude');
      expect(dom.storage.get('dsh-stage:resident-manual')).toBe('0');
      expect(events.filter((e) => e.event === 'RESIDENT_CHANGED')).toHaveLength(0);
      player.destroy?.();
    } finally {
      dom.restore();
    }
  });
});
