/**
 * 可插拔 LLM 通道（第三轮新增）。
 *
 * 设计取舍（详见报告）：
 * - 单一 LlmClient 接口，底下三个实现，运行时按优先级选择：
 *   1) dsh-gateway：本机 dsh 的 OpenAI 兼容网关，端口运行时发现（重启会变，任何位置都不写死）；
 *   2) env-provider / custom：显式配置的任意 OpenAI 兼容端点（CLI > 环境变量 > settings.json）；
 *   3) template：以上都不可用时的纯模板，零网络调用。
 * - 开源代码不硬编码任何具体模型名：模型解析顺序为
 *   显式 model（CLI/env/settings）→ dsh 配置 agent-default-model（<provider>/<model>）
 *   → /v1/models 第一个「合格」模型 → template。
 * - 安全：api-key 只在内存里使用，绝不打印、不进日志、不进报告、不进测试 fixture；
 *   日志只允许出现「存在 / 长度 / 是否可用」。
 * - 容错：发现/请求任何异常都在本模块内消化，绝不抛到主循环；网关请求失败会重新发现一次，
 *   再失败才降级。
 *
 * 配置优先级（CLI > 环境变量 > settings.json > 默认值）：
 *   --llm-mode / --llm-model / --llm-base-url（临时调试）
 *   DSH_STAGE_LLM_MODE / _BASE_URL / _API_KEY / _API_KEY_FILE / _MODEL / _TIMEOUT_MS / _MAX_TOKENS
 *   settings.json 的 llm 段（%APPDATA%/dsh-desktop-stage/settings.json，与其它设置同文件）
 */

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Logger } from './logger';
import { DEFAULT_LLM_SETTINGS, type LlmMode, type LlmSettings } from './llm-settings';

// ───────────────────────── 常量（只放规则，不放具体模型名） ─────────────────────────

/** 官方账号通道前缀：用户明确要求默认值不得使用它（走用户自己的官方余额）。 */
export const OFFICIAL_ACCOUNT_PREFIX = 'deepseek-account/';

/** 网关发现总预算（含 PowerShell 枚举 + 端口探测），不能拖慢后端启动。 */
export const GATEWAY_DISCOVERY_BUDGET_MS = 3_000;
/** 单个候选端口 /v1/models 探测超时。 */
export const GATEWAY_PROBE_TIMEOUT_MS = 3_000;
/** PowerShell 枚举进程端口的超时。 */
export const GATEWAY_PS_TIMEOUT_MS = 1_500;
/** 单次补全 token 硬上限（任务硬约束 ≤200）。 */
export const LLM_MAX_TOKENS_CAP = 200;

export type LlmKind = 'dsh-gateway' | 'env-provider' | 'custom' | 'template';
export type LlmConfigSource = 'cli' | 'env' | 'settings' | 'default';
export type LlmModelSource = LlmConfigSource | 'dsh-default' | 'first-model' | 'template';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmClient {
  readonly kind: LlmKind;
  readonly mode: LlmMode;
  readonly model: string | null;
  readonly modelName: string | null;
  readonly source: LlmModelSource;
  readonly port: number | null;
  readonly startupLine: string;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  complete(messages: ChatMessage[], opts?: { maxTokens?: number; timeoutMs?: number }): Promise<string>;
}

export class LlmDisabledError extends Error {
  constructor(reason: string) {
    super(`llm disabled: ${reason}`);
    this.name = 'LlmDisabledError';
  }
}

export class LlmTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmTransportError';
  }
}

// ───────────────────────── 静态配置解析（CLI > env > settings > 默认） ─────────────────────────

export interface LlmCliOverrides {
  mode?: LlmMode;
  baseUrl?: string;
  apiKey?: string;
  apiKeyFile?: string;
  model?: string;
  timeoutMs?: number;
  maxTokens?: number;
}

export interface ResolvedLlmConfig {
  mode: LlmMode;
  baseUrl: string;
  apiKey: string;
  apiKeyFile: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
  idle: { enabled: boolean; minIntervalMs: number; maxIntervalMs: number };
  /** 显式 model 来自哪一层；null 表示用户没填，auto 模式才允许读 dsh 默认。 */
  modelSource: LlmConfigSource | null;
  /** 连接参数（mode/baseUrl/key）的最高优先级来源，用于 impl 标签。 */
  connectionSource: LlmConfigSource;
}

