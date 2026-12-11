/**
 * 常驻 PowerShell 子进程 JSON 行流（仅 Windows 本机 Win32 读取用）。
 *
 * 契约 5.6 允许用常驻 PowerShell 子进程做 Win32 读取，禁止引入需要编译的原生 npm 依赖。
 * 设计：
 * - 用 -EncodedCommand（UTF-16LE Base64）传脚本，彻底避开命令行引号转义问题；
 * - 子进程每轮输出一行压缩 JSON，Node 侧按行解析；
 * - 子进程起不来 / 提前退出只记日志并标记死亡，调用方据此降级为「该传感器缺席」，
 *   绝不允许把异常抛进传感器轮询或进程主循环；
 * - stop() 幂等，杀掉子进程，不留孤儿。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import type { Logger } from '../logger';

export interface PsJsonStream {
  /** 子进程是否仍存活（spawn 成功且未退出）。 */
  readonly alive: boolean;
  /** 杀掉子进程并停止读取；幂等。 */
  stop(): void;
}

export interface StartPsJsonStreamOptions {
  /** PowerShell 脚本：每轮向 stdout 输出一行 JSON（ConvertTo-Json -Compress）。 */
  script: string;
  /** 日志里的传感器标签，如 clipboard / window-probe。 */
  label: string;
  log: Logger;
  /** 每解析出一个 JSON 对象回调一次。 */
  onLine: (value: unknown) => void;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 启动常驻 PowerShell JSON 行流。本函数自身不抛错（spawn 同步异常也被吞掉并降级）。
 */
export function startPowerShellJsonStream(options: StartPsJsonStreamOptions): PsJsonStream {
  const { script, label, log, onLine } = options;
  let child: ChildProcess | null = null;
  let stopped = false;
  let alive = false;
  let buffer = '';

  const markDead = (reason: string): void => {
    if (!alive) return;
    alive = false;
    log.warn(`PowerShell 读取子进程已退出（${label}），该传感器降级为缺席`, { reason });
  };

  try {
    // -EncodedCommand 要求 UTF-16LE Base64，避免复杂脚本的引号/换行转义。
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    log.warn(`PowerShell 读取子进程启动失败（${label}），该传感器降级为缺席`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return { alive: false, stop() { /* 无进程可停 */ } };
  }

  alive = true;

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
      if (!line) continue;
      try {
        onLine(JSON.parse(line) as unknown);
      } catch {
        // 首次模块准备的 CLIXML 进度噪声等非 JSON 行直接忽略，不影响后续行。
        log.debug(`忽略无法解析的 PowerShell 输出行（${label}）`, { line: line.slice(0, 200) });
      }
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    const text = String(chunk).trim();
    if (text) log.debug(`PowerShell stderr（${label}）`, { text: text.slice(0, 300) });
  });

  child.on('error', (err) => {
    markDead(err.message);
  });

  child.on('exit', (code, signal) => {
    if (stopped) return;
    markDead(`code=${code ?? 'null'} signal=${signal ?? 'null'}`);
  });

  return {
    get alive() {
      return alive;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        child?.kill();
      } catch {
        // 杀进程失败也不能让 stop 抛错。
      }
      child = null;
    },
  };
}
