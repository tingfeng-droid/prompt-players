/**
 * 后端私有的 LLM 配置段（第三轮）。
 *
 * 跨包契约回退说明：StageSettings（@dsh-stage/protocol）只能有原来 5 个字段，
 * 不能把 llm 段加进去（stage-overlay 的托盘模型按恰好 5 键断言）。
 * 因此 llm 段由 stage-backend 自己管理：
 * - 仍写在同一个 settings.json 顶层（键名 `llm`），但不并进 StageSettings；
 * - 主设置写入时做「读回原 JSON 合并」，避免 setClipboardWatch 等把 llm 键冲掉；
 * - 读取时用本模块的 isLlmSettings 单独校验，不合法就降级默认并记 warn，
 *   绝不让整份 StageSettings 被判非法（协议守卫对未知顶层键本来就宽容）。
 *
 * 安全：apiKey 只在内存使用，不打印、不进日志、不进报告、不进测试 fixture。
 */

export type LlmMode = 'auto' | 'custom' | 'off';

export interface LlmIdleSettings {
  enabled: boolean;
  minIntervalMs: number;
  maxIntervalMs: number;
}

/** 归一化后的完整 llm 段（磁盘/线上允许只写部分字段，由 normalizeLlmSettings 补默认）。 */
export interface LlmSettings {
  mode: LlmMode;
  baseUrl: string;
  apiKey: string;
  /** 优先于 apiKey：从只读文件读取密钥（与 dsh 网关同样做法）。 */
  apiKeyFile: string;
  /** 显式模型名；留空时 auto 模式才去读 dsh agent-default-model 与 /v1/models。 */
  model: string;
  /** 单次补全上限（硬约束 ≤200）。 */
  maxTokens: number;
  /** 单次请求超时（毫秒）。 */
  timeoutMs: number;
  idle: LlmIdleSettings;
}

export const DEFAULT_LLM_SETTINGS: Readonly<LlmSettings> = Object.freeze({
  mode: 'auto',
  baseUrl: '',
  apiKey: '',
  apiKeyFile: '',
  model: '',
  maxTokens: 200,
  timeoutMs: 20_000,
  idle: Object.freeze({ enabled: true, minIntervalMs: 30_000, maxIntervalMs: 60_000 }),
});

const LLM_MODES: readonly LlmMode[] = ['auto', 'custom', 'off'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFinitePositive(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * 宽松校验：只检查「出现了的字段」，允许部分 llm 段（后端补默认）。
 * 非法字段（坏枚举/错类型/非正数）返回 false，调用方据此降级并 warn。
 */
export function isLlmSettings(v: unknown): v is Partial<LlmSettings> {
  if (!isRecord(v)) return false;
  if (v.mode !== undefined && !(typeof v.mode === 'string' && (LLM_MODES as readonly string[]).includes(v.mode))) {
    return false;
  }
  for (const key of ['baseUrl', 'apiKey', 'apiKeyFile', 'model'] as const) {
    if (v[key] !== undefined && typeof v[key] !== 'string') return false;
  }
  if (v.maxTokens !== undefined && !isFinitePositive(v.maxTokens)) return false;
  if (v.timeoutMs !== undefined && !isFinitePositive(v.timeoutMs)) return false;
  if (v.idle !== undefined) {
    if (!isRecord(v.idle)) return false;
    if (v.idle.enabled !== undefined && typeof v.idle.enabled !== 'boolean') return false;
    if (v.idle.minIntervalMs !== undefined && !isFinitePositive(v.idle.minIntervalMs)) return false;
    if (v.idle.maxIntervalMs !== undefined && !isFinitePositive(v.idle.maxIntervalMs)) return false;
  }
  return true;
}

/** 把任意原始值归一化成完整 LlmSettings；任何坏字段都回退默认，绝不抛。 */
export function normalizeLlmSettings(raw: unknown): LlmSettings {
  const d = DEFAULT_LLM_SETTINGS;
  if (!isRecord(raw) || !isLlmSettings(raw)) {
    return {
      ...d,
      idle: { ...d.idle },
    };
  }
  const mode: LlmMode =
    typeof raw.mode === 'string' && (LLM_MODES as readonly string[]).includes(raw.mode) ? (raw.mode as LlmMode) : d.mode;
  const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
  const maxTokens = isFinitePositive(raw.maxTokens)
    ? Math.min(200, Math.max(1, Math.floor(raw.maxTokens)))
    : d.maxTokens;
  const timeoutMs = isFinitePositive(raw.timeoutMs)
    ? Math.min(120_000, Math.max(1_000, Math.floor(raw.timeoutMs)))
    : d.timeoutMs;

  const idleRaw: Record<string, unknown> = isRecord(raw.idle) ? raw.idle : {};
  const min = isFinitePositive(idleRaw.minIntervalMs) ? Math.floor(idleRaw.minIntervalMs) : d.idle.minIntervalMs;
  const max = isFinitePositive(idleRaw.maxIntervalMs) ? Math.floor(idleRaw.maxIntervalMs) : d.idle.maxIntervalMs;
  const idle: LlmIdleSettings = {
    enabled: typeof idleRaw.enabled === 'boolean' ? idleRaw.enabled : d.idle.enabled,
    minIntervalMs: Math.min(min, max),
    maxIntervalMs: Math.max(min, max),
  };

  return {
    mode,
    baseUrl: str(raw.baseUrl, d.baseUrl),
    apiKey: str(raw.apiKey, d.apiKey),
    apiKeyFile: str(raw.apiKeyFile, d.apiKeyFile),
    model: str(raw.model, d.model),
    maxTokens,
    timeoutMs,
    idle,
  };
}