const LLM_MODES: readonly LlmMode[] = ['auto', 'custom', 'off'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

interface FieldPick<T> {
  value: T;
  source: LlmConfigSource;
}

/** 按 CLI > env > settings > 默认 取第一个有效值，并记录来源层。 */
function pickField<T>(
  cliVal: T | undefined,
  envVal: string | undefined,
  settingsVal: T | undefined,
  fallback: T,
  parseEnv: (raw: string) => T | undefined,
  valid: (v: T) => boolean,
): FieldPick<T> {
  if (cliVal !== undefined && valid(cliVal)) return { value: cliVal, source: 'cli' };
  if (envVal !== undefined && envVal.trim() !== '') {
    const parsed = parseEnv(envVal);
    if (parsed !== undefined && valid(parsed)) return { value: parsed, source: 'env' };
  }
  if (settingsVal !== undefined && valid(settingsVal)) return { value: settingsVal, source: 'settings' };
  return { value: fallback, source: 'default' };
}

/**
 * 合并三层配置为最终静态配置。settings 允许是部分 llm 段（协议守卫也接受部分字段）。
 */
export function resolveLlmConfig(opts: {
  cli?: LlmCliOverrides;
  env?: NodeJS.ProcessEnv;
  settings?: Partial<LlmSettings> | undefined;
}): ResolvedLlmConfig {
  const env = opts.env ?? process.env;
  const cli = opts.cli ?? {};
  const s = opts.settings ?? {};
  const def = DEFAULT_LLM_SETTINGS;

  const modePick = pickField<LlmMode>(
    cli.mode,
    env.DSH_STAGE_LLM_MODE,
    s.mode,
    def.mode,
    (raw) => (LLM_MODES as readonly string[]).includes(raw.trim()) ? (raw.trim() as LlmMode) : undefined,
    (v) => (LLM_MODES as readonly string[]).includes(v),
  );
  const baseUrlPick = pickField<string>(cli.baseUrl, env.DSH_STAGE_LLM_BASE_URL, s.baseUrl, def.baseUrl, (r) => r.trim(), isNonEmptyString);
  const apiKeyPick = pickField<string>(cli.apiKey, env.DSH_STAGE_LLM_API_KEY, s.apiKey, def.apiKey, (r) => r.trim(), isNonEmptyString);
  const apiKeyFilePick = pickField<string>(cli.apiKeyFile, env.DSH_STAGE_LLM_API_KEY_FILE, s.apiKeyFile, def.apiKeyFile, (r) => r.trim(), isNonEmptyString);
  const modelPick = pickField<string>(cli.model, env.DSH_STAGE_LLM_MODEL, s.model, def.model, (r) => r.trim(), isNonEmptyString);

  const maxTokensRaw = pickField<number>(
    cli.maxTokens,
    env.DSH_STAGE_LLM_MAX_TOKENS,
    s.maxTokens,
    def.maxTokens,
    parsePositiveInt,
    (v) => Number.isFinite(v) && v > 0,
  );
  const timeoutRaw = pickField<number>(
    cli.timeoutMs,
    env.DSH_STAGE_LLM_TIMEOUT_MS,
    s.timeoutMs,
    def.timeoutMs,
    parsePositiveInt,
    (v) => Number.isFinite(v) && v > 0,
  );

  // 空闲节奏：settings.llm.idle 为底，DSH_STAGE_IDLE_* 环境变量覆盖（便于实跑加速）。
  const idleEnabled =
    parseBool(env.DSH_STAGE_IDLE_ENABLED) ??
    (typeof s.idle?.enabled === 'boolean' ? s.idle.enabled : def.idle.enabled);
  const idleMin =
    parsePositiveInt(env.DSH_STAGE_IDLE_MIN_MS) ??
    (typeof s.idle?.minIntervalMs === 'number' && s.idle.minIntervalMs > 0 ? s.idle.minIntervalMs : def.idle.minIntervalMs);
  const idleMax =
    parsePositiveInt(env.DSH_STAGE_IDLE_MAX_MS) ??
    (typeof s.idle?.maxIntervalMs === 'number' && s.idle.maxIntervalMs > 0 ? s.idle.maxIntervalMs : def.idle.maxIntervalMs);
  const idle = {
    enabled: idleEnabled,
    minIntervalMs: Math.min(idleMin, idleMax),
    maxIntervalMs: Math.max(idleMin, idleMax),
  };

  // 连接参数来源：任一字段来自哪一层，就把该层作为连接来源（CLI 优先于 env 优先于 settings）。
  let connectionSource: LlmConfigSource = 'default';
  if (cli.mode !== undefined || cli.baseUrl !== undefined || cli.apiKey !== undefined || cli.apiKeyFile !== undefined) {
    connectionSource = 'cli';
  } else if (
    env.DSH_STAGE_LLM_MODE !== undefined ||
    env.DSH_STAGE_LLM_BASE_URL !== undefined ||
    env.DSH_STAGE_LLM_API_KEY !== undefined ||
    env.DSH_STAGE_LLM_API_KEY_FILE !== undefined
  ) {
    connectionSource = 'env';
  } else if (s.mode !== undefined || s.baseUrl !== undefined || s.apiKey !== undefined || s.apiKeyFile !== undefined) {
    connectionSource = 'settings';
  }

  return {
    mode: modePick.value,
    baseUrl: baseUrlPick.value,
    apiKey: apiKeyPick.value,
    apiKeyFile: apiKeyFilePick.value,
    model: modelPick.value,
    maxTokens: Math.min(LLM_MAX_TOKENS_CAP, Math.max(1, Math.floor(maxTokensRaw.value))),
    timeoutMs: Math.max(1_000, Math.floor(timeoutRaw.value)),
    idle,
    modelSource: modelPick.value ? modelPick.source : null,
    connectionSource,
  };
}

/** 显式端点是否完整可用（baseUrl + model + 密钥或密钥文件）。 */
export function isEndpointComplete(cfg: ResolvedLlmConfig): boolean {
  return (
    isNonEmptyString(cfg.baseUrl) &&
    isNonEmptyString(cfg.model) &&
    (isNonEmptyString(cfg.apiKey) || isNonEmptyString(cfg.apiKeyFile))
  );
}

// ───────────────────────── dsh 配置块解析（只读，绝不写 .dsh） ─────────────────────────

export interface DshDefaultModel {
  provider: string;
  model: string;
  composed: string;
  file: string;
}

/** 去掉 YAML 标量两端引号与行内注释（仅处理简单标量，不引入 YAML 依赖）。 */
function unquoteYamlValue(raw: string): string {
  let v = raw.trim();
  if (v.length >= 2) {
    const first = v[0];
    const last = v[v.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return v.slice(1, -1);
    }
  }
  const hash = v.indexOf(' #');
  if (hash >= 0) v = v.slice(0, hash).trim();
  return v;
}

/**
 * 在 cordis.patch.yml 文本里定位 `- id: agent-default-model` 块，
 * 只在该块内取 provider/model（缩进必须深于块起始的 `- id:`）。
 * 绝不全文件正则抓第一个 `model:`（全文有 16 处，会抓错）。
 * 找不到块返回 null；任何异常由调用方兜底，本函数不抛。
 */
export function parseDshAgentDefaultModel(text: string): { provider?: string; model?: string } | null {
  try {
    const lines = text.split(/\r?\n/);
    let start = -1;
    let dashIndent = -1;
    const blockStart = /^(\s*)-\s+id:\s*agent-default-model\s*(?:#.*)?$/;
    for (let i = 0; i < lines.length; i += 1) {
      const m = blockStart.exec(lines[i]);
      if (m) {
        start = i;
        dashIndent = m[1].length;
        break;
      }
    }
    if (start < 0) return null;

    let provider: string | undefined;
    let model: string | undefined;
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === '') continue;
      const indentMatch = /^(\s*)\S/.exec(line);
      const indent = indentMatch ? indentMatch[1].length : 0;
      // 遇到与块起始同级或更浅的非空行（兄弟列表项 / 新顶层键）→ 块结束。
      if (indent <= dashIndent) break;
      if (provider === undefined) {
        const pm = /^\s+provider:\s*(.+?)\s*$/.exec(line);
        if (pm) provider = unquoteYamlValue(pm[1]);
      }
      if (model === undefined) {
        const mm = /^\s+model:\s*(.+?)\s*$/.exec(line);
        if (mm) model = unquoteYamlValue(mm[1]);
      }
    }
    if (!model) return null;
    return { provider: provider || undefined, model };
  } catch {
    return null;
  }
}

