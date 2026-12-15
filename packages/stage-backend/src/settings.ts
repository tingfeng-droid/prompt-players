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
import {
  isLlmSettings,
  normalizeLlmSettings,
  type LlmSettings,
} from './llm-settings';

export interface SettingsStore {
  get(): StageSettings;
  /** 整体替换（校验失败则忽略并返回当前值）。 */
  set(next: StageSettings): StageSettings;
  setClipboardWatch(enabled: boolean): StageSettings;
  onChange(handler: (settings: StageSettings) => void): () => void;
  /** 重新读盘（外部改动后）。 */
  reload(): StageSettings;
  path(): string;
  /**
   * 读取后端私有的顶层 `llm` 段（与 5 字段 StageSettings 同文件、独立校验）。
   * 缺段/坏段都降级为默认 LlmSettings 并记 warn，绝不抛。
   */
  readLlm(): LlmSettings;
  /** 单独写顶层 `llm` 段；读-改-写合并，保留 5 个主设置字段，不与主设置写互相覆盖。 */
  writeLlm(next: LlmSettings): LlmSettings;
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
  // StageSettings 跨包契约只有 5 个字段；llm 段由 readLlm/writeLlm 独立管理，不参与此比较。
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

type RawReadResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: 'enoent' | 'bad-json' | 'not-object'; error?: string };

/** 只读地把 settings.json 解析成顶层对象；任何失败都返回结构化原因，不抛。 */
function readRawRecord(file: string): RawReadResult {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'enoent' };
    return { ok: false, reason: 'bad-json', error: errorMessage(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: 'bad-json', error: errorMessage(err) };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'not-object' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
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

  // 协议守卫对未知顶层键（如后端私有的 llm 段）宽容，但内存中的 StageSettings 必须严格
  // 只有 5 个跨包字段：这里显式投影，避免把 llm 等未知键带进 current / get() / 广播。
  return {
    alwaysOnTop: parsed.alwaysOnTop,
    edgeAutoHide: parsed.edgeAutoHide,
    silentMotionOnly: parsed.silentMotionOnly,
    chatterLevel: parsed.chatterLevel,
    clipboardWatch: parsed.clipboardWatch,
  };
}

/**
 * 原子写盘（读-改-写合并）：先读回磁盘上的原 JSON，再用 patch 覆盖同名键，
 * 最后写临时文件并 rename。这样主设置（5 字段）落盘时不会把后端私有的顶层 `llm`
 * 段或其它未知键整段冲掉；llm 单独写也走同一个函数，保证同一文件两个写者串行、
 * 互相保留对方的键（Node 单线程 + 同步写，不存在交错写）。
 */
function persistMerged(file: string, patch: Record<string, unknown>, log: Logger): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const existing = readRawRecord(file);
    const base = existing.ok ? existing.value : {};
    const merged = { ...base, ...patch };
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    log.error('写入设置文件失败，内存设置仍生效', { file, error: errorMessage(err) });
  }
}

export function createSettingsStore(opts: { file?: string; log: Logger }): SettingsStore {
  const file = opts.file ?? defaultSettingsFile();
  const log = opts.log.child('settings');

  let current: StageSettings = loadFromDisk(file, log);
  // llm 段独立缓存：只在启动时读一次（不支持热改），writeLlm 后同步更新。
  let llmCache: LlmSettings | null = null;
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
    // 合并写：保留磁盘上的 llm 等未知顶层键，只覆盖 5 个主设置字段。
    persistMerged(file, { ...current }, log);
    emitChange(current);
    return { ...current };
  }

  function readLlm(): LlmSettings {
    if (llmCache) return { ...llmCache, idle: { ...llmCache.idle } };
    const raw = readRawRecord(file);
    if (!raw.ok) {
      if (raw.reason !== 'enoent') {
        log.warn('读取 llm 段失败，降级默认 LLM 设置', { file, reason: raw.reason, error: raw.error });
      }
      llmCache = normalizeLlmSettings(undefined);
      return { ...llmCache, idle: { ...llmCache.idle } };
    }
    const section = raw.value.llm;
    if (section === undefined) {
      llmCache = normalizeLlmSettings(undefined);
      return { ...llmCache, idle: { ...llmCache.idle } };
    }
    if (!isLlmSettings(section)) {
      log.warn('settings.json 的 llm 段未通过校验，降级默认 LLM 设置（不影响 5 字段主设置）', { file });
      llmCache = normalizeLlmSettings(undefined);
      return { ...llmCache, idle: { ...llmCache.idle } };
    }
    llmCache = normalizeLlmSettings(section);
    return { ...llmCache, idle: { ...llmCache.idle } };
  }

  function writeLlm(next: LlmSettings): LlmSettings {
    const normalized = normalizeLlmSettings(next);
    // 读-改-写合并：以内存中的 5 个主设置字段为底，覆盖 llm 键，
    // 既保证新文件也带齐 5 字段，又保留磁盘上可能存在的其它未知键。
    persistMerged(file, { ...current, llm: normalized }, log);
    llmCache = normalized;
    return { ...normalized, idle: { ...normalized.idle } };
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
      // 外部可能改了 llm 段，失效缓存，下次 readLlm 重新读盘（llm 本身不触发 onChange）。
      llmCache = null;
      if (!sameSettings(loaded, current)) {
        current = loaded;
        emitChange(current);
      }
      return { ...current };
    },

    path(): string {
      return file;
    },

    readLlm,
    writeLlm,
  };
}
