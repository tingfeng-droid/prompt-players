/**
 * 后端进程配置：命令行参数 > 环境变量 > 默认值。
 * 本期不做 app-watcher（微信未读哨兵），所以没有对应开关。
 */

import type { LogLevel } from './logger';
import type { LlmCliOverrides } from './llm-client';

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
  /**
   * 演示注入器是否循环（`--demo-loop`）。
   *
   * 默认一轮 8 条事实打完就停，之后舞台上没剧本、气泡不显示，
   * 真机验收拿不到"气泡正在显示"的数据。循环起来才能持续验。
   */
  demoLoop: boolean;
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
  /** 第三轮：LLM 命令行覆盖（优先级最高，仅临时调试用）。 */
  llm: LlmCliOverrides;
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
  --demo-loop         演示事实循环注入（真机验收用；默认一轮打完就停）
  --log-level=<lv>    debug | info | warn | error（默认 info）
  --settings=<path>   指定设置文件（默认 %APPDATA%/dsh-desktop-stage/settings.json）
  --fact-log=<path>   指定桥接事实日志文件（默认 %APPDATA%/dsh-desktop-stage/facts.jsonl）
  --no-fact-log       关闭桥接事实日志落盘（HELLO.capabilities.factLog=false）
  --llm-mode=<m>      空闲自演 LLM 模式：auto（默认，自动发现 dsh 网关）| custom（只用显式端点）| off（纯模板）
  --llm-base-url=<u>  显式 OpenAI 兼容端点，如 http://127.0.0.1:18099/v1（custom 模式必需）
  --llm-model=<id>    显式模型名；留空时 auto 模式才读 dsh agent-default-model / /v1/models
  --llm-api-key=<k>   显式密钥（不推荐命令行传，优先用 --llm-api-key-file 或 settings.llm.apiKeyFile）
  --llm-api-key-file=<p>  从只读文件读取密钥（与 dsh 网关同样做法）
  --llm-timeout-ms=<n>    单次补全超时（默认 20000）
  --llm-max-tokens=<n>    单次补全上限（硬上限 200，默认 200）
  --help              显示本帮助

LLM 配置优先级：命令行 > 环境变量（DSH_STAGE_LLM_*）> settings.json 的 llm 段 > 默认值。
auto 模式模型解析：显式 model → dsh 配置 agent-default-model（<provider>/<model>）→ /v1/models 第一个合格模型 → 纯模板。
custom 模式完全不碰 dsh（不读 .dsh、不枚举 DeepSeek Harness 进程），没装 dsh 的机器也能用。
`;

export function loadConfig(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): BackendConfig {
  const cfg: BackendConfig = {
    host: DEFAULT_HOST,
    port: parsePort(env.STAGE_PORT) ?? DEFAULT_PORT,
    enableClipboard: env.STAGE_NO_CLIPBOARD !== '1',
    enableWindowActivity: env.STAGE_NO_WINDOW !== '1',
    demo: env.STAGE_DEMO === '1',
    demoLoop: env.STAGE_DEMO_LOOP === '1',
    logLevel: (LOG_LEVELS as readonly string[]).includes(env.STAGE_LOG_LEVEL ?? '')
      ? (env.STAGE_LOG_LEVEL as LogLevel)
      : 'info',
    // 事实日志默认开启；环境变量 STAGE_NO_FACT_LOG=1 可关闭，STAGE_FACT_LOG 可覆盖路径。
    factLogEnabled: env.STAGE_NO_FACT_LOG !== '1',
    help: false,
    // LLM 命令行覆盖默认空对象；真正合并在 resolveLlmConfig 里完成。
    llm: {},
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
      case '--demo-loop':
        // 循环注入演示事实（真机验收用：默认一轮打完就停，量不到"气泡正在显示"的状态）。
        cfg.demo = true;
        cfg.demoLoop = true;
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
      case '--llm-mode': {
        const m = takeValue();
        if (m === 'auto' || m === 'custom' || m === 'off') cfg.llm.mode = m;
        break;
      }
      case '--llm-base-url': {
        const v = takeValue();
        if (v) cfg.llm.baseUrl = v;
        break;
      }
      case '--llm-model': {
        const v = takeValue();
        if (v) cfg.llm.model = v;
        break;
      }
      case '--llm-api-key': {
        const v = takeValue();
        if (v) cfg.llm.apiKey = v;
        break;
      }
      case '--llm-api-key-file': {
        const v = takeValue();
        if (v) cfg.llm.apiKeyFile = v;
        break;
      }
      case '--llm-timeout-ms': {
        const n = Number(takeValue());
        if (Number.isFinite(n) && n > 0) cfg.llm.timeoutMs = Math.floor(n);
        break;
      }
      case '--llm-max-tokens': {
        const n = Number(takeValue());
        if (Number.isFinite(n) && n > 0) cfg.llm.maxTokens = Math.floor(n);
        break;
      }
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
