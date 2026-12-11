/**
 * 设置存储（StageSettings 持久化）。
 *
 * 默认位置：%APPDATA%/dsh-desktop-stage/settings.json（绝不写 DoubaoWork 相关目录）。
 * 可用 createSettingsStore({ file }) 覆盖路径（测试用临时文件）。
 *
 * 容错口径（契约第 5 节 / 第 6 节）：
 * - 文件不存在：首次运行，使用 DEFAULT_STAGE_SETTINGS，不报错；
 * - 文件损坏 / JSON 非法 / 字段校验失败：记 warn 并降级为内存默认值，进程不崩；
 * - 写盘失败：记 error，内存中的新值仍然生效，进程不崩；
 * - set() 先过 isStageSettings，非法整体忽略并返回当前值；
 * - 任何成功变更都通知 onChange 订阅者。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_STAGE_SETTINGS,
  isStageSettings,
  type StageSettings,
} from '@dsh-stage/protocol';
import type { Logger } from './logger';

export interface SettingsStore {
  get(): StageSettings;
  /** 整体替换（校验失败则忽略并返回当前值）。 */
  set(next: StageSettings): StageSettings;
  setClipboardWatch(enabled: boolean): StageSettings;
  onChange(handler: (settings: StageSettings) => void): () => void;
  /** 重新读盘（外部改动后）。 */
  reload(): StageSettings;
  path(): string;
}

/** 默认设置文件：Windows 走 %APPDATA%，其它平台兜底到用户主目录。 */
export function defaultSettingsFile(): string {
  const appData = process.env.APPDATA;
  if (typeof appData === 'string' && appData.trim().length > 0) {
    return join(appData, 'dsh-desktop-stage', 'settings.json');
  }
  return join(homedir(), '.dsh-desktop-stage', 'settings.json');
}

function cloneDefaults(): StageSettings {
  return { ...DEFAULT_STAGE_SETTINGS };
}

function sameSettings(a: StageSettings, b: StageSettings): boolean {
  return (
    a.alwaysOnTop === b.alwaysOnTop &&
    a.edgeAutoHide === b.edgeAutoHide &&
    a.silentMotionOnly === b.silentMotionOnly &&
    a.chatterLevel === b.chatterLevel &&
    a.clipboardWatch === b.clipboardWatch
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 读盘；任何失败都降级为默认值（ENOENT 属于首次运行，不打 warn）。 */
function loadFromDisk(file: string, log: Logger): StageSettings {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      log.warn('读取设置文件失败，降级为默认设置', { file, error: errorMessage(err) });
    }
    return cloneDefaults();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn('设置文件不是合法 JSON，降级为默认设置', { file, error: errorMessage(err) });
    return cloneDefaults();
  }

  if (!isStageSettings(parsed)) {
    log.warn('设置文件内容未通过校验，降级为默认设置', { file });
    return cloneDefaults();
  }

  return { ...parsed };
}

/** 原子写盘：先写同目录临时文件再 rename，避免写到一半留下损坏文件。 */
function persistToDisk(file: string, settings: StageSettings, log: Logger): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    log.error('写入设置文件失败，内存设置仍生效', { file, error: errorMessage(err) });
  }
}

export function createSettingsStore(opts: { file?: string; log: Logger }): SettingsStore {
  const file = opts.file ?? defaultSettingsFile();
  const log = opts.log.child('settings');

  let current: StageSettings = loadFromDisk(file, log);
  const handlers = new Set<(settings: StageSettings) => void>();

  function emitChange(next: StageSettings): void {
    for (const handler of [...handlers]) {
      try {
        handler({ ...next });
      } catch (err) {
        log.error('settings onChange 订阅者抛错（已吞掉，不影响其它订阅者）', {
          error: errorMessage(err),
        });
      }
    }
  }

  function apply(next: StageSettings): StageSettings {
    current = { ...next };
    persistToDisk(file, current, log);
    emitChange(current);
    return { ...current };
  }

  return {
    get(): StageSettings {
      return { ...current };
    },

    set(next: StageSettings): StageSettings {
      if (!isStageSettings(next)) {
        log.warn('忽略非法设置（未通过 isStageSettings 校验）', {
          receivedType: typeof next,
        });
        return { ...current };
      }
      return apply(next);
    },

    setClipboardWatch(enabled: boolean): StageSettings {
      return apply({ ...current, clipboardWatch: Boolean(enabled) });
    },

    onChange(handler: (settings: StageSettings) => void): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },

    reload(): StageSettings {
      const loaded = loadFromDisk(file, log);
      if (!sameSettings(loaded, current)) {
        current = loaded;
        emitChange(current);
      }
      return { ...current };
    },

    path(): string {
      return file;
    },
  };
}
