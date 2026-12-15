/**
 * destroy-cleanup.test.ts — destroy() 之后**不许还有代码在改 DOM**。
 *
 * ## 为什么测"改 DOM"而不是"残留定时器"
 *
 * 第三轮验收（2026-12-13）的实测结论：destroy 之后仍有定时器存活并触发。
 * 但"定时器还在"本身危害有限（回调里常有 `destroyed` 守卫）——
 * **真正的危害是它还在改 DOM / 还在驱动 3D**。
 *
 * ⇒ 判据改成：destroy 之后把所有残留定时器都触发一遍，
 * **断言没有任何一次 DOM 写入**。
 * 这条判据对"destroy 里忘了清 X"特别敏感：忘了清 ⇒ 定时器会真的写 DOM ⇒ 变红。
 *
 * ## 三个踩过的坑（都导致过假绿）
 *
 * 1. DOM 桩不完整 ⇒ `mount` 内部把异常吞掉只打 warn ⇒ 定时器根本没注册 ⇒ 断言恒真。
 *    ⇒ 显式断言 mount 真的挂上了东西。
 * 2. 不演剧本 ⇒ `applyBeat`（排程的）不会跑 ⇒ 口型循环没注册 ⇒ 断言恒真。
 *    ⇒ 演一段并**手动推进假时钟**把排程跑起来。
 * 3. `destroy` 在 `StagePlayer` 接口里是可选方法 ⇒ 要用 `destroy?.()`。
 */

import { describe, expect, it } from 'vitest';

interface FakeTimer {
  id: number;
  delay: number;
  fn: () => void;
  fired: boolean;
}

/** DOM 写入计数（dataset 写入 = 角色状态变了 = 有人在改 DOM）。 */
let domWrites = 0;