/** 扫描 ~/.dsh/profiles 下各 profile 目录里的 cordis.patch.yml，取 mtime 最新的一份；没有则 null。 */
export function findLatestDshPatch(dshHome: string): string | null {
  const profilesDir = path.join(dshHome, 'profiles');
  let entries: string[];
  try {
    entries = readdirSync(profilesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return null;
  }
  let best: { file: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    const file = path.join(profilesDir, name, 'cordis.patch.yml');
    try {
      const st = statSync(file);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: st.mtimeMs };
    } catch {
      // 单个 profile 读不到就跳过，继续找其它的。
    }
  }
  return best?.file ?? null;
}

/** 读 dsh 配置里的默认模型并拼成 <provider>/<model>；任何失败返回 { error }，绝不抛。 */
export function readDshDefaultModel(dshHome: string): { composed: string; file: string } | { error: string } {
  const file = findLatestDshPatch(dshHome);
  if (!file) return { error: 'no-profile-config' };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { error: 'config-unreadable' };
  }
  const parsed = parseDshAgentDefaultModel(text);
  if (!parsed || !parsed.model) return { error: 'no-agent-default-model-block' };
  const composed = parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model;
  return { composed, file };
}

/** 官方账号通道判定（精确前缀 deepseek-account/，不会误伤 deepseek-account-vision/）。 */
export function isOfficialAccountId(id: string): boolean {
  return id.startsWith(OFFICIAL_ACCOUNT_PREFIX);
}

