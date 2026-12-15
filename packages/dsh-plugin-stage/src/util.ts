/**
 * 纯函数工具：dsh 松散载荷收窄、文本提取、高危判定、FactEvent 构造。
 *
 * 设计原则（见 docs/DSH-PLUGIN.md）：
 * - dsh 内部接口无稳定性承诺，所有外部载荷都按 unknown 收窄，绝不假设字段一定存在；
 * - fields 只填从真实事件里读到的值，读不到就留空（键直接不出现），严禁编造；
 * - 高危判定只基于真实字符串（错误码 / HTTP 状态 / 工具名 / 命令 / 结果文本），
 *   关键词规则是保守启发式，不是 dsh 官方语义。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { FactEvent, FactFields, FactKind, HazardLevel } from '@dsh-stage/protocol';
import { sanitizeFactFields } from './whitelist.js';

export const PLUGIN_VERSION = '0.2.0';

/** 最小日志接口；index.ts 注入，默认静默。 */
export interface PluginLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export const silentLogger: PluginLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

let idCounter = 0;

/** 生成 FactEvent.id：优先 crypto.randomUUID，失败时用时间戳+自增兜底。 */
export function newFactId(): string {
  try {
    const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID();
    }
  } catch {
    /* 落到兜底 */
  }
  idCounter += 1;
  return `dsh-stage-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 生成 bridgeSessionId：每次插件启动（每个 WsBridge 实例）新生成一个 uuid，
 * 跨重连保持不变，进程内不清零。优先 crypto.randomUUID，失败用时间戳+自增兜底。
 */
export function newBridgeSessionId(): string {
  try {
    const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID();
    }
  } catch {
    /* 落到兜底 */
  }
  idCounter += 1;
  return `dsh-bridge-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 折叠空白并截断到 max 字符；空串返回 undefined。 */
export function truncate(value: unknown, max = 600): string | undefined {
  if (typeof value !== 'string') return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/**
 * 从 dsh ContentBlock[] 里抽取可见文本（tool/result.message.content、
 * subagent/end.lastAssistantMessage 都是这种结构）。只取 type==='text' 的块，
 * 不解析模型推理块。
 */
export function extractText(content: unknown, max = 800): string | undefined {
  if (typeof content === 'string') return truncate(content, max);
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record && record.type === 'text' && typeof record.text === 'string') {
      parts.push(record.text);
    }
  }
  return truncate(parts.join('\n'), max);
}

// ───────────────────────── 高危判定（保守启发式） ─────────────────────────

/**
 * API 额度耗尽 / 计费 / 限流。
 * 依据：LlmFailure 真实字段 { message, code, status? }（dsh-llm/src/types.ts）。
 * 只在出现强信号时判 critical；普通 rate limit 文案不贸然升级。
 */
const QUOTA_PATTERN =
  /(insufficient[_\s-]?quota|quota[_\s-]?exceeded|exceeded[_\s-]?your[_\s-]?current[_\s-]?quota|rate[_\s-]?limit(?:ed)?[_\s-]?exceeded|billing|payment[_\s-]?required|balance|arrears|欠费|额度|余额不足|429)/i;

export function isQuotaFailure(code?: string, status?: number, message?: string): boolean {
  if (status === 429) return true;
  const haystack = [code ?? '', status === undefined ? '' : String(status), message ?? ''].join('\n');
  return QUOTA_PATTERN.test(haystack);
}

/** 构建类命令（真实工具参数 command 字段）。 */
const BUILD_COMMAND_PATTERN =
  /\b(tsc|vite\s+build|webpack|rollup|esbuild|rspack|parcel\s+build|gradle|mvn|mvnw|cargo\s+build|make|cmake|dotnet\s+build|go\s+build|npm\s+(?:run\s+)?build|pnpm\s+(?:run\s+)?build|yarn\s+build|bun\s+run\s+build)\b/i;

/** 构建失败的强证据（真实工具结果文本）。 */
const BUILD_FAILURE_PATTERN =
  /(error\s+TS\d+|Build\s+failed|BUILD\s+FAILED|ERROR\s+in\s+|Compilation\s+failed|failed\s+with\s+exit\s+code|error\[E\d+\]|panicked\s+at|ELIFECYCLE|npm\s+error|failed\s+to\s+compile)/i;

/**
 * 真实构建崩溃：shell 工具（bash/pwsh）跑的是构建命令，且结果文本含强失败标记。
 * 两个条件同时满足才升级 critical，避免把普通命令报错误判成构建崩溃。
 */
export function isBuildCrash(toolName: string | undefined, command: string | undefined, resultText: string | undefined): boolean {
  if (!toolName || !command || !resultText) return false;
  if (toolName !== 'bash' && toolName !== 'pwsh') return false;
  if (!BUILD_COMMAND_PATTERN.test(command)) return false;
  return BUILD_FAILURE_PATTERN.test(resultText);
}

