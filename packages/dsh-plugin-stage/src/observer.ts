/**
 * dsh 事件订阅与里程碑映射（极薄一层）。
 *
 * 订阅三个 Cordis 事件（均带 { global: true }，绕过 dsh-scope 的 agent/session 过滤）：
 *  1. `subagent/start` / `subagent/end`：子代理运行级生命周期（dsh-subagent 发射，官方注释
 *     明确 "plugins and hosts observe"），载荷分别是 SubagentRunInfo / SubagentRunEndInfo。
 *  2. `session/event`：主/子会话的追加事件流，签名 (session, event)，event 为 SessionEvent，
 *     这里只取 turn/start、turn/end、tool/call、tool/result、approval/asked、approval/decided、
 *     llm/retry、user/message、subagent/descriptor。
 *
 * 映射到方案 5.1 的四类 FactKind：
 *  TASK_STARTED / CLUE_OR_ERROR / RETRY_PIVOT / TASK_COMPLETED。
 *
 * 所有 dsh 载荷按 unknown 收窄；任何 handler 内部异常都被吞掉，绝不抛回 dsh 事件总线。
 */

import type { FactEvent, FactFields } from '@dsh-stage/protocol';
import {
  asNumber,
  asRecord,
  asString,
  buildFact,
  extractFilePath,
  extractPatchPaths,
  extractText,
  isBuildCrash,
  isDestructiveOperation,
  isMutationTool,
  isQuotaFailure,
  truncate,
  type PluginLogger,
} from './util.js';

/** 只声明本插件用到的 Cordis Context 子集（dsh 内部类型不在本仓库，避免 import 不到）。 */
export interface DshCordisContext {
  on(
    name: string,
    listener: (...args: any[]) => unknown,
    options?: { global?: boolean } | boolean,
  ): unknown;
}

interface CallRecord {
  name: string;
  args?: Record<string, unknown>;
  rawArgs?: string;
  turn?: number;
  step?: number;
  filePath?: string;
}

interface ApprovalRecord {
  toolName?: string;
  callId?: string;
  reason?: string;
  destructive: boolean;
  file?: string;
}

interface TurnBucket {
  turn: number;
  files: Set<string>;
}

const MAX_CALL_RECORDS = 500;
const MAX_APPROVAL_RECORDS = 200;
const MAX_NAME_MAP = 500;

/** subagent/end.stopReason 的已知枚举（dsh-subagent types.ts）；未知值统一收敛为 unknown，避免任意载荷进入 errorType/summary。 */
const KNOWN_STOP_REASONS = ['completed', 'aborted', 'error', 'max-tokens', 'refusal'] as const;

function normalizeStopReason(raw: string | undefined): string {
  return raw && (KNOWN_STOP_REASONS as readonly string[]).includes(raw) ? raw : 'unknown';
}

export class DshObserver {
  private readonly disposers: Array<() => void> = [];
  private started = false;

  /** 子会话 id -> 子代理 label（来自 subagent/descriptor，属关联推断，见文档）。 */
  private readonly agentNames = new Map<string, string>();
  /** 已知子代理会话 id（来自 subagent/start 的 info.id）。 */
  private readonly subagentIds = new Set<string>();
  /** callId -> 工具调用记录，tool/result 后删除。 */
  private readonly calls = new Map<string, CallRecord>();
  /** 审批 id -> 待决审批记录，approval/decided 后删除。 */
  private readonly approvals = new Map<string, ApprovalRecord>();
  /** 主会话当前轮次观测到的成功文件改动，turn/end 后结算并删除。 */
  private readonly turnFiles = new Map<string, TurnBucket>();

  constructor(
    private readonly ctx: DshCordisContext,
    private readonly emit: (fact: FactEvent) => void,
    private readonly log: PluginLogger,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.safeOn('subagent/start', (info) => this.onSubagentStart(info));
    this.safeOn('subagent/end', (info) => this.onSubagentEnd(info));
    this.safeOn('session/event', (session, event) => this.onSessionEvent(session, event));
  }

