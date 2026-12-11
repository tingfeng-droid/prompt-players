/**
 * 出站字段白名单与隐私边界（第二轮契约 ROUND2-CONTRACT §3 任务二+三）。
 *
 * 设计要点：
 * 1. 插件运行时**不 import @dsh-stage/protocol**（保持「dsh profile 解析不到 monorepo 包也能
 *    加载」的既有属性，见 docs/DSH-PLUGIN.md §1），因此这里镜像协议 FactFields 的字段名与枚举；
 *    test/whitelist.test.ts 会读取 packages/protocol/schema/protocol.v1.schema.json 交叉校验，
 *    协议改字段而这里漏改时测试会红。
 * 2. 两层集合：
 *    - PROTOCOL_FACT_FIELD_KEYS：协议 FactFields 全部已定义字段（= schema properties 键，25 个）；
 *    - DSH_BRIDGE_FIELD_KEYS：本 dsh 桥接插件**允许转发**的子集（dsh 里程碑相关 12 个）。
 *      传感器 / 前端交互字段（userPrompt、droppedText、url、windowTitle、charCount、dilemma、
 *      scene、actor、...）即使出现在伪造事件里也会被剥离——本插件结构性地不转发提示词、
 *      剪贴板/窗口内容、用户交互文本。
 * 3. 明确不转发：对话内容、提示词、工具参数原文、命令原文、登录凭据、API Key、上游原始错误全文。
 *    非协议键一律剥离；协议内的自由文本键只有 `message`（截断后的报错/线索文本，≤600 字符），
 *    并对疑似密钥做脱敏；summary 只允许是字符串、限长、脱敏，插件自身的 summary 全部由结构化
 *    字段模板拼装（见 observer.ts），不插值任何 message/原文片段。
 */

import type { FactEvent, FactFields, FactKind, HazardLevel, FactSource } from '@dsh-stage/protocol';

// ───────────────────────── 协议枚举镜像（与 packages/protocol/src/facts.ts 保持一致） ─────────────────────────

export const FACT_SOURCES: readonly FactSource[] = [
  'dsh',
  'clipboard',
  'window',
  'app-watcher',
  'user',
  'demo',
];

export const FACT_KINDS: readonly FactKind[] = [
  'TASK_STARTED',
  'CLUE_OR_ERROR',
  'RETRY_PIVOT',
  'TASK_COMPLETED',
  'CLIPBOARD_ERROR_STACK',
  'CLIPBOARD_LONG_CONTENT',
  'CLIPBOARD_DECISION_DILEMMA',
  'WINDOW_SCENE_CHANGED',
  'LATE_NIGHT_ACTIVE',
  'APP_UNREAD_CHANGED',
  'USER_INTERACTION',
];

export const HAZARD_LEVELS: readonly HazardLevel[] = ['none', 'elevated', 'critical'];

export const AGENT_ROLES = ['main', 'subagent'] as const;

// ───────────────────────── 字段白名单 ─────────────────────────

/**
 * 协议 FactFields 已定义的全部字段（25 个）。
 * 必须与 packages/protocol/schema/protocol.v1.schema.json 的
 * `$defs.FactEvent.properties.fields.properties` 键集合一致（测试交叉校验）。
 */
export const PROTOCOL_FACT_FIELD_KEYS: readonly string[] = [
  // dsh 里程碑
  'module',
  'file',
  'line',
  'errorType',
  'message',
  'filesChanged',
  'testsPassed',
  'testsTotal',
  'attempt',
  'newApproach',
  'agentRole',
  'agentName',
  // 剪贴板
  'charCount',
  'url',
  'dilemma',
  // 窗口 / 外部软件
  'appName',
  'windowTitle',
  'scene',
  'unreadCount',
  'localHour',
  'idleMinutes',
  // 用户交互
  'actor',
  'actionId',
  'droppedText',
  'userPrompt',
];

/**
 * 本 dsh 桥接插件实际允许出站的字段子集（12 个，全部属于协议 FactFields）。
 * 其余 13 个协议字段属于传感器 / 前端交互来源，dsh 插件没有合法来源，一律不转发。
 */
export const DSH_BRIDGE_FIELD_KEYS: readonly string[] = [
  'module',
  'file',
  'line',
  'errorType',
  'message',
  'filesChanged',
  'testsPassed',
  'testsTotal',
  'attempt',
  'newApproach',
  'agentRole',
  'agentName',
];

type FieldValueType = 'string' | 'number' | 'agentRole';

/** 允许字段的值类型（与协议 guards.ts 的 isFactFields 口径一致，只收窄本插件子集）。 */
const FIELD_VALUE_TYPES: Record<string, FieldValueType> = {
  module: 'string',
  file: 'string',
  line: 'number',
  errorType: 'string',
  message: 'string',
  filesChanged: 'number',
  testsPassed: 'number',
  testsTotal: 'number',
  attempt: 'number',
  newApproach: 'string',
  agentRole: 'agentRole',
  agentName: 'string',
};

/** 自由文本字段上限：message 是截断后的报错/线索文本，绝不是上游原始错误全文。 */
const MESSAGE_MAX_CHARS = 600;
/** 其他字符串字段（标识符/路径/错误码/代理名）的保守上限。 */
const GENERIC_STRING_MAX_CHARS = 500;
/** summary 上限：一句话事实，不允许夹带长原文。 */
export const SUMMARY_MAX_CHARS = 300;

// ───────────────────────── 密钥脱敏（纵深防御，best-effort） ─────────────────────────