export interface GatewayModelInfo {
  id: string;
  name?: string;
}

export interface SelectedModel {
  id: string;
  name?: string;
  source: LlmModelSource;
}

/**
 * 网关模型选择（纯函数，便于单测）：
 * 1) 显式 model（CLI/env/settings）最高优先，用户填了就用，不被 dsh 默认覆盖；
 * 2) dsh agent-default-model 拼出的 id，必须在 /v1/models 清单内，且不得是官方账号通道；
 * 3) 清单里第一个非官方账号模型；
 * 4) 都没有 → null（调用方降级 template）。
 * 注意：本函数不硬编码任何具体模型名，example-pool 之类只允许出现在测试样本里。
 */
export function selectGatewayModel(
  models: readonly GatewayModelInfo[],
  opts: { explicitModel?: string; explicitSource?: LlmConfigSource; dshModel?: string },
): SelectedModel | null {
  const byId = new Map(models.map((m) => [m.id, m]));
  const nameOf = (id: string): string | undefined => byId.get(id)?.name;

  const explicit = (opts.explicitModel ?? '').trim();
  if (explicit) {
    return { id: explicit, name: nameOf(explicit), source: opts.explicitSource ?? 'env' };
  }

  const dsh = (opts.dshModel ?? '').trim();
  if (dsh && !isOfficialAccountId(dsh) && byId.has(dsh)) {
    return { id: dsh, name: nameOf(dsh), source: 'dsh-default' };
  }

  const firstEligible = models.find((m) => !isOfficialAccountId(m.id));
  if (firstEligible) {
    return { id: firstEligible.id, name: firstEligible.name, source: 'first-model' };
  }
  return null;
}

// ───────────────────────── dsh 网关运行时发现 ─────────────────────────

export interface GatewayDiscoveryResult {
  ok: boolean;
  reason: string;
  port: number | null;
  baseUrl: string | null;
  apiKey: string | null;
  models: GatewayModelInfo[];
  model: string | null;
  modelName: string | null;
  modelSource: LlmModelSource | null;
  keyPresent: boolean;
  keyLength: number;
  candidatePorts: number[];
  dshModel: string | null;
}

