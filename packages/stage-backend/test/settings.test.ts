/**
 * settings store 测试：默认值、读写往返、非法设置忽略、文件损坏降级、
 * 写盘失败不崩、onChange 通知、reload 外部改动。
 * 所有文件都落在 os.tmpdir() 下的临时目录，绝不碰真实 %APPDATA%。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_STAGE_SETTINGS,
  type StageSettings,
} from '@dsh-stage/protocol';
import { createSettingsStore, defaultSettingsFile, type SettingsStore } from '../src/settings';
import type { Logger } from '../src/logger';

function silentLogger(): Logger {
  const noop = (): void => {};
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  };
  return logger;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stage-settings-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('createSettingsStore', () => {
  it('默认文件路径位于 %APPDATA%/dsh-desktop-stage/settings.json', () => {
    const file = defaultSettingsFile();
    expect(file.replace(/\\/g, '/')).toContain('dsh-desktop-stage/settings.json');
  });

  it('文件不存在时返回 DEFAULT_STAGE_SETTINGS，且不创建文件', () => {
    const file = join(makeTempDir(), 'settings.json');
    const store = createSettingsStore({ file, log: silentLogger() });

    expect(store.path()).toBe(file);
    expect(store.get()).toEqual(DEFAULT_STAGE_SETTINGS);
    expect(existsSync(file)).toBe(false);
  });

  it('set 后读写往返：内存、磁盘、新实例三处一致，并触发 onChange', () => {
    const file = join(makeTempDir(), 'settings.json');
    const store = createSettingsStore({ file, log: silentLogger() });

    const next: StageSettings = {
      alwaysOnTop: false,
      edgeAutoHide: false,
      silentMotionOnly: true,
      chatterLevel: 'lively',
      clipboardWatch: false,
    };

    const changes: StageSettings[] = [];
    const unsubscribe = store.onChange((s) => changes.push(s));

    const returned = store.set(next);
    expect(returned).toEqual(next);
    expect(store.get()).toEqual(next);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual(next);

    // 磁盘上是合法 JSON 且内容一致
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as StageSettings;
    expect(onDisk).toEqual(next);

    // 新实例从磁盘读回
    const reopened = createSettingsStore({ file, log: silentLogger() });
    expect(reopened.get()).toEqual(next);

    unsubscribe();
    store.set({ ...next, chatterLevel: 'quiet' });
    expect(changes).toHaveLength(1); // 退订后不再收到
    expect(store.get().chatterLevel).toBe('quiet');
  });

  it('非法设置被整体忽略：返回当前值、不写盘、不通知', () => {
    const file = join(makeTempDir(), 'settings.json');
    const store = createSettingsStore({ file, log: silentLogger() });
    const before = store.get();

    let notified = false;
    store.onChange(() => {
      notified = true;
    });

    // chatterLevel 不在枚举内
    const badLevel = { ...before, chatterLevel: 'bogus' } as unknown as StageSettings;
    expect(store.set(badLevel)).toEqual(before);

    // 缺字段
    const missingField = { alwaysOnTop: true, edgeAutoHide: true } as unknown as StageSettings;
    expect(store.set(missingField)).toEqual(before);

    // 非对象
    expect(store.set('nope' as unknown as StageSettings)).toEqual(before);
    expect(store.set(null as unknown as StageSettings)).toEqual(before);

    expect(store.get()).toEqual(before);
    expect(notified).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('文件损坏（非法 JSON / 非法结构）时降级为默认值，进程不崩', () => {
    const dir = makeTempDir();

    const brokenJson = join(dir, 'broken-json.json');
    writeFileSync(brokenJson, '{ this is not valid json,,,', 'utf8');
    const store1 = createSettingsStore({ file: brokenJson, log: silentLogger() });
    expect(store1.get()).toEqual(DEFAULT_STAGE_SETTINGS);

    const badShape = join(dir, 'bad-shape.json');
    writeFileSync(badShape, JSON.stringify({ alwaysOnTop: 'yes', chatterLevel: 'balanced' }), 'utf8');
    const store2 = createSettingsStore({ file: badShape, log: silentLogger() });
    expect(store2.get()).toEqual(DEFAULT_STAGE_SETTINGS);

    const emptyFile = join(dir, 'empty.json');
    writeFileSync(emptyFile, '', 'utf8');
    const store3 = createSettingsStore({ file: emptyFile, log: silentLogger() });
    expect(store3.get()).toEqual(DEFAULT_STAGE_SETTINGS);
  });

  it('setClipboardWatch 只改剪贴板开关并持久化', () => {
    const file = join(makeTempDir(), 'settings.json');
    const store = createSettingsStore({ file, log: silentLogger() });

    const after = store.setClipboardWatch(false);
    expect(after.clipboardWatch).toBe(false);
    expect(after.alwaysOnTop).toBe(DEFAULT_STAGE_SETTINGS.alwaysOnTop);
    expect(after.chatterLevel).toBe(DEFAULT_STAGE_SETTINGS.chatterLevel);

    const reopened = createSettingsStore({ file, log: silentLogger() });
    expect(reopened.get().clipboardWatch).toBe(false);

    store.setClipboardWatch(true);
    expect(store.get().clipboardWatch).toBe(true);
  });

  it('写盘失败（父路径是普通文件）时内存值仍生效且不抛异常', () => {
    const dir = makeTempDir();
    const blocker = join(dir, 'i-am-a-file');
    writeFileSync(blocker, 'x', 'utf8');
    // blocker 是文件，其下再建 settings.json 必然 ENOTDIR
    const file = join(blocker, 'settings.json');

    const store = createSettingsStore({ file, log: silentLogger() });
    const next: StageSettings = { ...DEFAULT_STAGE_SETTINGS, chatterLevel: 'quiet' };

    expect(() => store.set(next)).not.toThrow();
    expect(store.get()).toEqual(next);
  });

  it('reload 能读回外部改动；无变化时不重复通知', () => {
    const file = join(makeTempDir(), 'settings.json');
    const store = createSettingsStore({ file, log: silentLogger() });

    const changes: StageSettings[] = [];
    store.onChange((s) => changes.push(s));

    writeFileSync(
      file,
      JSON.stringify({ ...DEFAULT_STAGE_SETTINGS, chatterLevel: 'quiet' }),
      'utf8',
    );
    const reloaded = store.reload();
    expect(reloaded.chatterLevel).toBe('quiet');
    expect(changes).toHaveLength(1);

    // 再 reload 一次，内容没变，不通知
    store.reload();
    expect(changes).toHaveLength(1);
  });
});
