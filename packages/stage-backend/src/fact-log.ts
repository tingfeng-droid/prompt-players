/**
 * 事实日志（第二轮新增）：dsh 桥接 FactEvent 的 append-only JSONL 落盘。
 *
 * 用途（ROUND2-CONTRACT §4.2/§4.3）：
 * - 只记录**经桥接连接收到、通过校验并完成去重**的 FactEvent，每条记录在 FactEvent
 *   之上附带 `seq` 与 `bridgeSessionId`（插件内单调序号 + 插件本次运行会话 id），
 *   供后端重启后恢复「每个会话已收到的最大 seq」，从而给重连插件回 BRIDGE_RESUME。
 * - 保留最近 {@link DEFAULT_MAX_ENTRIES}（500）条：正常写入是 append-only；
 *   一旦超过 500 条，原子裁剪重写为最近 500 条（先写临时文件再 rename）。
 * - **隐私边界**：文件内容只有 FactEvent 本身（文件名、行号、错误类型、摘要等
 *   采集端白名单字段）+ seq/bridgeSessionId；不写原始 WS 报文、不写任何对话内容、
 *   提示词、工具参数原文或凭据。FactEvent.fields 里的 message 是采集端允许转发的
 *   截断错误文本，不是对话内容。
 * - 写盘失败只记 error 日志，绝不抛异常、绝不影响 WebSocket 主流程。
 *
 * 路径：默认 `%APPDATA%/dsh-desktop-stage/facts.jsonl`（非 Windows 兜底
 * `~/.dsh-desktop-stage/facts.jsonl`）；可用 `--fact-log=<path>` 覆盖，
 * `--no-fact-log` 关闭（关闭后不创建/不读写任何文件，HELLO.capabilities.factLog=false）。
 *
 * 测试必须注入临时目录路径，禁止写真实 %APPDATA%。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  appendFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isFactEvent, type FactEvent } from '@dsh-stage/protocol';
import type { Logger } from './logger';

/** 保留的最近记录条数（ROUND2-CONTRACT §4.2：500）。 */
export const DEFAULT_FACT_LOG_MAX_ENTRIES = 500;

/**
 * 一条落盘记录：FactEvent 本体 + 去重/回填所需的两个桥接字段。
 * 刻意做成「扁平 FactEvent + seq/bridgeSessionId」，使每行 JSONL 自身就是
 * 一条带序号的事实，而不是再套一层信封。
 */
export type FactLogRecord = FactEvent & {
  seq: number;
  bridgeSessionId: string;
};

export interface FactLog {
  /** 是否启用落盘；false 时所有方法均为 no-op，且不触碰文件系统。 */
  readonly enabled: boolean;
  /** 实际文件路径；关闭时返回 null。 */
  path(): string | null;
  /** 追加一条记录；写失败只记日志，不抛。 */
  append(record: FactLogRecord): void;
  /** 某 bridgeSessionId 已落盘的最大 seq；无记录返回 0。 */
  maxSeqOf(bridgeSessionId: string): number;
  /** 某 bridgeSessionId 已落盘的全部 seq（升序），用于重启后重建去重集合。 */
  sessionSeqs(bridgeSessionId: string): number[];
  /** 当前内存中的全部记录（按写入顺序，测试/诊断用）。 */
  records(): readonly FactLogRecord[];
}

export interface FactLogOptions {
  /** 覆盖默认路径；关闭时该值被忽略。 */
  file?: string;
  log: Logger;
  /** 默认 true；false 等价于 --no-fact-log。 */
  enabled?: boolean;
  /** 保留条数，默认 500（测试可注入更小值）。 */
  maxEntries?: number;
}

/** 默认事实日志路径：Windows 走 %APPDATA%，其它平台兜底用户主目录。 */
export function defaultFactLogFile(): string {
  const appData = process.env.APPDATA;
  if (typeof appData === 'string' && appData.trim().length > 0) {
    return join(appData, 'dsh-desktop-stage', 'facts.jsonl');
  }
  return join(homedir(), '.dsh-desktop-stage', 'facts.jsonl');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

/** 把任意解析值收敛成合法 FactLogRecord；非法返回 null（损坏行跳过，不崩）。 */
function parseRecord(value: unknown): FactLogRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!isPositiveInt(v.seq)) return null;
  if (typeof v.bridgeSessionId !== 'string' || v.bridgeSessionId.length === 0) return null;
  if (!isFactEvent(v)) return null;
  // isFactEvent 已保证 FactEvent 形状；这里只做类型收敛。
  return v as unknown as FactLogRecord;
}