export interface GatewayDiscoveryOptions {
  config: ResolvedLlmConfig;
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  /** 测试注入：枚举 dsh 监听端口（默认跑 PowerShell）。 */
  listPorts?: () => Promise<number[]>;
  /** 测试注入：读取 api-key（默认读 ~/.dsh/openai-gateway/api-key）。 */
  readKey?: () => string | null;
  /** 测试注入：fetch。 */
  fetchImpl?: typeof fetch;
  now?: () => number;
  overallBudgetMs?: number;
  probeTimeoutMs?: number;
  psTimeoutMs?: number;
  dshHome?: string;
}

function failDiscovery(
  reason: string,
  extra: Partial<GatewayDiscoveryResult> = {},
): GatewayDiscoveryResult {
  return {
    ok: false,
    reason,
    port: null,
    baseUrl: null,
    apiKey: null,
    models: [],
    model: null,
    modelName: null,
    modelSource: null,
    keyPresent: false,
    keyLength: 0,
    candidatePorts: [],
    dshModel: null,
    ...extra,
  };
}

/**
 * Windows 下枚举「DeepSeek Harness」进程的 loopback 监听端口。
 * 只认 127.0.0.1 / ::1，避免碰到 192.168.x.x 这类局域网地址；非 Windows 直接空集合。
 * 任何失败都返回 []，绝不抛。
 */
function runPowerShellListeningPorts(timeoutMs: number): Promise<number[]> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve([]);
      return;
    }
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$pids = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)",
      "if ($pids.Count -eq 0) { Write-Output '[]'; exit }",
      "$conns = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $pids -contains $_.OwningProcess -and ($_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1') }",
      "$ports = @($conns | Select-Object -ExpandProperty LocalPort -Unique | Sort-Object)",
      "if ($ports.Count -eq 0) { Write-Output '[]' } else { ($ports | ConvertTo-Json -Compress) }",
    ].join('; ');

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        script,
      ], { windowsHide: true });
    } catch {
      resolve([]);
      return;
    }

    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 忽略
      }
      resolve([]);
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const text = out.trim();
        if (!text) {
          resolve([]);
          return;
        }
        const parsed: unknown = JSON.parse(text);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        const ports = arr
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
        resolve(Array.from(new Set(ports)));
      } catch {
        resolve([]);
      }
    });
  });
}

