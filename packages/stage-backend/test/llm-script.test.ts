/**
 * llm-script 生成器单测（第三轮）：
 * 1) 假 provider 返回合法 JSON → 播出正确剧本（台词/角色落进 timeline）；
 * 2) 脏 JSON → 重试一次 → 仍脏回退模板；
 * 3) 超时/网络错误 → 不重试，直接回退模板，不卡主循环；
 * 4) 内容/结构命中守卫被丢弃 → 回退模板；
 * 5) 模板通道（无 key/无端点）零网络调用；
 * 另覆盖严格 JSON 截取、形态 A/B 归一化、单句 ≤40 码点、整本 ≤8 句、随机阵容收敛、静音剥离、历史进提示词。
 */

import { DEFAULT_STAGE_SETTINGS, isPlayScriptMessage, type StageSettings } from '@dsh-stage/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { LlmClient, LlmRouter } from '../src/llm-client';
import {
  buildIdleMessages,
  createLlmScriptGenerator,
  normalizeModelLines,
  parseStrictJson,
  MAX_LINE_CHARS,
  MAX_LINES,
} from '../src/script-writer/llm-script';
import { buildCustomIdleScript } from '../src/script-writer/timeline';
import { createTemplateScriptWriter } from '../src/script-writer';

function silentLog() {
  const noop = (): void => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLog() } as never;
}

const settings: StageSettings = { ...DEFAULT_STAGE_SETTINGS };

function makeRouter(opts: {
  kind?: LlmClient['kind'];
  content?: string;
  contents?: string[];
  reject?: Error;
}) {
  const complete = vi.fn(async () => {
    if (opts.reject) throw opts.reject;
    if (opts.contents) {
      const idx = complete.mock.calls.length - 1;
      return opts.contents[Math.min(idx, opts.contents.length - 1)];
    }
    return opts.content ?? '';
  });
  const client = {
    kind: opts.kind ?? 'custom',
    mode: 'custom',
    model: 'fake-model',
    modelName: null,
    source: 'env',
    port: null,
    startupLine: '',
    maxTokens: 200,
    timeoutMs: 20_000,
    complete,
  } as unknown as LlmClient;
  const router = {
    ready: Promise.resolve(client),
    current: () => client,
    complete,
    startupLine: () => '',
  } as unknown as LlmRouter;
  return { router, complete };
}

function makeGenerator(router: LlmRouter, rnd: () => number = () => 0.99) {
  return createLlmScriptGenerator({
    router,
    writer: createTemplateScriptWriter(),
    log: silentLog(),
    idGen: (p) => `${p}-test`,
    clock: () => 1_000_000,
    // 0.99 会命中最大档位（6 人），且 Fisher-Yates 的 j 始终等于当前 i，
    // 让主链路测试不依赖随机阵容；需要测小阵容时可显式传入序列。
    rnd,
  });
}

const ctx = { now: 1_000_000, resident: 'claude' as const, settings, history: ['旧台词一', '旧台词二'] };