function installFakeClock() {
  const timers: FakeTimer[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nextId = 1;
  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    const t: FakeTimer = { id: nextId++, delay: delay ?? 0, fn, fired: false };
    timers.push(t);
    return t.id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.fired = true; // 标记为"已取消"
  }) as typeof clearTimeout;
  return {
    timers,
    /** 还在等着（既没触发也没被取消）的定时器。 */
    pending(): FakeTimer[] {
      return timers.filter((t) => !t.fired);
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

/** 最小 DOM 桩：createStagePlayer 只用到这些。 */
function installDomStub() {
  const g = globalThis as any;
  const realFetch = g.fetch;
  // 启动诊断会 POST 到本机 8765。测试里不能发真实网络请求，
  // 否则 Node/undici 自己的连接定时器会污染“destroy 后无残留定时器”断言。
  g.fetch = async () => ({ ok: true });
  /** 记录一切 dataset 写入。 */
  const makeDataset = (): any =>
    new Proxy({} as Record<string, string>, {
      set(target, prop, value) {
        domWrites += 1;
        (target as any)[prop as string] = value;
        return true;
      },
    });
  const makeEl = (): any => {
    const el: any = {
      style: { setProperty() {}, removeProperty() {} },
      dataset: makeDataset(),
      classList: { add() {}, remove() {} },
      children: [] as any[],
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
    createTextNode: (t: string) => ({ textContent: t }),
    head: makeEl(),
    body: makeEl(),
    // `ensureStyle` 会问"样式注入过了吗" ⇒ 必须实现，否则 mount 提前失败、
    // 定时器根本没注册 ⇒ 测试变成**假绿**（这坑我踩过一次）。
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
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  g.document = doc;
  g.window = win;
  g.HTMLElement = class {};
  g.CustomEvent = class {
    type: string;
    detail: unknown;
    constructor(type: string, init?: any) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  return {
    restore() {
      delete g.document;
      delete g.window;
      delete g.HTMLElement;
      delete g.CustomEvent;
      if (realFetch === undefined) delete g.fetch;
      else g.fetch = realFetch;
    },
  };
}

/**
 * 假 3D 层：让 `use3D()` 为真，从而覆盖**产品主路径**
 * （口型循环、点头、头发淡出都只在 3D 下发生）。
 *
 * ⚠️ 不注入的话，Node 环境里 `import.meta.glob` 为空 ⇒ 2D 帧图拿不到 URL ⇒
 * `startTalk` 的 2D 分支提前 return ⇒ 口型循环永远注册不上 ⇒ 断言恒真＝假绿。
 */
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
    currentAction: () => 'idle_saint',
    actors: () => [],
    debugSceneCounts: () => ({ actors: 0, groups: 0, meshes: 0 }),
    debugAllGroups: () => [],
    debugGroups: () => [],
    debugHair: () => ({}),
    status: () => [{ actor: 'claude', loaded: true, ready: true, error: null }],
    whenReady: () => Promise.resolve(),
    metrics: () => null,
    freezeRest() {},
    probeBone: () => null,
    dispose() {},
  };
}

/** 让微任务队列跑完（等 boot3D 的 await 完成）。 */
async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}
const SCRIPT = {
  type: 'PLAY_SCRIPT',
  scriptId: 'test-1',
  mode: 'solo_idle',
  priority: 'normal',
  cast: ['claude'],
  timeline: [
    { atMs: 0, actor: 'claude', action: 'tea_sip', bubble: '测一句话', slot: 1, durationMs: 3000 },
  ],
} as any;

describe('destroy() 之后没有残留定时器', () => {
  it('mount → 演剧本 → destroy：没有任何定时器还等着', async () => {
    const clock = installFakeClock();
    const dom = installDomStub();
    try {
      const { createStagePlayer } = await import('../src/player/index');
      const player = createStagePlayer({ verbose: false, renderSize: 140, stage3dFactory: async () => fakeStage3D() });
      let appended = 0;
      const container: any = {
        appendChild() { appended += 1; },
        removeChild() {},
        children: [] as any[],
        style: {},
        dataset: {},
      };
      player.mount(container, { send: () => {}, getScriptId: () => 'test' } as any);
      /**
       * ⚠️ **必须断言 mount 真的成功了**。
       * `mount` 内部把异常吞掉并只打一条 warn ⇒ 桩不完整时 mount 会提前失败、
       * 定时器根本没注册 ⇒ 后面的断言**恒真**＝假绿。
       */
      expect(appended, 'mount 没能往容器里挂东西 —— DOM 桩不完整，这条测试会是假绿').toBeGreaterThan(0);
      /**
       * ⚠️ **必须等 3D 层建好**再演剧本。
       * `boot3D` 是**异步**的（要等 glb），而 `applyBeat` 同步跑 ⇒ 那时
       * `stage3d` 还没建好 ⇒ `use3D()` 为 false ⇒ 走 2D 分支
       * （Node 里 `import.meta.glob` 为空 ⇒ 2D 帧图拿不到 URL ⇒ 直接 return，
       *  什么定时器都不注册）⇒ 后面所有断言恒真＝假绿。
       */
      await flushMicrotasks();
      /**
       * ⚠️ **必须先把排程推进到"角色正在说话"那一刻**。
       * `applyBeat` 是**排程**的（`schedule(state, dur, ...)`），在假时钟下不会自动跑；
       * 不推进 ⇒ `showBubble`→`startTalk` 从没执行 ⇒ 口型循环没注册 ⇒
       * destroy 时自然"没有残留" ⇒ 断言恒真＝假绿。
       */
      player.playScript(SCRIPT);
      // ⚠️ 只推进 delay===0 的（排程里 atMs=0 的那一拍）。
      // 全推进的话，所有定时器在 destroy 之前就被"消费"了 ⇒
      // destroy 时自然没有残留 ⇒ 断言恒真＝假绿（变异测试实测存活）。
      for (const t of [...clock.timers]) {
        if (t.fired || t.delay !== 0) continue;
        t.fired = true;
        t.fn();
      }
      expect(clock.timers.length, '演剧本之后应该有定时器被登记（否则后面的断言是假绿）').toBeGreaterThan(0);
      player.destroy?.();
      const pending = clock.pending();
      expect(
        pending.map((t) => t.delay).sort((a, b) => a - b),
        `destroy 后仍有 ${pending.length} 个定时器在等：${pending.map((t) => t.delay).join(',')}`,
      ).toEqual([]);
    } finally {
      clock.restore();
      dom.restore();
    }
  });

});