function readKeyFileSafe(file: string): string | null {
  try {
    const text = readFileSync(file, 'utf8').trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/**
 * 发现 dsh 网关：读 key → 枚举端口 → 逐个 GET /v1/models → 选模型。
 * 全程总预算 ≤ overallBudgetMs（默认 3s），任何一步失败都返回 ok:false + reason，不抛。
 */
export async function discoverGateway(opts: GatewayDiscoveryOptions): Promise<GatewayDiscoveryResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const budget = opts.overallBudgetMs ?? GATEWAY_DISCOVERY_BUDGET_MS;
  const probeTimeout = opts.probeTimeoutMs ?? GATEWAY_PROBE_TIMEOUT_MS;
  const psTimeout = opts.psTimeoutMs ?? GATEWAY_PS_TIMEOUT_MS;
  const dshHome = opts.dshHome ?? (env.DSH_HOME?.trim() || path.join(homedir(), '.dsh'));
  const keyPath = path.join(dshHome, 'openai-gateway', 'api-key');
  const started = now();
  const remaining = (): number => Math.max(0, budget - (now() - started));

  // 1) api-key：只读、只报长度，绝不回传日志。
  const key = opts.readKey ? opts.readKey() : readKeyFileSafe(keyPath);
  const keyPresent = key !== null;
  const keyLength = key ? Array.from(key).length : 0;
  if (!keyPresent) {
    return failDiscovery('no-key', { keyPresent: false, keyLength: 0 });
  }

  // 2) 候选端口：DSH_STAGE_GATEWAY_PORTS 覆盖优先（空串=强制空集合，用于降级演示/测试）；
  //    否则 Windows 枚举 dsh 进程的 loopback 监听端口。
  let ports: number[] = [];
  const override = env.DSH_STAGE_GATEWAY_PORTS;
  if (override !== undefined) {
    ports = override
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  } else if (process.platform === 'win32') {
    const listPorts = opts.listPorts ?? (() => runPowerShellListeningPorts(Math.min(psTimeout, remaining() || psTimeout)));
    try {
      ports = await listPorts();
    } catch {
      ports = [];
    }
  }
  if (ports.length === 0) {
    return failDiscovery('no-gateway-port', { keyPresent, keyLength, candidatePorts: [] });
  }

  // 3) 逐个探测 /v1/models：200 且 object==='list' 且 data 非空才算命中。
  const fetchImpl = opts.fetchImpl ?? fetch;
  let hit: { port: number; models: GatewayModelInfo[] } | null = null;
  for (const port of ports) {
    if (remaining() <= 0) break;
    const ms = Math.min(probeTimeout, remaining());
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/v1/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(ms),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { object?: unknown; data?: unknown };
      if (json.object !== 'list' || !Array.isArray(json.data) || json.data.length === 0) continue;
      const models: GatewayModelInfo[] = json.data
        .map((m) => {
          const rec = m as { id?: unknown; name?: unknown };
          return { id: String(rec.id ?? ''), name: typeof rec.name === 'string' ? rec.name : undefined };
        })
        .filter((m) => m.id.length > 0);
      if (models.length === 0) continue;
      hit = { port, models };
      break;
    } catch {
      // 该端口不通（拒绝/超时/非 JSON），继续试下一个候选。
    }
  }
  if (!hit) {
    return failDiscovery('no-gateway-models', { keyPresent, keyLength, candidatePorts: ports });
  }

  // 4) 模型选择：显式 model 优先；否则读 dsh agent-default-model；再否则第一个合格模型。
  let dshModel: string | null = null;
  if (!opts.config.model) {
    const dsh = readDshDefaultModel(dshHome);
    if ('composed' in dsh) dshModel = dsh.composed;
  }
  const selected = selectGatewayModel(hit.models, {
    explicitModel: opts.config.model || undefined,
    explicitSource: opts.config.modelSource ?? undefined,
    dshModel: dshModel ?? undefined,
  });
  if (!selected) {
    return failDiscovery('no-usable-model', {
      keyPresent,
      keyLength,
      candidatePorts: ports,
      port: hit.port,
      models: hit.models,
      apiKey: key,
    });
  }

  return {
    ok: true,
    reason: 'gateway-ok',
    port: hit.port,
    baseUrl: `http://127.0.0.1:${hit.port}/v1`,
    apiKey: key,
    models: hit.models,
    model: selected.id,
    modelName: selected.name ?? null,
    modelSource: selected.source,
    keyPresent,
    keyLength,
    candidatePorts: ports,
    dshModel,
  };
}

// ───────────────────────── HTTP 通道与路由 ─────────────────────────

/** 把 baseUrl 规整成 chat/completions 完整端点（兼容带不带 /v1、带不带后缀）。 */
export function normalizeChatEndpoint(baseUrl: string): string {
  let b = baseUrl.trim().replace(/\/+$/, '');
  if (b.endsWith('/chat/completions')) return b;
  return `${b}/chat/completions`;
}

function resolveApiKey(cfg: ResolvedLlmConfig, readFile?: (f: string) => string | null): string {
  if (isNonEmptyString(cfg.apiKeyFile)) {
    const reader = readFile ?? readKeyFileSafe;
    const fromFile = reader(cfg.apiKeyFile);
    if (fromFile) return fromFile;
  }
  return cfg.apiKey;
}

export function buildStartupLine(p: {
  mode: LlmMode;
  impl: LlmKind;
  port: number | null;
  model: string | null;
  modelName?: string | null;
  source: LlmModelSource;
  reason: string;
}): string {
  const model = p.model ? p.model : '-';
  const name = p.modelName ? `(name=${p.modelName})` : '(name=)';
  const port = p.port ?? '-';
  return `llm=mode=${p.mode} impl=${p.impl} port=${port} model=${model}${name} source=${p.source} reason=${p.reason}`;
}