export function createFactLog(options: FactLogOptions): FactLog {
  const log = options.log.child('fact-log');
  const enabled = options.enabled !== false;
  const maxEntries =
    typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries >= 1
      ? options.maxEntries
      : DEFAULT_FACT_LOG_MAX_ENTRIES;
  const file = options.file ?? defaultFactLogFile();

  if (!enabled) {
    return {
      enabled: false,
      path: () => null,
      append: () => undefined,
      maxSeqOf: () => 0,
      sessionSeqs: () => [],
      records: () => [],
    };
  }

  let records: FactLogRecord[] = [];
  /** sessionId -> 该会话已落盘 seq 集合（启动时从文件恢复，追加时增量更新）。 */
  const bySession = new Map<string, Set<number>>();
  const maxSeqBySession = new Map<string, number>();

  function indexRecord(record: FactLogRecord): void {
    let set = bySession.get(record.bridgeSessionId);
    if (!set) {
      set = new Set<number>();
      bySession.set(record.bridgeSessionId, set);
    }
    set.add(record.seq);
    const prevMax = maxSeqBySession.get(record.bridgeSessionId) ?? 0;
    if (record.seq > prevMax) maxSeqBySession.set(record.bridgeSessionId, record.seq);
  }

  function rebuildIndex(): void {
    bySession.clear();
    maxSeqBySession.clear();
    for (const record of records) indexRecord(record);
  }

  /** 启动时读回历史；文件不存在是首次运行，不打 warn。 */
  function loadFromDisk(): void {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        log.warn('读取事实日志失败，按空日志启动', { file, error: errorMessage(err) });
      }
      return;
    }

    const loaded: FactLogRecord[] = [];
    let skipped = 0;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        skipped += 1;
        continue;
      }
      const record = parseRecord(parsed);
      if (!record) {
        skipped += 1;
        continue;
      }
      loaded.push(record);
    }

    records = loaded;
    rebuildIndex();
    if (skipped > 0) {
      log.warn('事实日志存在无法解析的历史行，已跳过', { file, skipped });
    }
    if (records.length > maxEntries) {
      // 旧文件可能超过上限：启动即裁剪一次并原子重写。
      compact();
    }
    log.info('事实日志已加载', { file, records: records.length, sessions: bySession.size });
  }

  /** 原子裁剪重写：只保留最近 maxEntries 条。失败只记日志，内存状态仍可用。 */
  function compact(): void {
    const kept = records.slice(-maxEntries);
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      const body = kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length > 0 ? '\n' : '');
      writeFileSync(tmp, body, 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      log.error('事实日志裁剪重写失败（内存仍保留最近记录）', { file, error: errorMessage(err) });
    }
    records = kept;
    rebuildIndex();
  }

  loadFromDisk();

  return {
    enabled: true,

    path(): string {
      return file;
    },

    append(record: FactLogRecord): void {
      if (!parseRecord(record)) {
        log.warn('拒绝写入非法事实日志记录（未通过 FactEvent/seq/session 校验）');
        return;
      }
      let line: string;
      try {
        line = `${JSON.stringify(record)}\n`;
      } catch (err) {
        log.error('序列化事实日志记录失败（已忽略）', { error: errorMessage(err) });
        return;
      }
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, line, 'utf8');
      } catch (err) {
        // 写失败绝不崩：不更新内存索引，避免内存与磁盘不一致。
        log.error('写入事实日志失败（已忽略，不影响主流程）', { file, error: errorMessage(err) });
        return;
      }
      records.push(record);
      indexRecord(record);
      if (records.length > maxEntries) {
        compact();
      }
    },

    maxSeqOf(sessionId: string): number {
      return maxSeqBySession.get(sessionId) ?? 0;
    },

    sessionSeqs(sessionId: string): number[] {
      const set = bySession.get(sessionId);
      return set ? [...set].sort((a, b) => a - b) : [];
    },

    records(): readonly FactLogRecord[] {
      return records;
    },
  };
}

/** 供测试/诊断：判断路径是否已存在（不创建）。 */
export function factLogExists(file: string): boolean {
  return existsSync(file);
}