/**
 * 命中即替换为占位符。白名单是主防线；这里防止密钥恰好出现在允许的自由文本字段
 * （如 message 里的报错回显）中。规则为保守匹配，不承诺覆盖所有新型密钥格式。
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[REDACTED_JWT]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_ACCESS_KEY]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]'],
  [/\bBearer\s+[A-Za-z0-9._\-]{12,}/gi, 'Bearer [REDACTED]'],
  [
    /(api[_-]?key|access[_-]?token|secret|password|passwd|pwd|authorization|token)\s*[:=]\s*['"]?([^\s'";,}\]]{4,})/gi,
    '$1=[REDACTED]',
  ],
];

/** 对字符串做 best-effort 密钥脱敏；不抛异常。 */
export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    try {
      out = out.replace(pattern, replacement);
    } catch {
      /* 正则异常时保留原文，不影响主流程 */
    }
  }
  return out;
}

// ───────────────────────── 文本清洗 ─────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 折叠控制字符与空白、脱敏、限长；空串返回 undefined。 */
function cleanText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  let text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  text = redactSecrets(text);
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return undefined;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1)}…`;
  }
  return text;
}

// ───────────────────────── fields 白名单清洗 ─────────────────────────

export interface SanitizedFields {
  fields: FactFields;
  /** 被剥离的键（含非白名单键与类型错误键），仅用于日志/测试。 */
  dropped: string[];
}

/**
 * 只保留 DSH_BRIDGE_FIELD_KEYS 内、类型正确、清洗后非空的字段；
 * 其余键（对话内容/提示词/工具参数原文/命令原文/凭据/原始错误全文等）一律剥离。
 * 不抛异常。
 */
export function sanitizeFactFields(input: unknown): SanitizedFields {
  const dropped: string[] = [];
  const clean: Record<string, unknown> = {};
  if (!isRecord(input)) {
    return { fields: clean as FactFields, dropped };
  }

  const allowed = new Set(DSH_BRIDGE_FIELD_KEYS);

  // 先记录所有不在白名单内的键（证伪测试据此断言）。
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) dropped.push(key);
  }

  for (const key of DSH_BRIDGE_FIELD_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const raw = input[key];
    if (raw === undefined || raw === null || raw === '') continue;

    const type = FIELD_VALUE_TYPES[key];
    if (type === 'string') {
      const max = key === 'message' ? MESSAGE_MAX_CHARS : GENERIC_STRING_MAX_CHARS;
      const text = cleanText(raw, max);
      if (text === undefined) {
        dropped.push(key);
        continue;
      }
      clean[key] = text;
    } else if (type === 'number') {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        dropped.push(key);
        continue;
      }
      clean[key] = raw;
    } else if (type === 'agentRole') {
      if (typeof raw !== 'string' || !(AGENT_ROLES as readonly string[]).includes(raw)) {
        dropped.push(key);
        continue;
      }
      clean[key] = raw;
    }
  }

  return { fields: clean as FactFields, dropped };
}

// ───────────────────────── 整条 FactEvent 清洗/校验 ─────────────────────────

export type SanitizeFactResult =
  | { ok: true; fact: FactEvent; droppedFields: string[] }
  | { ok: false; reason: string };

/**
 * 出站前最后一道边界：
 * - 结构非法（缺 id/ts/source/kind/hazard/summary/fields、枚举越界）→ 拒绝（ok:false），不发送；
 * - fields 走白名单剥离；
 * - summary 必须是非空字符串，限长 + 脱敏（插件自身 summary 由结构化字段拼装，不夹原文）；
 * - 顶层未知键同样剥离（只保留协议 FactEvent 键）。
 * 不抛异常。
 */
export function sanitizeFactEvent(input: unknown): SanitizeFactResult {
  if (!isRecord(input)) return { ok: false, reason: 'fact 不是对象' };

  const id = cleanText(input.id, 200);
  if (!id) return { ok: false, reason: 'fact.id 缺失或非法' };

  if (typeof input.ts !== 'number' || !Number.isFinite(input.ts)) {
    return { ok: false, reason: 'fact.ts 缺失或非法' };
  }

  if (typeof input.source !== 'string' || !(FACT_SOURCES as readonly string[]).includes(input.source)) {
    return { ok: false, reason: `fact.source 非法：${String(input.source)}` };
  }
  if (typeof input.kind !== 'string' || !(FACT_KINDS as readonly string[]).includes(input.kind)) {
    return { ok: false, reason: `fact.kind 非法：${String(input.kind)}` };
  }
  if (
    typeof input.hazard !== 'string' ||
    !(HAZARD_LEVELS as readonly string[]).includes(input.hazard)
  ) {
    return { ok: false, reason: `fact.hazard 非法：${String(input.hazard)}` };
  }

  const summary = cleanText(input.summary, SUMMARY_MAX_CHARS);
  if (!summary) return { ok: false, reason: 'fact.summary 缺失或为空' };

  if (!isRecord(input.fields)) {
    return { ok: false, reason: 'fact.fields 缺失或不是对象' };
  }

  const { fields, dropped } = sanitizeFactFields(input.fields);

  const fact: FactEvent = {
    id,
    ts: input.ts,
    source: input.source as FactSource,
    kind: input.kind as FactKind,
    hazard: input.hazard as HazardLevel,
    summary,
    fields,
  };

  if (input.contextRef !== undefined) {
    const contextRef = cleanText(input.contextRef, 200);
    if (contextRef) fact.contextRef = contextRef;
  }

  return { ok: true, fact, droppedFields: dropped };
}
