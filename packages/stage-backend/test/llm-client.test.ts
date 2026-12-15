/**
 * llm-client 单测（第三轮）：
 * - 配置优先级 CLI > env > settings > 默认，maxTokens 硬上限 200；
 * - agent-default-model 块内解析（内联 YAML fixture，不读真实 .dsh）：引号/缺 provider/缺块/诱饵 model；
 * - profiles 取 mtime 最新；
 * - 模型选择：显式优先、dsh 默认须在清单且非官方账号、deepseek-account/ 不得当默认、首个合格模型；
 * - 网关发现注入：成功/无 key/无端口/无模型/全官方账号/端口逐个探测；
 * - 路由：off=template、custom 完全不触发 dsh 发现、auto 网关优先/失败降级、显式 model 不被覆盖；
 * - 启动行格式与端点规整。
 * 安全：所有 key 都是测试假值，绝不使用真实 api-key。
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildStartupLine,
  createLlmRouter,
  discoverGateway,
  findLatestDshPatch,
  isOfficialAccountId,
  normalizeChatEndpoint,
  OFFICIAL_ACCOUNT_PREFIX,
  parseDshAgentDefaultModel,
  readDshDefaultModel,
  resolveLlmConfig,
  selectGatewayModel,
} from '../src/llm-client';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stage-llm-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function silentLog() {
  const noop = (): void => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLog() } as never;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

// ───────────────────────── 配置解析 ─────────────────────────

describe('resolveLlmConfig 优先级与默认值', () => {
  it('全空时给默认：auto / 空端点 / 200 / 20000 / 空闲 30~60s', () => {
    const c = resolveLlmConfig({ env: {} });
    expect(c.mode).toBe('auto');
    expect(c.baseUrl).toBe('');
    expect(c.model).toBe('');
    expect(c.maxTokens).toBe(200);
    expect(c.timeoutMs).toBe(20_000);
    expect(c.idle).toEqual({ enabled: true, minIntervalMs: 30_000, maxIntervalMs: 60_000 });
    expect(c.modelSource).toBeNull();
    expect(c.connectionSource).toBe('default');
  });

  it('env 覆盖默认，settings 不覆盖 env', () => {
    const c = resolveLlmConfig({
      env: { DSH_STAGE_LLM_MODE: 'custom', DSH_STAGE_LLM_MODEL: 'env-model', DSH_STAGE_LLM_MAX_TOKENS: '120' },
      settings: { mode: 'off', model: 'settings-model', maxTokens: 999 },
    });
    expect(c.mode).toBe('custom');
    expect(c.model).toBe('env-model');
    expect(c.maxTokens).toBe(120);
    expect(c.modelSource).toBe('env');
    expect(c.connectionSource).toBe('env');
  });

  it('CLI 最高优先，且 modelSource 记为 cli', () => {
    const c = resolveLlmConfig({
      cli: { mode: 'off', model: 'cli-model', maxTokens: 50 },
      env: { DSH_STAGE_LLM_MODEL: 'env-model' },
      settings: { model: 'settings-model' },
    });
    expect(c.mode).toBe('off');
    expect(c.model).toBe('cli-model');
    expect(c.maxTokens).toBe(50);
    expect(c.modelSource).toBe('cli');
    expect(c.connectionSource).toBe('cli');
  });

  it('maxTokens 硬上限 200：CLI 给 999 也被压到 200；非法值回退默认', () => {
    const c = resolveLlmConfig({ cli: { maxTokens: 999 }, env: {} });
    expect(c.maxTokens).toBe(200);
    const c2 = resolveLlmConfig({ env: { DSH_STAGE_LLM_MAX_TOKENS: 'abc' } });
    expect(c2.maxTokens).toBe(200);
  });

  it('空闲节奏 env 覆盖（DSH_STAGE_IDLE_*），并保证 min<=max', () => {
    const c = resolveLlmConfig({
      env: { DSH_STAGE_IDLE_ENABLED: '0', DSH_STAGE_IDLE_MIN_MS: '5000', DSH_STAGE_IDLE_MAX_MS: '8000' },
      settings: { idle: { enabled: true, minIntervalMs: 30_000, maxIntervalMs: 60_000 } },
    });
    expect(c.idle).toEqual({ enabled: false, minIntervalMs: 5000, maxIntervalMs: 8000 });
  });

  it('非法 mode 枚举被忽略，回退默认 auto', () => {
    const c = resolveLlmConfig({ env: { DSH_STAGE_LLM_MODE: 'bogus' } });
    expect(c.mode).toBe('auto');
  });
});

// ───────────────────────── dsh 配置块解析（内联 fixture） ─────────────────────────

const YAML_FIXTURE = `
- id: some-other-plugin
  name: "@x/other"
  config:
    provider: other-pool
    model: other-model
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: example-pool
    model: deepseek-v4.1-flash
    reasoningEffort: max
- id: yet-another
  config:
    model: should-not-be-picked
`;

describe('parseDshAgentDefaultModel 块内解析', () => {
  it('精确定位 agent-default-model 块，拼出 provider/model，不抓前面的诱饵 model', () => {
    const r = parseDshAgentDefaultModel(YAML_FIXTURE);
    expect(r).toEqual({ provider: 'example-pool', model: 'deepseek-v4.1-flash' });
  });

  it('值带双引号/单引号时去除引号', () => {
    const text = `
- id: agent-default-model
  config:
    provider: "example-pool"
    model: 'deepseek-v4.1-flash'
`;
    expect(parseDshAgentDefaultModel(text)).toEqual({ provider: 'example-pool', model: 'deepseek-v4.1-flash' });
  });

  it('provider 缺失时只返回 model（可能本身已含 /）', () => {
    const text = `
- id: agent-default-model
  config:
    model: some-provider/some-model
`;
    expect(parseDshAgentDefaultModel(text)).toEqual({ provider: undefined, model: 'some-provider/some-model' });
  });

  it('没有该 block 返回 null', () => {
    expect(parseDshAgentDefaultModel('- id: other\n  config:\n    model: x\n')).toBeNull();
  });

  it('有 block 但缺 model 返回 null', () => {
    const text = `- id: agent-default-model\n  config:\n    provider: p\n`;
    expect(parseDshAgentDefaultModel(text)).toBeNull();
  });

  it('空串/坏输入不抛，返回 null', () => {
    expect(parseDshAgentDefaultModel('')).toBeNull();
    expect(parseDshAgentDefaultModel(null as unknown as string)).toBeNull();
  });
});

describe('findLatestDshPatch / readDshDefaultModel（临时目录）', () => {
  it('取 mtime 最新的 profile 配置并拼接', () => {
    const home = makeTempDir();
    const oldDir = join(home, 'profiles', 'desktop.bak-old');
    const newDir = join(home, 'profiles', 'desktop');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    const oldFile = join(oldDir, 'cordis.patch.yml');
    const newFile = join(newDir, 'cordis.patch.yml');
    writeFileSync(oldFile, '- id: agent-default-model\n  config:\n    provider: old-p\n    model: old-m\n');
    writeFileSync(newFile, YAML_FIXTURE);
    // 显式把旧文件 mtime 调早，新文件调晚。
    const oldT = new Date('2026-11-18T12:00:00Z');
    const newT = new Date('2026-12-11T14:46:00Z');
    utimesSync(oldFile, oldT, oldT);
    utimesSync(newFile, newT, newT);

    const latest = findLatestDshPatch(home);
    expect(latest).toBe(newFile);
    const r = readDshDefaultModel(home);
    expect('composed' in r && r.composed).toBe('example-pool/deepseek-v4.1-flash');
  });

  it('profiles 目录不存在 → error no-profile-config，不抛', () => {
    const home = makeTempDir();
    const r = readDshDefaultModel(home);
    expect(r).toEqual({ error: 'no-profile-config' });
  });

  it('有 profile 但无目标块 → error no-agent-default-model-block', () => {
    const home = makeTempDir();
    const dir = join(home, 'profiles', 'web');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cordis.patch.yml'), '- id: other\n  config: {}\n');
    const r = readDshDefaultModel(home);
    expect('error' in r && r.error).toBe('no-agent-default-model-block');
  });
});

// ───────────────────────── 模型选择 ─────────────────────────

describe('isOfficialAccountId 精确前缀', () => {
  it('只认 deepseek-account/，不误伤 deepseek-account-vision/', () => {
    expect(isOfficialAccountId('deepseek-account/deepseek-flash')).toBe(true);
    expect(isOfficialAccountId('deepseek-account-vision/deepseek-flash')).toBe(false);
    expect(isOfficialAccountId('example-pool/deepseek-v4.1-flash')).toBe(false);
    expect(OFFICIAL_ACCOUNT_PREFIX).toBe('deepseek-account/');
  });
});

describe('selectGatewayModel', () => {
  const models = [
    { id: 'deepseek-account/deepseek-flash', name: 'Official Flash' },
    { id: 'deepseek-account/deepseek-v4-pro', name: 'Official Pro' },
    { id: 'ollama/qwen35-4b-64k:latest' },
    { id: 'example-pool/deepseek-v4.1-flash', name: 'Pool Flash' },
  ];

  it('显式 model 最高优先，即使不在清单也采用（用户填了就用，不被 dsh 覆盖）', () => {
    const r = selectGatewayModel(models, { explicitModel: 'user/chosen', explicitSource: 'cli' });
    expect(r).toEqual({ id: 'user/chosen', name: undefined, source: 'cli' });
  });

  it('dsh 默认模型在清单内且非官方账号 → source=dsh-default', () => {
    const r = selectGatewayModel(models, { dshModel: 'example-pool/deepseek-v4.1-flash' });
    expect(r?.id).toBe('example-pool/deepseek-v4.1-flash');
    expect(r?.source).toBe('dsh-default');
  });

  it('dsh 默认是官方账号前缀时不得启用，降级到第一个非官方账号模型', () => {
    const r = selectGatewayModel(models, { dshModel: 'deepseek-account/deepseek-flash' });
    expect(r?.id).toBe('ollama/qwen35-4b-64k:latest');
    expect(r?.source).toBe('first-model');
  });

  it('dsh 默认不在清单内 → 降级 first-model', () => {
    const r = selectGatewayModel(models, { dshModel: 'example-pool/missing' });
    expect(r?.id).toBe('ollama/qwen35-4b-64k:latest');
  });

  it('清单全是官方账号 → null（调用方降级 template）', () => {
    const onlyOfficial = [{ id: 'deepseek-account/a' }, { id: 'deepseek-account/b' }];
    expect(selectGatewayModel(onlyOfficial, {})).toBeNull();
  });

  it('无任何模型 → null', () => {
    expect(selectGatewayModel([], {})).toBeNull();
  });
});

// ───────────────────────── 网关发现（注入） ─────────────────────────

describe('discoverGateway 注入依赖', () => {
  function baseConfig() {
    return resolveLlmConfig({ env: {} });
  }

  it('成功：枚举端口 + 带 key 探测 /v1/models，跳过官方账号选首个合格模型', async () => {
    const fakeKey = 'test-key-1234567890';
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      expect(url).toContain('127.0.0.1:8326/v1/models');
      return jsonResponse({
        object: 'list',
        data: [
          { id: 'deepseek-account/deepseek-flash', name: 'Official' },
          { id: 'ollama/qwen35-4b-64k:latest' },
        ],
      });
    });
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      dshHome: makeTempDir(),
      readKey: () => fakeKey,
      listPorts: async () => [8326],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(r.ok).toBe(true);
    expect(r.reason).toBe('gateway-ok');
    expect(r.port).toBe(8326);
    expect(r.model).toBe('ollama/qwen35-4b-64k:latest');
    expect(r.modelSource).toBe('first-model');
    expect(r.keyPresent).toBe(true);
    expect(r.keyLength).toBe(Array.from(fakeKey).length);
    // key 只在内存结果里，绝不允许出现在任何日志字段（这里仅断言它存在且不被序列化到 reason）。
    expect(r.apiKey).toBe(fakeKey);
    expect(r.reason).not.toContain(fakeKey);
  });

  it('无 key → no-key，且不枚举端口', async () => {
    const listPorts = vi.fn(async () => [8326]);
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      readKey: () => null,
      listPorts,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-key');
    expect(listPorts).not.toHaveBeenCalled();
  });

  it('有 key 但无候选端口 → no-gateway-port', async () => {
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      readKey: () => 'k',
      listPorts: async () => [],
    });
    expect(r.reason).toBe('no-gateway-port');
  });

  it('端口都返回 404 → no-gateway-models', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 404 }));
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      readKey: () => 'k',
      listPorts: async () => [1, 2],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(r.reason).toBe('no-gateway-models');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('清单为空 → no-gateway-models', async () => {
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      readKey: () => 'k',
      listPorts: async () => [9],
      fetchImpl: (async () => jsonResponse({ object: 'list', data: [] })) as unknown as typeof fetch,
    });
    expect(r.reason).toBe('no-gateway-models');
  });

  it('清单全是官方账号且无显式/dsh 默认 → no-usable-model', async () => {
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      dshHome: makeTempDir(),
      readKey: () => 'k',
      listPorts: async () => [9],
      fetchImpl: (async () =>
        jsonResponse({ object: 'list', data: [{ id: 'deepseek-account/a' }] })) as unknown as typeof fetch,
    });
    expect(r.reason).toBe('no-usable-model');
  });

  it('第一个端口不通、第二个通：逐个探测后命中', async () => {
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes(':1111/')) return new Response('refused', { status: 500 });
      return jsonResponse({ object: 'list', data: [{ id: 'ollama/m' }] });
    });
    const r = await discoverGateway({
      config: baseConfig(),
      env: {},
      dshHome: makeTempDir(),
      readKey: () => 'k',
      listPorts: async () => [1111, 2222],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(r.ok).toBe(true);
    expect(r.port).toBe(2222);
  });
});

// ───────────────────────── 路由 ─────────────────────────

describe('createLlmRouter', () => {
  it('off 模式：直接 template，ready 永不 reject，complete 抛 LlmDisabledError', async () => {
    const router = createLlmRouter({
      config: resolveLlmConfig({ cli: { mode: 'off' }, env: {} }),
      log: silentLog(),
    });
    const client = await router.ready;
    expect(client.kind).toBe('template');
    expect(client.startupLine).toContain('llm=mode=off');
    expect(client.startupLine).toContain('impl=template');
    await expect(router.complete([{ role: 'user', content: 'x' }])).rejects.toBeTruthy();
  });

  it('custom 模式不完整 → template，且完全不触发 dsh 发现（不枚举端口/不读 key）', async () => {
    const listPorts = vi.fn(async () => [8326]);
    const readKey = vi.fn(() => 'k');
    const router = createLlmRouter({
      config: resolveLlmConfig({ cli: { mode: 'custom' }, env: {} }),
      log: silentLog(),
      gateway: { env: {}, listPorts, readKey },
    });
    const client = await router.ready;
    expect(client.kind).toBe('template');
    expect(listPorts).not.toHaveBeenCalled();
    expect(readKey).not.toHaveBeenCalled();
  });

  it('custom 模式完整 → 走显式端点并真正发 chat/completions', async () => {
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe('http://127.0.0.1:18099/v1/chat/completions');
      const body = JSON.parse(String(init?.body ?? '{}'));
      expect(body.model).toBe('fake-model');
      expect(body.max_tokens).toBeLessThanOrEqual(200);
      return jsonResponse({ choices: [{ message: { content: '{"lines":[]}' } }] });
    });
    const router = createLlmRouter({
      config: resolveLlmConfig({
        cli: { mode: 'custom', baseUrl: 'http://127.0.0.1:18099/v1', model: 'fake-model', apiKey: 'fake-key' },
        env: {},
      }),
      log: silentLog(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const client = await router.ready;
    expect(client.kind).toBe('custom');
    expect(client.model).toBe('fake-model');
    const out = await router.complete([{ role: 'user', content: 'hi' }]);
    expect(out).toContain('lines');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('env 提供端点时 impl 标签为 env-provider', async () => {
    const router = createLlmRouter({
      config: resolveLlmConfig({
        env: {
          DSH_STAGE_LLM_MODE: 'custom',
          DSH_STAGE_LLM_BASE_URL: 'http://127.0.0.1:18099/v1',
          DSH_STAGE_LLM_MODEL: 'env-m',
          DSH_STAGE_LLM_API_KEY: 'k',
        },
      }),
      log: silentLog(),
      fetchImpl: (async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] })) as unknown as typeof fetch,
    });
    const client = await router.ready;
    expect(client.kind).toBe('env-provider');
  });

  it('auto 网关成功 → dsh-gateway，端口与模型来自发现', async () => {
    const router = createLlmRouter({
      config: resolveLlmConfig({ env: {} }),
      log: silentLog(),
      gateway: {
        env: {},
        dshHome: makeTempDir(),
        readKey: () => 'k',
        listPorts: async () => [8326],
        fetchImpl: (async () =>
          jsonResponse({ object: 'list', data: [{ id: 'ollama/m', name: 'M' }] })) as unknown as typeof fetch,
      },
    });
    const client = await router.ready;
    expect(client.kind).toBe('dsh-gateway');
    expect(client.port).toBe(8326);
    expect(client.model).toBe('ollama/m');
    expect(client.source).toBe('first-model');
  });

  it('auto 网关失败且无显式端点 → 降级 template，ready 不 reject', async () => {
    const router = createLlmRouter({
      config: resolveLlmConfig({ env: {} }),
      log: silentLog(),
      gateway: { env: {}, readKey: () => null, listPorts: vi.fn() },
    });
    const client = await router.ready;
    expect(client.kind).toBe('template');
    expect(client.startupLine).toContain('reason=no-key');
  });

  it('auto 网关失败但有显式端点 → 改用显式端点', async () => {
    const router = createLlmRouter({
      config: resolveLlmConfig({
        env: {},
        settings: { mode: 'auto', baseUrl: 'http://127.0.0.1:18099/v1', model: 's-m', apiKey: 'k' },
      }),
      log: silentLog(),
      gateway: { env: {}, readKey: () => null, listPorts: vi.fn() },
      fetchImpl: (async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] })) as unknown as typeof fetch,
    });
    const client = await router.ready;
    expect(client.kind).toBe('custom');
    expect(client.model).toBe('s-m');
  });

  it('显式 model 不被 dsh 默认覆盖（即使 dsh 块存在且在清单内）', async () => {
    const home = makeTempDir();
    const dir = join(home, 'profiles', 'desktop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'cordis.patch.yml'),
      '- id: agent-default-model\n  config:\n    provider: example-pool\n    model: deepseek-v4.1-flash\n',
    );
    const router = createLlmRouter({
      config: resolveLlmConfig({ cli: { model: 'user/explicit' }, env: {} }),
      log: silentLog(),
      gateway: {
        env: {},
        dshHome: home,
        readKey: () => 'k',
        listPorts: async () => [8326],
        fetchImpl: (async () =>
          jsonResponse({
            object: 'list',
            data: [{ id: 'example-pool/deepseek-v4.1-flash' }, { id: 'ollama/m' }],
          })) as unknown as typeof fetch,
      },
    });
    const client = await router.ready;
    expect(client.model).toBe('user/explicit');
    expect(client.source).toBe('cli');
  });

  it('auto 且 dsh 缺 agent-default-model 块 → 正确降级 first-model', async () => {
    const home = makeTempDir();
    const dir = join(home, 'profiles', 'web');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cordis.patch.yml'), '- id: other\n  config: {}\n');
    const router = createLlmRouter({
      config: resolveLlmConfig({ env: {} }),
      log: silentLog(),
      gateway: {
        env: {},
        dshHome: home,
        readKey: () => 'k',
        listPorts: async () => [8326],
        fetchImpl: (async () =>
          jsonResponse({ object: 'list', data: [{ id: 'ollama/first' }, { id: 'ollama/second' }] })) as unknown as typeof fetch,
      },
    });
    const client = await router.ready;
    expect(client.model).toBe('ollama/first');
    expect(client.source).toBe('first-model');
  });
});

// ───────────────────────── 工具函数 ─────────────────────────

describe('normalizeChatEndpoint', () => {
  it('兼容带不带 /v1、带不带尾斜杠、已带后缀', () => {
    expect(normalizeChatEndpoint('http://h/v1')).toBe('http://h/v1/chat/completions');
    expect(normalizeChatEndpoint('http://h/v1/')).toBe('http://h/v1/chat/completions');
    expect(normalizeChatEndpoint('http://h')).toBe('http://h/chat/completions');
    expect(normalizeChatEndpoint('http://h/v1/chat/completions')).toBe('http://h/v1/chat/completions');
  });
});

describe('buildStartupLine 格式', () => {
  it('一行打全 mode/impl/port/model(name)/source/reason', () => {
    const line = buildStartupLine({
      mode: 'auto',
      impl: 'dsh-gateway',
      port: 8326,
      model: 'example-pool/deepseek-v4.1-flash',
      modelName: 'DeepSeek-V4.1-Flash · x0.11',
      source: 'dsh-default',
      reason: 'gateway-ok',
    });
    expect(line).toBe(
      'llm=mode=auto impl=dsh-gateway port=8326 model=example-pool/deepseek-v4.1-flash(name=DeepSeek-V4.1-Flash · x0.11) source=dsh-default reason=gateway-ok',
    );
  });

  it('空模型用 - 与空 name 占位', () => {
    const line = buildStartupLine({
      mode: 'auto', impl: 'template', port: null, model: null, source: 'template', reason: 'no-key',
    });
    expect(line).toContain('port=-');
    expect(line).toContain('model=-(name=)');
    expect(line).toContain('source=template');
  });
});