interface HttpClientInit {
  kind: LlmKind;
  mode: LlmMode;
  baseUrl: string;
  apiKey: string;
  model: string;
  modelName?: string | null;
  source: LlmModelSource;
  port?: number | null;
  maxTokens: number;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

function createHttpLlmClient(init: HttpClientInit): LlmClient {
  const endpoint = normalizeChatEndpoint(init.baseUrl);
  const fetchImpl = init.fetchImpl ?? fetch;
  const startupLine = buildStartupLine({
    mode: init.mode,
    impl: init.kind,
    port: init.port ?? null,
    model: init.model,
    modelName: init.modelName ?? null,
    source: init.source,
    reason: `${init.kind}-ok`,
  });

  const client: LlmClient = {
    kind: init.kind,
    mode: init.mode,
    model: init.model,
    modelName: init.modelName ?? null,
    source: init.source,
    port: init.port ?? null,
    startupLine,
    maxTokens: init.maxTokens,
    timeoutMs: init.timeoutMs,
    async complete(messages, opts) {
      const maxTokens = Math.min(LLM_MAX_TOKENS_CAP, Math.max(1, opts?.maxTokens ?? init.maxTokens));
      const timeoutMs = opts?.timeoutMs ?? init.timeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(init.apiKey ? { Authorization: `Bearer ${init.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: init.model,
            messages,
            temperature: 0.8,
            max_tokens: maxTokens,
            stream: false,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new LlmTransportError(`chat/completions HTTP ${res.status}`);
        }
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
        const content = json?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || content.trim().length === 0) {
          throw new LlmTransportError('chat/completions 返回缺少 choices[0].message.content');
        }
        return content;
      } catch (err) {
        if (err instanceof LlmTransportError) throw err;
        throw new LlmTransportError(err instanceof Error ? err.message : String(err));
      } finally {
        clearTimeout(timer);
      }
    },
  };
  return client;
}

function makeTemplateClient(cfg: ResolvedLlmConfig, reason: string): LlmClient {
  const startupLine = buildStartupLine({
    mode: cfg.mode,
    impl: 'template',
    port: null,
    model: null,
    source: 'template',
    reason,
  });
  return {
    kind: 'template',
    mode: cfg.mode,
    model: null,
    modelName: null,
    source: 'template',
    port: null,
    startupLine,
    maxTokens: cfg.maxTokens,
    timeoutMs: cfg.timeoutMs,
    async complete() {
      throw new LlmDisabledError(reason);
    },
  };
}

export interface LlmRouter {
  /** 启动选择完成后 resolve 为初始客户端（永不 reject，发现失败也降级 template）。 */
  readonly ready: Promise<LlmClient>;
  /** 最近一次实际使用的客户端（网关故障切换后会变）。 */
  current(): LlmClient | null;
  complete(messages: ChatMessage[], opts?: { maxTokens?: number; timeoutMs?: number }): Promise<string>;
  /** 启动日志行；ready 前返回 discovering 占位行。 */
  startupLine(): string;
}

export interface CreateRouterOptions {
  config: ResolvedLlmConfig;
  log?: Logger;
  /** 网关发现依赖注入（测试用）。 */
  gateway?: Omit<GatewayDiscoveryOptions, 'config'>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * 创建可插拔路由：
 * - off → template；
 * - custom → 只用显式端点，完全不碰 dsh（不读 .dsh、不枚举进程）；
 * - auto → dsh-gateway 优先，失败再用显式端点，最后 template。
 * 网关请求失败时重新发现一次，再失败才降级；任何异常都不抛出到主循环。
 */
export function createLlmRouter(opts: CreateRouterOptions): LlmRouter {
  const cfg = opts.config;
  const log = opts.log;
  const gatewayDeps = opts.gateway ?? {};
  const fetchImpl = opts.fetchImpl ?? gatewayDeps.fetchImpl ?? fetch;
  const explicitComplete = isEndpointComplete(cfg);
  const endpointKind: LlmKind = cfg.connectionSource === 'env' ? 'env-provider' : 'custom';

  let current: LlmClient | null = null;
  let lastLine = buildStartupLine({
    mode: cfg.mode,
    impl: 'template',
    port: null,
    model: null,
    source: 'template',
    reason: 'discovering',
  });

  function makeEndpointClient(source: LlmModelSource): LlmClient {
    return createHttpLlmClient({
      kind: endpointKind,
      mode: cfg.mode,
      baseUrl: cfg.baseUrl,
      // 显式端点的 apiKeyFile 始终走通用只读文件读取；不复用网关专用的无参 readKey 注入。
      apiKey: resolveApiKey(cfg),
      model: cfg.model,
      source,
      maxTokens: cfg.maxTokens,
      timeoutMs: cfg.timeoutMs,
      fetchImpl,
    });
  }

  async function select(): Promise<LlmClient> {
    try {
      if (cfg.mode === 'off') {
        return makeTemplateClient(cfg, 'mode-off');
      }

      if (cfg.mode === 'custom') {
        // 硬约束：custom 完全不触发 dsh 发现（不读 .dsh、不枚举 DeepSeek Harness 进程）。
        if (!explicitComplete) return makeTemplateClient(cfg, 'custom-incomplete');
        return makeEndpointClient(cfg.modelSource ?? cfg.connectionSource);
      }

      // auto：先尝试 dsh-gateway（运行时发现，总预算 ≤3s）。
      const disc = await discoverGateway({ ...gatewayDeps, config: cfg, fetchImpl, now: opts.now });
      if (disc.ok && disc.model && disc.baseUrl && disc.apiKey) {
        return createHttpLlmClient({
          kind: 'dsh-gateway',
          mode: cfg.mode,
          baseUrl: disc.baseUrl,
          apiKey: disc.apiKey,
          model: disc.model,
          modelName: disc.modelName,
          source: disc.modelSource ?? 'first-model',
          port: disc.port,
          maxTokens: cfg.maxTokens,
          timeoutMs: cfg.timeoutMs,
          fetchImpl,
        });
      }

      // 网关不可用：若用户配了显式端点则用它，否则纯模板。
      if (explicitComplete) {
        log?.info?.(`dsh-gateway 不可用（${disc.reason}），改用显式端点 ${endpointKind}`);
        return makeEndpointClient(cfg.modelSource ?? cfg.connectionSource);
      }
      return makeTemplateClient(cfg, disc.reason);
    } catch (err) {
      // 兜底：选择阶段任何意外都降级模板，绝不阻塞启动。
      log?.warn?.('LLM 通道选择异常，降级模板', { error: err instanceof Error ? err.message : String(err) });
      return makeTemplateClient(cfg, 'select-error');
    }
  }

  const ready: Promise<LlmClient> = select().then((client) => {
    current = client;
    lastLine = client.startupLine;
    return client;
  });
  // 双保险：ready 永不 reject。
  ready.catch(() => {
    const t = makeTemplateClient(cfg, 'select-error');
    current = t;
    lastLine = t.startupLine;
  });

  async function complete(messages: ChatMessage[], callOpts?: { maxTokens?: number; timeoutMs?: number }): Promise<string> {
    const client = current ?? (await ready);
    if (client.kind === 'template') throw new LlmDisabledError(client.startupLine);
    try {
      return await client.complete(messages, callOpts);
    } catch (err) {
      // 仅网关通道做一次「重新发现 + 重试」；其它通道直接抛给生成器回退模板。
      if (client.kind !== 'dsh-gateway') throw err;
      log?.warn?.('dsh-gateway 请求失败，重新发现一次后重试', {
        error: err instanceof Error ? err.message : String(err),
      });
      const disc = await discoverGateway({ ...gatewayDeps, config: cfg, fetchImpl, now: opts.now });
      if (disc.ok && disc.model && disc.baseUrl && disc.apiKey) {
        const retry = createHttpLlmClient({
          kind: 'dsh-gateway',
          mode: cfg.mode,
          baseUrl: disc.baseUrl,
          apiKey: disc.apiKey,
          model: disc.model,
          modelName: disc.modelName,
          source: disc.modelSource ?? 'first-model',
          port: disc.port,
          maxTokens: cfg.maxTokens,
          timeoutMs: cfg.timeoutMs,
          fetchImpl,
        });
        current = retry;
        lastLine = retry.startupLine;
        return retry.complete(messages, callOpts);
      }
      if (explicitComplete) {
        const fallback = makeEndpointClient(cfg.modelSource ?? cfg.connectionSource);
        current = fallback;
        lastLine = fallback.startupLine;
        return fallback.complete(messages, callOpts);
      }
      const t = makeTemplateClient(cfg, disc.reason);
      current = t;
      lastLine = t.startupLine;
      throw err;
    }
  }

  return {
    ready,
    current: () => current,
    complete,
    startupLine: () => lastLine,
  };
}
