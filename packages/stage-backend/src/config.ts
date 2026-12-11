/**
 * 后端进程配置：命令行参数 > 环境变量 > 默认值。
 * 本期不做 app-watcher（微信未读哨兵），所以没有对应开关。
 */

import type { LogLevel } from './logger';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 17890;

export interface BackendConfig {
  host: string;
  port: number;
  /** 硬开关：是否启动剪贴板哨兵（运行时还要看 StageSettings.clipboardWatch）。 */
  enableClipboard: boolean;
  /** 硬开关：是否启动窗口/作息哨兵。 */
  enableWindowActivity: boolean;
  /** 启动后自动注入一串假事件，用于无 dsh 时演示整条链路。 */
  demo: boolean;
  logLevel: LogLevel;
  /** 设置文件路径；缺省时由 settings store 决定默认位置。 */
  settingsFile?: string;
  /**
   * 事实日志是否开启（第二轮新增）。默认 true：桥接 FactEvent 落盘到
   * %APPDATA%/dsh-desktop-stage/facts.jsonl，用于断线回填；--no-fact-log 关闭。
   */
  factLogEnabled: boolean;
  /** 事实日志文件路径；缺省时由 fact-log 模块决定默认位置。 */
  factLogFile?: string;
  /** 只打印帮助并退出。 */
  help: boolean;
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

export const HELP_TEXT = `stage-backend — 桌面多 Agent 剧场系统后端

用法: node dist/index.js [选项]

  --port=<n>          本地 WebSocket 端口（默认 ${DEFAULT_PORT}，只监听 ${DEFAULT_HOST}）
  --no-clipboard      不启动剪贴板哨兵
  --no-window         不启动窗口/作息哨兵
  --demo              启动后注入假事件，演示「事实 → 导演 → PLAY_SCRIPT」全链路
  --log-level=<lv>    debug | info | warn | error（默认 info）
  --settings=<path>   指定设置文件（默认 %APPDATA%/dsh-desktop-stage/settings.json）
  --fact-log=<path>   指定桥接事实日志文件（默认 %APPDATA%/dsh-desktop-stage/facts.jsonl）
  --no-fact-log       关闭桥接事实日志落盘（HELLO.capabilities.factLog=false）
  --help              显示本帮助
`;

export function loadConfig(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): BackendConfig {
  const cfg: BackendConfig = {
    host: DEFAULT_HOST,
    port: parsePort(env.STAGE_PORT) ?? DEFAULT_PORT,
    enableClipboard: env.STAGE_NO_CLIPBOARD !== '1',
    enableWindowActivity: env.STAGE_NO_WINDOW !== '1',
    demo: env.STAGE_DEMO === '1',
    logLevel: (LOG_LEVELS as readonly string[]).includes(env.STAGE_LOG_LEVEL ?? '')
      ? (env.STAGE_LOG_LEVEL as LogLevel)
      : 'info',
    // 事实日志默认开启；环境变量 STAGE_NO_FACT_LOG=1 可关闭，STAGE_FACT_LOG 可覆盖路径。
    factLogEnabled: env.STAGE_NO_FACT_LOG !== '1',
    help: false,
  };
  if (env.STAGE_SETTINGS_FILE) cfg.settingsFile = env.STAGE_SETTINGS_FILE;
  if (env.STAGE_FACT_LOG) cfg.factLogFile = env.STAGE_FACT_LOG;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
    const takeValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        i += 1;
        return next;
      }
      return undefined;
    };

    switch (key) {
      case '--port': {
        const p = parsePort(takeValue());
        if (p !== undefined) cfg.port = p;
        break;
      }
      case '--no-clipboard':
        cfg.enableClipboard = false;
        break;
      case '--no-window':
        cfg.enableWindowActivity = false;
        break;
      case '--demo':
        cfg.demo = true;
        break;
      case '--log-level': {
        const lv = takeValue();
        if (lv && (LOG_LEVELS as readonly string[]).includes(lv)) cfg.logLevel = lv as LogLevel;
        break;
      }
      case '--settings': {
        const f = takeValue();
        if (f) cfg.settingsFile = f;
        break;
      }
      case '--fact-log': {
        const f = takeValue();
        if (f) {
          cfg.factLogFile = f;
          cfg.factLogEnabled = true; // 显式给路径即视为开启（即使环境变量关过）
        }
        break;
      }
      case '--no-fact-log':
        cfg.factLogEnabled = false;
        break;
      case '--help':
      case '-h':
        cfg.help = true;
        break;
      default:
        // 未知参数一律忽略，绝不因此启动失败
        break;
    }
  }

  return cfg;
}
