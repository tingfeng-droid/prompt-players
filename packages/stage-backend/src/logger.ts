/**
 * 极简日志。永远不抛异常（后端不允许因为打日志而崩）。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
  child(scope: string): Logger;
}

function write(level: LogLevel, scope: string, msg: string, meta?: unknown): void {
  const stamp = new Date().toISOString();
  const head = `[${stamp}] [${level.toUpperCase()}] [${scope}] ${msg}`;
  const sink = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  try {
    if (meta === undefined) {
      sink.write(`${head}\n`);
    } else {
      let tail: string;
      try {
        tail = JSON.stringify(meta);
      } catch {
        tail = String(meta);
      }
      sink.write(`${head} ${tail}\n`);
    }
  } catch {
    // 忽略：stdout/stderr 不可用时也不能崩
  }
}

export function createLogger(level: LogLevel = 'info', scope = 'stage-backend'): Logger {
  const threshold = ORDER[level] ?? ORDER.info;
  const make = (sc: string): Logger => ({
    debug: (m, meta) => { if (threshold <= ORDER.debug) write('debug', sc, m, meta); },
    info: (m, meta) => { if (threshold <= ORDER.info) write('info', sc, m, meta); },
    warn: (m, meta) => { if (threshold <= ORDER.warn) write('warn', sc, m, meta); },
    error: (m, meta) => { if (threshold <= ORDER.error) write('error', sc, m, meta); },
    child: (sub: string) => make(`${sc}:${sub}`),
  });
  return make(scope);
}
