/**
 * 事实日志（第二轮新增）测试：
 * - 默认路径位于 %APPDATA%/dsh-desktop-stage/facts.jsonl（只算路径，不创建文件）；
 * - append-only JSONL 写入，每行是带 seq/bridgeSessionId 的 FactEvent；
 * - 保留最近 500 条（注入小上限验证裁剪，另验证常量=500 与默认上限端到端）；
 * - 重启后从文件恢复 maxSeq / 会话 seq 集合；损坏行跳过不崩；
 * - --no-fact-log / enabled=false 时不创建文件、不写盘；
 * - 写盘失败（父路径是普通文件）只记日志不抛；
 * - 隐私：落盘记录只含 FactEvent 字段 + seq/bridgeSessionId，无原始报文/对话内容；
 * - config：--fact-log=<path> / --no-fact-log / 环境变量与优先级。
 *
 * 所有文件都在 os.tmpdir() 临时目录，绝不写真实 %APPDATA%。
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFactLog,
  DEFAULT_FACT_LOG_MAX_ENTRIES,
  defaultFactLogFile,
  type FactLog,
} from '../src/fact-log';
import { loadConfig } from '../src/config';
import type { Logger } from '../src/logger';
import { makeFact } from './fixtures/facts';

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
  const dir = mkdtempSync(join(tmpdir(), 'stage-factlog-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readJsonl(file: string): any[] {
  const raw = readFileSync(file, 'utf8');
  return raw.split(/\r?\n/).filter((l) => l.trim().length > 0).map((l) => JSON.parse(l));
}

function appendN(log: FactLog, session: string, n: number, startSeq = 1): void {
  for (let i = 0; i < n; i += 1) {
    const seq = startSeq + i;
    log.append({ ...makeFact({ id: `f-${session}-${seq}` }), seq, bridgeSessionId: session });
  }
}

describe('fact-log 路径与开关', () => {
  it('默认路径是 %APPDATA%/dsh-desktop-stage/facts.jsonl（仅计算，不创建）', () => {
    const saved = process.env.APPDATA;
    try {
      process.env.APPDATA = join(tmpdir(), 'fake-appdata');
      const file = defaultFactLogFile();
      expect(file.replace(/\\/g, '/')).toContain('fake-appdata/dsh-desktop-stage/facts.jsonl');
      // 只算路径，不应创建任何文件/目录
      expect(existsSync(join(tmpdir(), 'fake-appdata'))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = saved;
    }
  });

  it('enabled=false（--no-fact-log）时 path=null、append 无操作、不创建文件', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const log = createFactLog({ file, enabled: false, log: silentLogger() });

    expect(log.enabled).toBe(false);
    expect(log.path()).toBeNull();
    expect(() => appendN(log, 's', 5)).not.toThrow();
    expect(existsSync(file)).toBe(false);
    expect(log.records()).toHaveLength(0);
    expect(log.maxSeqOf('s')).toBe(0);
  });

  it('config 默认开启；--no-fact-log 关闭；--fact-log=<path> 覆盖并重新开启', () => {
    expect(loadConfig([], {}).factLogEnabled).toBe(true);
    expect(loadConfig([], {}).factLogFile).toBeUndefined();

    const off = loadConfig(['--no-fact-log'], {});
    expect(off.factLogEnabled).toBe(false);

    const on = loadConfig(['--fact-log=C:\\tmp\\x.jsonl'], {});
    expect(on.factLogEnabled).toBe(true);
    expect(on.factLogFile).toBe('C:\\tmp\\x.jsonl');

    // 空格分隔形式
    const on2 = loadConfig(['--fact-log', 'D:\\tmp\\y.jsonl'], {});
    expect(on2.factLogFile).toBe('D:\\tmp\\y.jsonl');
  });

  it('环境变量 STAGE_NO_FACT_LOG / STAGE_FACT_LOG 生效；CLI 优先于环境变量', () => {
    const envOff = loadConfig([], { STAGE_NO_FACT_LOG: '1' });
    expect(envOff.factLogEnabled).toBe(false);

    const envPath = loadConfig([], { STAGE_FACT_LOG: 'E:\\env\\facts.jsonl' });
    expect(envPath.factLogFile).toBe('E:\\env\\facts.jsonl');

    // 环境关了，但显式 --fact-log 给路径 → 以 CLI 为准重新开启
    const cliWins = loadConfig(['--fact-log=F:\\cli\\facts.jsonl'], {
      STAGE_NO_FACT_LOG: '1',
      STAGE_FACT_LOG: 'E:\\env\\facts.jsonl',
    });
    expect(cliWins.factLogEnabled).toBe(true);
    expect(cliWins.factLogFile).toBe('F:\\cli\\facts.jsonl');

    // 先给路径再 --no-fact-log：最后一个开关生效
    const lastWins = loadConfig(['--fact-log=x.jsonl', '--no-fact-log'], {});
    expect(lastWins.factLogEnabled).toBe(false);
  });
});

describe('fact-log 写入与裁剪', () => {
  it('append 后文件是合法 JSONL，每行带 seq/bridgeSessionId 且可回读', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const log = createFactLog({ file, log: silentLogger() });

    appendN(log, 'sess-A', 3);

    const lines = readJsonl(file);
    expect(lines).toHaveLength(3);
    lines.forEach((line, i) => {
      expect(line.seq).toBe(i + 1);
      expect(line.bridgeSessionId).toBe('sess-A');
      expect(line.id).toBe(`f-sess-A-${i + 1}`);
      expect(line.kind).toBe('CLUE_OR_ERROR');
    });
    expect(log.records()).toHaveLength(3);
  });

  it('注入 maxEntries=3 时只保留最近 3 条（裁剪重写，旧 seq 被丢弃）', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const log = createFactLog({ file, log: silentLogger(), maxEntries: 3 });

    appendN(log, 's', 7);

    const lines = readJsonl(file);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.seq)).toEqual([5, 6, 7]);
    expect(log.records().map((r) => r.seq)).toEqual([5, 6, 7]);
  });

  it('默认上限常量为 500；写 502 条后文件恰好 500 行且为最新 500 条', () => {
    expect(DEFAULT_FACT_LOG_MAX_ENTRIES).toBe(500);
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const log = createFactLog({ file, log: silentLogger() }); // 用默认 500

    appendN(log, 's', 502);

    const lines = readJsonl(file);
    expect(lines).toHaveLength(500);
    expect(lines[0].seq).toBe(3);
    expect(lines[499].seq).toBe(502);
  });

  it('多 session 分别记账，maxSeqOf 互不串号', () => {
    const dir = makeTempDir();
    const log = createFactLog({ file: join(dir, 'facts.jsonl'), log: silentLogger() });

    appendN(log, 'A', 2);
    appendN(log, 'B', 5);

    expect(log.maxSeqOf('A')).toBe(2);
    expect(log.maxSeqOf('B')).toBe(5);
    expect(log.maxSeqOf('none')).toBe(0);
    expect(log.sessionSeqs('A')).toEqual([1, 2]);
    expect(log.sessionSeqs('B')).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('fact-log 恢复与容错', () => {
  it('新实例从文件恢复 maxSeq 与 seq 集合（模拟后端重启）', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const first = createFactLog({ file, log: silentLogger() });
    appendN(first, 'sess-restart', 4);

    const second = createFactLog({ file, log: silentLogger() });
    expect(second.maxSeqOf('sess-restart')).toBe(4);
    expect(second.sessionSeqs('sess-restart')).toEqual([1, 2, 3, 4]);

    // 恢复后继续追加，索引正确增长
    second.append({ ...makeFact({ id: 'f-5' }), seq: 5, bridgeSessionId: 'sess-restart' });
    expect(second.maxSeqOf('sess-restart')).toBe(5);
    expect(readJsonl(file)).toHaveLength(5);
  });

  it('损坏 JSON 行 / 缺 seq / 缺 session 的行被跳过，合法行照常恢复', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const good = { ...makeFact({ id: 'good-1' }), seq: 1, bridgeSessionId: 's' };
    const badSeq = { ...makeFact({ id: 'bad-seq' }), seq: 0, bridgeSessionId: 's' };
    const badSession = { ...makeFact({ id: 'bad-session' }), seq: 2, bridgeSessionId: '' };
    writeFileSync(
      file,
      [
        '{ this is not json',
        JSON.stringify(good),
        JSON.stringify(badSeq),
        JSON.stringify(badSession),
        '',
      ].join('\n'),
      'utf8',
    );

    const log = createFactLog({ file, log: silentLogger() });
    expect(log.records()).toHaveLength(1);
    expect(log.records()[0].id).toBe('good-1');
    expect(log.maxSeqOf('s')).toBe(1);
  });

  it('写盘失败（父路径是普通文件）不抛异常，内存状态不被污染', () => {
    const dir = makeTempDir();
    const blocker = join(dir, 'i-am-a-file');
    writeFileSync(blocker, 'x', 'utf8');
    const file = join(blocker, 'facts.jsonl'); // 其父目录是文件 → ENOTDIR

    const log = createFactLog({ file, log: silentLogger() });
    expect(() => appendN(log, 's', 3)).not.toThrow();
    // 写失败时不更新内存索引，避免内存与磁盘不一致
    expect(log.records()).toHaveLength(0);
    expect(log.maxSeqOf('s')).toBe(0);
  });

  it('文件不存在时首次启动不报错且可正常写入', () => {
    const dir = makeTempDir();
    const file = join(dir, 'nested', 'deep', 'facts.jsonl'); // 目录尚不存在
    const log = createFactLog({ file, log: silentLogger() });
    expect(() => appendN(log, 's', 1)).not.toThrow();
    expect(existsSync(file)).toBe(true);
  });
});

describe('fact-log 隐私边界', () => {
  it('每行只含 FactEvent 字段 + seq/bridgeSessionId，不写原始报文/信封/对话内容', () => {
    const dir = makeTempDir();
    const file = join(dir, 'facts.jsonl');
    const log = createFactLog({ file, log: silentLogger() });

    const fact = makeFact({
      id: 'priv-1',
      summary: '测试事实',
      fields: { file: 'a.ts', line: 3, errorType: 'TypeError' },
    });
    log.append({ ...fact, seq: 9, bridgeSessionId: 'sess-priv' });

    const line = readJsonl(file)[0];
    const expectedKeys = [
      ...Object.keys(fact),
      'seq',
      'bridgeSessionId',
    ].sort();
    expect(Object.keys(line).sort()).toEqual(expectedKeys);
    // 不得出现外层信封或原始报文键
    expect(line).not.toHaveProperty('type');
    expect(line).not.toHaveProperty('raw');
    expect(line).not.toHaveProperty('envelope');
    expect(line).not.toHaveProperty('payload');
    // 不包含任何对话/提示词字段（FactEvent 白名单里本来就没有）
    expect(line).not.toHaveProperty('messages');
    expect(line).not.toHaveProperty('prompt');
    expect(line).not.toHaveProperty('conversation');
  });
});