describe('createLlmScriptGenerator 主链路', () => {
  it('合法 JSON（形态 A）→ 组装并通过守卫，台词与角色正确落盘', async () => {
    const modelJson = JSON.stringify({
      lines: [
        { actor: 'claude', text: '非常抱歉打扰一下，先喝口水。' },
        { actor: 'grok', text: '这事儿说白了，我先拱个火。' },
      ],
    });
    const { router, complete } = makeRouter({ content: modelJson });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(isPlayScriptMessage(script)).toBe(true);
    const bubbles = script!.timeline.map((b) => b.bubble).filter(Boolean);
    expect(bubbles).toContain('非常抱歉打扰一下，先喝口水。');
    expect(bubbles).toContain('这事儿说白了，我先拱个火。');
    expect(script!.timeline.some((b) => b.actor === 'grok' && b.isBluff === true)).toBe(true);
  });

  it('首次脏 JSON、第二次合法 → 重试一次后采用第二次', async () => {
    const good = JSON.stringify({
      lines: [
        { actor: 'qwen', text: '这事儿说白了，稳了。' },
        { actor: 'claude', text: '先别急，我们再核对一遍。' },
      ],
    });
    const { router, complete } = makeRouter({ contents: ['我不会输出 JSON', good] });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(script!.timeline.some((b) => b.bubble === '这事儿说白了，稳了。')).toBe(true);
    expect(script!.timeline.some((b) => b.bubble === '先别急，我们再核对一遍。')).toBe(true);
  });

  it('两次都脏 → 回退模板，complete 恰好两次，结果仍合法', async () => {
    const { router, complete } = makeRouter({ contents: ['乱七八糟', '还是不行'] });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(script!.timeline.length).toBeGreaterThan(0);
  });

  it('超时/网络错误 → 不重试（仅一次），直接回退模板，不抛', async () => {
    const { router, complete } = makeRouter({ reject: new Error('AbortError: timeout') });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(isPlayScriptMessage(script)).toBe(true);
  });

  it('模型返回非法 actor（结构不合格）→ 重试后仍不合格，回退模板', async () => {
    const bad = JSON.stringify({ lines: [{ actor: 'god', text: '我是不存在的角色' }] });
    const { router, complete } = makeRouter({ content: bad });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(script!.timeline.some((b) => b.actor === 'god')).toBe(false);
  });

  it('单句超过 40 码点 → 该行被拒，重试后回退模板', async () => {
    const tooLong = '啊'.repeat(MAX_LINE_CHARS + 1);
    const bad = JSON.stringify({ lines: [{ actor: 'claude', text: tooLong }] });
    const { router, complete } = makeRouter({ content: bad });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(script!.timeline.some((b) => (b.bubble ?? '').length > MAX_LINE_CHARS)).toBe(false);
  });

  it(`超过 ${MAX_LINES} 句 → 整本被拒，重试后回退模板`, async () => {
    const tooMany = JSON.stringify({
      lines: Array.from({ length: MAX_LINES + 1 }, (_, i) => ({
        actor: i % 2 === 0 ? 'claude' : 'deepseek',
        text: `第${i + 1}句`,
      })),
    });
    const { router, complete } = makeRouter({ content: tooMany });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(isPlayScriptMessage(script)).toBe(true);
  });

  it('模板通道（client.kind=template）零网络调用，直接出模板剧本', async () => {
    const { router, complete } = makeRouter({ kind: 'template' });
    const script = await makeGenerator(router).generate(ctx);
    expect(complete).not.toHaveBeenCalled();
    expect(isPlayScriptMessage(script)).toBe(true);
  });

  it('silentMotionOnly 时即使模型给了台词，组装出的剧本也不带气泡', async () => {
    const silentSettings = { ...settings, silentMotionOnly: true };
    const modelJson = JSON.stringify({
      lines: [
        { actor: 'claude', text: '静音模式下不该出现的台词' },
        { actor: 'grok', text: '这句也不该出现。' },
      ],
    });
    const { router } = makeRouter({ content: modelJson });
    const script = await makeGenerator(router).generate({ ...ctx, settings: silentSettings });
    expect(isPlayScriptMessage(script)).toBe(true);
    expect(script!.timeline.every((b) => !b.bubble)).toBe(true);
  });
});

describe('parseStrictJson', () => {
  it('直接 JSON 可解析', () => {
    expect(parseStrictJson('{"a":1}')).toEqual({ a: 1 });
  });
  it('带解释和代码块时截取最外层花括号', () => {
    expect(parseStrictJson('好的，结果如下：```json\n{"lines":[]}\n```')).toEqual({ lines: [] });
  });
  it('非法/空串返回 null', () => {
    expect(parseStrictJson('not json')).toBeNull();
    expect(parseStrictJson('')).toBeNull();
    expect(parseStrictJson('   ')).toBeNull();
  });
});

describe('normalizeModelLines', () => {
  it('形态 A：合法 lines 数组', () => {
    const r = normalizeModelLines({ lines: [{ actor: 'gpt', text: '综上所述' }] });
    expect(r).toEqual([{ actor: 'gpt', text: '综上所述' }]);
  });

  it('形态 B：完整 PLAY_SCRIPT 先过守卫再抽台词', () => {
    const full = buildCustomIdleScript({
      scriptId: 's1',
      settings,
      contextRef: 'f1',
      lines: [
        { actor: 'claude', text: '第一句' },
        { actor: 'deepseek', text: '第二句' },
      ],
    });
    const r = normalizeModelLines(full);
    expect(r).toHaveLength(2);
    expect(r?.[0]).toEqual({ actor: 'claude', text: '第一句' });
  });

  it('形态 B 但剧本非法 → null', () => {
    expect(normalizeModelLines({ type: 'PLAY_SCRIPT', scriptId: 'x', timeline: [] })).toBeNull();
  });

  it('空数组/超量/坏 actor 都返回 null', () => {
    expect(normalizeModelLines({ lines: [] })).toBeNull();
    expect(normalizeModelLines({ lines: Array.from({ length: MAX_LINES + 1 }, () => ({ actor: 'claude', text: 'x' })) })).toBeNull();
    expect(normalizeModelLines({ lines: [{ actor: 'nope', text: 'x' }] })).toBeNull();
    expect(normalizeModelLines({ foo: 1 })).toBeNull();
  });
});

describe('buildIdleMessages', () => {
  it('system 含六角色与硬规则，user 含最近台词用于防复读', () => {
    const msgs = buildIdleMessages(ctx);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toContain('claude');
    expect(msgs[0].content).toContain('grok');
    expect(msgs[0].content).toContain('40');
    expect(msgs[1].content).toContain('旧台词一');
    expect(msgs[1].content).toContain('旧台词二');
  });

  it('无历史时显示占位，不报错', () => {
    const msgs = buildIdleMessages({ ...ctx, history: [] });
    expect(msgs[1].content).toContain('暂无');
  });
});