  dispose(): void {
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch (error) {
        this.log.debug('dispose 监听器失败（忽略）', error);
      }
    }
    this.disposers.length = 0;
    this.started = false;
    this.agentNames.clear();
    this.subagentIds.clear();
    this.calls.clear();
    this.approvals.clear();
    this.turnFiles.clear();
  }

  /** 订阅单个事件：订阅失败 / 事件不存在都静默跳过，绝不影响 dsh。 */
  private safeOn(name: string, listener: (...args: any[]) => void): void {
    try {
      if (!this.ctx || typeof this.ctx.on !== 'function') {
        this.log.warn('ctx.on 不可用，跳过订阅', name);
        return;
      }
      const wrapped = (...args: unknown[]): void => {
        try {
          listener(...args);
        } catch (error) {
          this.log.error('dsh 事件处理器异常（已捕获，不影响 dsh）', name, error);
        }
      };
      const returned = this.ctx.on(name, wrapped, { global: true });
      let disposed = false;
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        try {
          if (typeof returned === 'function') (returned as () => unknown)();
        } catch (error) {
          this.log.debug('注销监听器失败（忽略）', name, error);
        }
      };
      this.disposers.push(dispose);
    } catch (error) {
      // 事件名在当前 dsh 版本不存在 / 改名时会走到这里：静默跳过。
      this.log.warn('订阅事件失败，已跳过', name, error);
    }
  }

  // ───────────────────────── 子代理运行级生命周期 ─────────────────────────

  private onSubagentStart(info: unknown): void {
    const record = asRecord(info);
    if (!record) return;
    const id = asString(record.id);
    const provider = asString(record.provider);
    if (id) this.subagentIds.add(id);
    const name = id ? this.agentNames.get(id) : undefined;
    const fields: FactFields = { agentRole: 'subagent' };
    if (name) fields.agentName = name;
    const who = name || id || '未知子代理';
    this.emit(
      buildFact(
        'TASK_STARTED',
        'none',
        `子代理开始执行：${who}${provider ? `（provider=${provider}）` : ''}`,
        fields,
      ),
    );
  }

  private onSubagentEnd(info: unknown): void {
    const record = asRecord(info);
    if (!record) return;
    const id = asString(record.id);
    const stopReason = normalizeStopReason(asString(record.stopReason));
    const name = id ? this.agentNames.get(id) : undefined;
    const who = name || id || '子代理';
    // lastAssistantMessage 是子代理的助手对话文本：只允许在本地用于额度/高危启发式判定，
    // 绝不写入 fields.message 转发（第二轮隐私边界：不转发对话内容）。
    const lastTextForHeuristic = extractText(record.lastAssistantMessage);
    const fields: FactFields = { agentRole: 'subagent' };
    if (name) fields.agentName = name;

    if (stopReason === 'completed') {
      this.emit(buildFact('TASK_COMPLETED', 'none', `子代理${who}完成（stopReason=completed）`, fields));
      return;
    }
    if (stopReason === 'error') {
      const critical = isQuotaFailure(undefined, undefined, lastTextForHeuristic);
      fields.errorType = 'subagent_error';
      this.emit(
        buildFact(
          'CLUE_OR_ERROR',
          critical ? 'critical' : 'elevated',
          `子代理${who}执行报错（stopReason=error）`,
          fields,
        ),
      );
      return;
    }
    if (stopReason === 'max-tokens') {
      fields.errorType = 'max-tokens';
      this.emit(
        buildFact('CLUE_OR_ERROR', 'elevated', `子代理${who}达到输出 token 上限（max-tokens）`, fields),
      );
      return;
    }
    if (stopReason === 'aborted' || stopReason === 'refusal') {
      // 主动中止 / 模型拒绝：不属于方案 5.1 的四类里程碑，静默跳过。
      this.log.debug('跳过子代理结束事件', stopReason);
      return;
    }
    // 未知 stopReason（已收敛为 unknown）：保守按 elevated 转发，不丢弃可能有价值的异常。
    fields.errorType = 'subagent_unknown';
    this.emit(
      buildFact('CLUE_OR_ERROR', 'elevated', `子代理${who}以非完成状态结束（stopReason=unknown）`, fields),
    );
  }

  // ───────────────────────── 会话事件流 ─────────────────────────

  private roleOf(session: unknown): 'main' | 'subagent' {
    const record = asRecord(session);
    const header = asRecord(record?.header);
    if (header?.origin === 'subagent') return 'subagent';
    const id = asString(record?.id);
    if (id && this.subagentIds.has(id)) return 'subagent';
    return 'main';
  }

  private onSessionEvent(session: unknown, event: unknown): void {
    const eventRecord = asRecord(event);
    if (!eventRecord) return;
    const type = asString(eventRecord.type);
    if (!type) return;
    const data = asRecord(eventRecord.data) ?? {};
    const sessionRecord = asRecord(session);
    const sessionId = asString(sessionRecord?.id);
    const role = this.roleOf(session);
    const agentName = sessionId ? this.agentNames.get(sessionId) : undefined;

    switch (type) {
      case 'turn/start':
        this.handleTurnStart(data, role, agentName);
        break;
      case 'turn/end':
        this.handleTurnEnd(data, sessionId, role, agentName);
        break;
      case 'tool/call':
        this.handleToolCall(data);
        break;
      case 'tool/result':
        this.handleToolResult(data, sessionId, role, agentName);
        break;
      case 'approval/asked':
        this.handleApprovalAsked(data);
        break;
      case 'approval/decided':
        this.handleApprovalDecided(data, role, agentName);
        break;
      case 'llm/retry':
        this.handleLlmRetry(data, role, agentName);
        break;
      case 'user/message':
        this.handleUserMessage(data, role, agentName);
        break;
      case 'subagent/descriptor':
        this.handleDescriptor(sessionId, data);
        break;
      default:
        // 其余 SessionEvent 类型（message/stream/...）不转发，保持极薄。
        break;
    }
  }

  private handleTurnStart(data: Record<string, unknown>, role: 'main' | 'subagent', agentName?: string): void {
    // 子代理运行级开工已由 subagent/start 覆盖，避免同一运行重复发 TASK_STARTED。
    if (role === 'subagent') return;
    const turn = asNumber(data.turn);
    const fields: FactFields = { agentRole: 'main' };
    if (agentName) fields.agentName = agentName;
    this.emit(buildFact('TASK_STARTED', 'none', `主代理开始第 ${turn ?? '?'} 轮任务`, fields));
  }

  private handleTurnEnd(
    data: Record<string, unknown>,
    sessionId: string | undefined,
    role: 'main' | 'subagent',
    agentName?: string,
  ): void {
    // 子代理运行级完工由 subagent/end 覆盖；这里只处理主代理轮次。
    if (role === 'subagent') return;
    const turn = asNumber(data.turn);
    const reason = asRecord(data.reason) ?? {};
    const reasonKind = asString(reason.kind) ?? 'unknown';
    const bucket = sessionId ? this.turnFiles.get(sessionId) : undefined;

    if (reasonKind === 'completed') {
      const fields: FactFields = { agentRole: 'main' };
      if (agentName) fields.agentName = agentName;
      const changedCount = bucket?.files.size ?? 0;
      if (changedCount > 0) fields.filesChanged = changedCount;
      this.emit(
        buildFact(
          'TASK_COMPLETED',
          'none',
          `主代理第 ${turn ?? '?'} 轮完成${changedCount > 0 ? `，观测到 ${changedCount} 个文件被成功修改` : ''}`,
          fields,
        ),
      );
    } else if (reasonKind === 'error') {
      const failure = asRecord(reason.error) ?? {};
      const code = asString(failure.code);
      const message = asString(failure.message);
      const status = asNumber(failure.status);
      const critical = isQuotaFailure(code, status, message);
      const fields: FactFields = { agentRole: 'main', errorType: code ?? 'turn_error' };
      if (agentName) fields.agentName = agentName;
      if (message) fields.message = truncate(message);
      this.emit(
        buildFact(
          'CLUE_OR_ERROR',
          critical ? 'critical' : 'elevated',
          `主代理第 ${turn ?? '?'} 轮报错${code ? `：${code}` : ''}`,
          fields,
        ),
      );
    } else if (reasonKind === 'max-tokens') {
      const fields: FactFields = { agentRole: 'main', errorType: 'max-tokens' };
      if (agentName) fields.agentName = agentName;
      this.emit(buildFact('CLUE_OR_ERROR', 'elevated', `主代理第 ${turn ?? '?'} 轮达到 token 上限`, fields));
    } else if (reasonKind === 'blocked') {
      const fields: FactFields = { agentRole: 'main', errorType: 'turn_blocked' };
      if (agentName) fields.agentName = agentName;
      this.emit(buildFact('CLUE_OR_ERROR', 'elevated', `主代理第 ${turn ?? '?'} 轮被阻断（blocked）`, fields));
    }
    // aborted / interrupted / forked：非里程碑，静默跳过。

    if (sessionId) this.turnFiles.delete(sessionId);
  }

  private handleToolCall(data: Record<string, unknown>): void {
    const callId = asString(data.callId);
    const name = asString(data.name);
    if (!callId || !name) return;

    let args: Record<string, unknown> | undefined;
    const rawArgs = asString(data.arguments);
    if (rawArgs) {
      try {
        const parsed: unknown = JSON.parse(rawArgs);
        args = asRecord(parsed);
      } catch {
        // 模型给出的 arguments 不是合法 JSON（流式截断等），忽略参数但保留调用记录。
      }
    }

    const record: CallRecord = {
      name,
      args,
      rawArgs,
      turn: asNumber(data.turn),
      step: asNumber(data.step),
    };
    const filePath = extractFilePath(name, args);
    if (filePath) record.filePath = filePath;

    this.calls.set(callId, record);
    if (this.calls.size > MAX_CALL_RECORDS) {
      const oldest = this.calls.keys().next().value;
      if (oldest !== undefined) this.calls.delete(oldest);
    }
  }

  private handleToolResult(
    data: Record<string, unknown>,
    sessionId: string | undefined,
    role: 'main' | 'subagent',
    agentName?: string,
  ): void {
    const message = asRecord(data.message);
    const callId = asString(data.callId) ?? asString(message?.toolCallId);
    const call = callId ? this.calls.get(callId) : undefined;

    const errorRecord = asRecord(data.error);
    const isError = errorRecord !== undefined || message?.isError === true;

    if (!isError) {
      // 成功的文件修改：仅主会话计入本轮 filesChanged（子会话生命周期由 subagent/* 覆盖）。
      if (role === 'main' && sessionId && call && isMutationTool(call.name)) {
        const paths =
          call.name === 'apply_patch'
            ? extractPatchPaths(call.args ? asString(call.args.input) : call.rawArgs)
            : call.filePath
              ? [call.filePath]
              : [];
        if (paths.length > 0) {
          let bucket = this.turnFiles.get(sessionId);
          if (!bucket || (call.turn !== undefined && bucket.turn !== call.turn)) {
            bucket = { turn: call.turn ?? -1, files: new Set() };
            this.turnFiles.set(sessionId, bucket);
          }
          for (const p of paths) bucket.files.add(p);
        }
      }
      if (callId) this.calls.delete(callId);
      return;
    }

    const code = asString(errorRecord?.code) ?? asString(errorRecord?.name) ?? 'tool_error';
    const reason = asString(errorRecord?.reason);
    // 结构化 reason 通常很短（如 exit code 1），真正的构建/报错细节在 message.content 里，
    // 两者合并后再做高危判定与透传，避免漏掉 stderr 里的强标记。
    const contentText = extractText(message?.content);
    const resultText =
      [reason, contentText].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n') ||
      undefined;
    const toolName = call?.name;
    const command = call?.args ? asString(call.args.command) : undefined;

    const quotaCritical = isQuotaFailure(code, undefined, resultText);
    const buildCritical = isBuildCrash(toolName, command, resultText);
    const hazard = quotaCritical || buildCritical ? 'critical' : 'elevated';

    const fields: FactFields = { agentRole: role, errorType: code };
    if (agentName) fields.agentName = agentName;
    if (call?.filePath) fields.file = call.filePath;
    if (resultText) fields.message = truncate(resultText);

    const criticalTag = quotaCritical ? '（疑似额度/计费耗尽）' : buildCritical ? '（疑似构建崩溃）' : '';
    this.emit(
      buildFact(
        'CLUE_OR_ERROR',
        hazard,
        `工具 ${toolName ?? 'unknown'} 执行失败：${code}${criticalTag}`,
        fields,
      ),
    );
    if (callId) this.calls.delete(callId);
  }

  private handleApprovalAsked(data: Record<string, unknown>): void {
    const id = asString(data.id);
    if (!id) return;
    const toolName = asString(data.toolName);
    const callId = asString(data.callId);
    const reason = asString(data.reason);
    const call = callId ? this.calls.get(callId) : undefined;

    const destructive = isDestructiveOperation({
      toolName,
      command: call?.args ? asString(call.args.command) : undefined,
      rawPatch: call?.rawArgs,
      reason,
    });
    const file = call?.filePath ?? (toolName === 'apply_patch' ? extractPatchPaths(call?.rawArgs)[0] : undefined);

    this.approvals.set(id, { toolName, callId, reason, destructive, file });
    if (this.approvals.size > MAX_APPROVAL_RECORDS) {
      const oldest = this.approvals.keys().next().value;
      if (oldest !== undefined) this.approvals.delete(oldest);
    }
  }

  private handleApprovalDecided(
    data: Record<string, unknown>,
    role: 'main' | 'subagent',
    agentName?: string,
  ): void {
    const id = asString(data.id);
    if (!id) return;
    const outcome = asString(data.outcome);
    const record = this.approvals.get(id);
    this.approvals.delete(id);
    // 只有用户真实点了“允许一次”且判定为删除类操作，才发 critical 事实。
    if (!record || outcome !== 'allowed-once' || !record.destructive) return;

    const fields: FactFields = { agentRole: role, errorType: 'delete_approval_confirmed' };
    if (agentName) fields.agentName = agentName;
    if (record.file) fields.file = record.file;
    if (record.reason) fields.message = truncate(record.reason);
    this.emit(
      buildFact(
        'CLUE_OR_ERROR',
        'critical',
        `删除类操作已获授权确认：${record.toolName ?? 'unknown'}${record.file ? `（${record.file}）` : ''}`,
        fields,
      ),
    );
  }

  private handleLlmRetry(data: Record<string, unknown>, role: 'main' | 'subagent', agentName?: string): void {
    const failure = asRecord(data.failure) ?? {};
    const code = asString(failure.code);
    const message = asString(failure.message);
    const status = asNumber(failure.status);
    const retry = asNumber(data.retry);
    const turn = asNumber(data.turn);
    const provider = asString(data.provider);

    const critical = isQuotaFailure(code, status, message);
    const fields: FactFields = { agentRole: role, attempt: retry, errorType: code ?? 'llm_retry' };
    if (agentName) fields.agentName = agentName;
    if (message) fields.message = truncate(message);
    this.emit(
      buildFact(
        'RETRY_PIVOT',
        critical ? 'critical' : 'elevated',
        `模型请求第 ${turn ?? '?'} 轮第 ${retry ?? '?'} 次重试${provider ? `（provider=${provider}）` : ''}`,
        fields,
      ),
    );
  }

  private handleUserMessage(data: Record<string, unknown>, role: 'main' | 'subagent', agentName?: string): void {
    // 仅主会话的 retry-rpc 续跑消息（source.kind === 'retry'）视为重试/转向信号。
    if (role !== 'main') return;
    const source = asRecord(data.source);
    if (source?.kind !== 'retry') return;
    const fields: FactFields = { agentRole: 'main', errorType: 'continuation_retry' };
    if (agentName) fields.agentName = agentName;
    this.emit(
      buildFact(
        'RETRY_PIVOT',
        'elevated',
        '主代理在失败后收到继续/重试指令（user/message source.kind=retry）',
        fields,
      ),
    );
  }

  private handleDescriptor(sessionId: string | undefined, data: Record<string, unknown>): void {
    const label = asString(data.label);
    if (sessionId && label) {
      this.agentNames.set(sessionId, label);
      if (this.agentNames.size > MAX_NAME_MAP) {
        const oldest = this.agentNames.keys().next().value;
        if (oldest !== undefined) this.agentNames.delete(oldest);
      }
    }
  }
}
