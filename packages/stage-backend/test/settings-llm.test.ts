/**
 * settings.json 顶层 llm 段持久化测试（第三轮跨包回退后）：
 * - StageSettings 仍是跨包 5 字段契约，llm 是后端私有顶层键；
 * - 主设置（set / setClipboardWatch）走读-改-写合并，绝不能把 llm 键冲掉；
 * - readLlm 独立校验，坏段降级默认且不影响 5 字段主设置；
 * - writeLlm 单独写也保留 5 字段；
 * - 全新文件只写主设置时，磁盘恰好 5 个键（不凭空加 llm）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_STAGE_SETTINGS, type StageSettings } from '@dsh-stage/protocol';
import { createSettingsStore } from '../src/settings';
import type { LlmSettings } from '../src/llm-settings';

const tempDirs: string[] = [];
function makeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stage-settings-llm-'));
  tempDirs.push(dir);
  return join(dir, 'settings.json');
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function silentLog() {
  const noop = (): void => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLog() } as never;
}

function readDisk(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

const fullLlm: LlmSettings = {
  mode: 'custom',
  baseUrl: 'http://127.0.0.1:18099/v1',
  apiKey: 'fake-key',
  apiKeyFile: '',
  model: 'fake-model',
  maxTokens: 120,
  timeoutMs: 15_000,
  idle: { enabled: false, minIntervalMs: 5000, maxIntervalMs: 9000 },
};

describe('settings.json 顶层 llm 段', () => {
  it('writeLlm 后磁盘同时含 5 个主字段与 llm 段', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    store.writeLlm(fullLlm);

    const disk = readDisk(file);
    expect(Object.keys(disk).sort()).toEqual(
      ['alwaysOnTop', 'edgeAutoHide', 'silentMotionOnly', 'chatterLevel', 'clipboardWatch', 'llm'].sort(),
    );
    expect(disk.llm).toMatchObject({ mode: 'custom', model: 'fake-model' });
    // 主设置仍是默认 5 字段
    expect(store.get()).toEqual(DEFAULT_STAGE_SETTINGS);
  });

  it('关键坑：writeLlm 之后 setClipboardWatch 落盘不得冲掉 llm 键', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    store.writeLlm(fullLlm);

    store.setClipboardWatch(false); // 触发主设置整体落盘
    const disk = readDisk(file);
    expect(disk.clipboardWatch).toBe(false);
    expect(disk.llm).toBeDefined();
    expect((disk.llm as Record<string, unknown>).model).toBe('fake-model');
    expect((disk.llm as Record<string, unknown>).mode).toBe('custom');
  });

  it('set() 整体替换主设置时同样保留 llm', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    store.writeLlm(fullLlm);

    const next: StageSettings = { ...DEFAULT_STAGE_SETTINGS, chatterLevel: 'lively', alwaysOnTop: false };
    store.set(next);
    const disk = readDisk(file);
    expect(disk.chatterLevel).toBe('lively');
    expect(disk.alwaysOnTop).toBe(false);
    expect((disk.llm as Record<string, unknown>).baseUrl).toBe('http://127.0.0.1:18099/v1');
  });

  it('新实例 reopen：5 字段与 llm 都能读回', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    store.writeLlm(fullLlm);
    store.setClipboardWatch(false);

    const reopened = createSettingsStore({ file, log: silentLog() });
    expect(reopened.get().clipboardWatch).toBe(false);
    const llm = reopened.readLlm();
    expect(llm.mode).toBe('custom');
    expect(llm.model).toBe('fake-model');
    expect(llm.idle).toEqual({ enabled: false, minIntervalMs: 5000, maxIntervalMs: 9000 });
  });

  it('文件无 llm 段 → readLlm 返回默认，不报错', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    const llm = store.readLlm();
    expect(llm.mode).toBe('auto');
    expect(llm.maxTokens).toBe(200);
    expect(llm.idle).toEqual({ enabled: true, minIntervalMs: 30_000, maxIntervalMs: 60_000 });
  });

  it('llm 段非法（坏 mode/错类型）→ readLlm 降级默认，且不影响 5 字段主设置', () => {
    const file = makeFile();
    writeFileSync(
      file,
      JSON.stringify({ ...DEFAULT_STAGE_SETTINGS, llm: { mode: 'bogus', maxTokens: 'not-a-number' } }),
      'utf8',
    );
    const store = createSettingsStore({ file, log: silentLog() });
    expect(store.get()).toEqual(DEFAULT_STAGE_SETTINGS); // 协议守卫对未知键宽容，主设置仍合法
    const llm = store.readLlm();
    expect(llm.mode).toBe('auto');
    expect(llm.maxTokens).toBe(200);
  });

  it('整个文件 JSON 损坏 → get 降级默认，readLlm 也降级默认且不抛', () => {
    const file = makeFile();
    writeFileSync(file, '{ broken json,,,', 'utf8');
    const store = createSettingsStore({ file, log: silentLog() });
    expect(store.get()).toEqual(DEFAULT_STAGE_SETTINGS);
    expect(() => store.readLlm()).not.toThrow();
    expect(store.readLlm().mode).toBe('auto');
  });

  it('writeLlm 归一化：maxTokens 超 200 被压到 200，坏 mode 回退 auto', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    const out = store.writeLlm({
      ...fullLlm,
      mode: 'nope' as never,
      maxTokens: 9999,
    });
    expect(out.mode).toBe('auto');
    expect(out.maxTokens).toBe(200);
    expect(readDisk(file).llm).toMatchObject({ mode: 'auto', maxTokens: 200 });
  });

  it('全新文件只 set 主设置：磁盘恰好 5 个键，不凭空写 llm', () => {
    const file = makeFile();
    const store = createSettingsStore({ file, log: silentLog() });
    store.set({ ...DEFAULT_STAGE_SETTINGS, chatterLevel: 'quiet' });
    const disk = readDisk(file);
    expect(Object.keys(disk).sort()).toEqual(
      ['alwaysOnTop', 'edgeAutoHide', 'silentMotionOnly', 'chatterLevel', 'clipboardWatch'].sort(),
    );
    expect(existsSync(file)).toBe(true);
  });
});