/** 直接对应删除语义的工具名（当前 dsh 内置工具里未发现专用 delete 工具，保留给未来/第三方）。 */
const DELETE_TOOL_NAME_PATTERN = /^(delete|remove|unlink|rmdir|destroy|drop|truncate|wipe|rm)([_\-].*)?$/i;

/** bash 里的删除命令（rm / rmdir / unlink，含递归或强制参数）。 */
const BASH_DELETE_PATTERN = /(?:^|[\s;&|`])(?:rm|rmdir|unlink)\b/i;

/** PowerShell 里的删除命令。 */
const POWERSHELL_DELETE_PATTERN = /(?:Remove-Item\b|(?:^|[\s;&|])del(?:ete)?\b|\brd\s+\/s\b)/i;

/** apply_patch 补丁文本里的删除文件标记（dsh-tool-fs apply-patch.ts 文档原文：*** Delete File: path）。 */
const PATCH_DELETE_PATTERN = /\*\*\*\s*Delete\s+File\s*:/i;

/** 审批理由里的删除措辞（仅在 shell/未知工具上下文里作为辅助信号）。 */
const REASON_DELETE_PATTERN = /(删除|删掉|移除|delete|remove|unlink)/i;

export interface DestructiveInput {
  toolName?: string;
  command?: string;
  rawPatch?: string;
  reason?: string;
}

/** 判定一次待审批/已确认操作是否为真实删除类操作。全部基于真实字符串。 */
export function isDestructiveOperation(input: DestructiveInput): boolean {
  const { toolName, command, rawPatch, reason } = input;
  if (toolName && DELETE_TOOL_NAME_PATTERN.test(toolName)) return true;
  if (toolName === 'bash' && command && BASH_DELETE_PATTERN.test(command)) return true;
  if (toolName === 'pwsh' && command && POWERSHELL_DELETE_PATTERN.test(command)) return true;
  if (toolName === 'apply_patch' && rawPatch && PATCH_DELETE_PATTERN.test(rawPatch)) return true;
  if (reason && REASON_DELETE_PATTERN.test(reason) && (!toolName || toolName === 'bash' || toolName === 'pwsh')) {
    return true;
  }
  return false;
}

// ───────────────────────── 文件路径提取（只取结构化参数） ─────────────────────────

/** 会修改文件的内置工具名（asar 内核实：write/edit/apply_patch/str_replace_editor）。 */
const MUTATION_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);

export function isMutationTool(name: string | undefined): boolean {
  return !!name && MUTATION_TOOLS.has(name);
}

/** 从工具调用参数里读单个文件路径；读不到返回 undefined（不做猜测）。 */
export function extractFilePath(name: string | undefined, args: Record<string, unknown> | undefined): string | undefined {
  if (!name || !args) return undefined;
  if (name === 'write' || name === 'edit') {
    return asString(args.file_path);
  }
  if (name === 'str_replace_editor') {
    return asString(args.path);
  }
  if (name === 'apply_patch') {
    const paths = extractPatchPaths(asString(args.input));
    return paths[0];
  }
  return undefined;
}

/** 从 apply_patch 的 input 文本里提取全部 `*** Add/Update/Delete File: path` 路径。 */
export function extractPatchPaths(patch: string | undefined): string[] {
  if (!patch) return [];
  const paths: string[] = [];
  const pattern = /\*\*\*\s*(?:Add|Update|Delete)\s+File\s*:\s*(.+)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(patch)) !== null) {
    const p = match[1].trim().replace(/\s+#.*$/, '').trim();
    if (p) paths.push(p);
  }
  return paths;
}

// ───────────────────────── FactEvent 构造 ─────────────────────────

/**
 * 构造 FactEvent：fields 先过出站白名单（剥离非协议/越权字段、类型校验、脱敏、限长），
 * 空串/undefined/null 一律不进 fields。桥接层 sendFact 还会再做一次整条校验（双保险）。
 */
export function buildFact(
  kind: FactKind,
  hazard: HazardLevel,
  summary: string,
  fields: FactFields,
): FactEvent {
  const { fields: clean } = sanitizeFactFields(fields);
  return {
    id: newFactId(),
    ts: Date.now(),
    source: 'dsh',
    kind,
    hazard,
    summary,
    fields: clean,
  };
}

/** 尽力读取 dsh 版本（Electron 主进程里 app.asar 可被 fs 直接读）；失败返回 undefined。 */
export function detectDshVersion(log: PluginLogger): string | undefined {
  try {
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
    if (!resourcesPath) return undefined;
    const pkgPath = path.join(resourcesPath, 'app.asar', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return asString(pkg.version);
  } catch (error) {
    log.debug('detectDshVersion failed（忽略）', error);
    return undefined;
  }
}
