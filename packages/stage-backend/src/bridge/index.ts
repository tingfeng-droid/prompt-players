/**
 * dsh 桥接摄入 —— 记录 dsh 薄插件连接状态、按 (bridgeSessionId, seq) 去重，
 * 并把通过校验的 FactEvent 送进 bus、写入事实日志。
 *
 * 职责很薄：
 * - setConnected / isConnected / info 维护桥接连接状态；
 * - registerHello(sessionId, lastSeq)：登记一次 BRIDGE_HELLO，返回应回发的
 *   BRIDGE_RESUME.fromSeq（该 session 已收到的最大 seq；后端重启后从事实日志恢复，
 *   session 不匹配历史时为 0）；
 * - ingestMessage(msg)：对已通过守卫的 FACT_EVENT 做去重 / 跳号容忍 / 落盘 / bus 投递；
 * - ingest(fact)：保留的旧入口（无 seq 元数据），只校验并投递，不做去重与落盘；
 * - 连接状态发生变化时 bus.emitBridgeStatus()（server 订阅后向前端重发 HELLO）。
 *
 * 去重与回填口径（ROUND2-CONTRACT §4.3）：
 * - 去重键 = (bridgeSessionId, seq)；重复 seq 直接丢弃并记 debug；
 * - 允许跳号：seq > lastSeq+1 时接受，lastSeq 更新为最大值，只记 warn；
 * - 桥接消息（BRIDGE_HELLO / FACT_EVENT / BRIDGE_RESUME）绝不转发给前端，
 *   隔离由 server 的 bridgeSockets 集合保证，本模块只做状态与投递。
 *
 * dsh 没运行 / 插件没装 / 事件改名时，后端必须降级为「只有传感器、没有 agent 战况」，
 * 绝不崩溃或阻塞。
 */

import {
  isFactEvent,
  isFactEventMessage,
  type FactEvent,
  type FactEventMessage,
} from '@dsh-stage/protocol';
import type { FactLog, FactLogRecord } from '../fact-log';
import type { StageBus } from '../bus';
import type { Logger } from '../logger';

export interface BridgeInfo {
  dshVersion?: string;
  pluginVersion?: string;
}

export type IngestReason = 'accepted' | 'duplicate' | 'invalid';

export interface IngestResult {
  accepted: boolean;
  reason: IngestReason;
  seq?: number;
  bridgeSessionId?: string;
}

interface SessionState {
  /** 该 session 已收到的最大 seq（内存态；重启后由事实日志恢复）。 */
  maxSeq: number;
  /** 该 session 已收到的全部 seq（精确去重，含乱序/补洞）。 */
  seen: Set<number>;
  /** 是否已从事实日志恢复过（避免每次 HELLO 重复灌集合）。 */
  restored: boolean;
}

export interface BridgeIngest {
  /** 旧入口：校验并送入 bus.emitFact()；无 seq 元数据，不去重、不落盘。 */
  ingest(fact: unknown): void;
  /** 处理一条已通过守卫的 FACT_EVENT 消息：去重 / 跳号 / 落盘 / 投递。 */
  ingestMessage(message: FactEventMessage): IngestResult;
  /**
   * 登记 BRIDGE_HELLO，返回应回发的 BRIDGE_RESUME.fromSeq。
   * 会把事实日志中该 session 的历史 seq 恢复进内存去重集合。
   */
  registerHello(bridgeSessionId: string, lastSeq: number): number;
  setConnected(connected: boolean, info?: BridgeInfo): void;
  isConnected(): boolean;
  info(): BridgeInfo | undefined;
  /** 某 session 当前已知最大 seq（内存 + 事实日志），测试/诊断用。 */
  maxSeqOf(bridgeSessionId: string): number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createBridgeIngest(deps: {
  bus: StageBus;
  log: Logger;
  /** 可选事实日志；不传或 enabled=false 时只做内存去重，不落盘。 */
  factLog?: FactLog | null;
}): BridgeIngest {
  const log = deps.log.child('bridge');
  const factLog = deps.factLog ?? null;

  let connected = false;
  let info: BridgeInfo | undefined;

  /** sessionId -> 去重/序号状态。 */
  const sessions = new Map<string, SessionState>();

  function getSession(sessionId: string): SessionState {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { maxSeq: 0, seen: new Set<number>(), restored: false };
      sessions.set(sessionId, state);
    }
    return state;
  }

  /** 后端重启后：从事实日志把该 session 的历史 seq 与最大 seq 恢复进内存。 */
  function restoreFromLog(sessionId: string, state: SessionState): void {
    if (state.restored || !factLog || !factLog.enabled) {
      state.restored = true;
      return;
    }
    try {
      const seqs = factLog.sessionSeqs(sessionId);
      for (const seq of seqs) state.seen.add(seq);
      const logMax = factLog.maxSeqOf(sessionId);
      if (logMax > state.maxSeq) state.maxSeq = logMax;
    } catch (err) {
      // 恢复失败不影响本次连接：退化为纯内存去重。
      log.warn('从事实日志恢复会话序号失败（退化为内存去重）', {
        bridgeSessionId: sessionId,
        error: errorMessage(err),
      });
    } finally {
      state.restored = true;
    }
  }

  function emitFact(fact: FactEvent): void {
    deps.bus.emitFact(fact);
  }

  return {
    ingest(fact: unknown): void {
      if (!isFactEvent(fact)) {
        log.warn('丢弃非法 FactEvent（未通过 isFactEvent 校验）', {
          receivedType: typeof fact,
        });
        return;
      }
      emitFact(fact);
    },

    ingestMessage(message: FactEventMessage): IngestResult {
      if (!isFactEventMessage(message) || !isFactEvent(message.fact)) {
        log.warn('丢弃非法 FACT_EVENT 消息（未通过守卫校验）');
        return { accepted: false, reason: 'invalid' };
      }

      const sessionId = message.bridgeSessionId;
      const seq = message.seq;
      const state = getSession(sessionId);
      restoreFromLog(sessionId, state);

      // 1) 精确去重：(session, seq) 已收到过 → 丢弃并记 debug。
      if (state.seen.has(seq)) {
        log.debug('丢弃重复 FACT_EVENT（(bridgeSessionId, seq) 已收到）', {
          bridgeSessionId: sessionId,
          seq,
        });
        return { accepted: false, reason: 'duplicate', seq, bridgeSessionId: sessionId };
      }

      // 2) 跳号容忍：seq 超过 lastSeq+1 时接受，只记 warn，并把最大 seq 顶上去。
      if (seq > state.maxSeq + 1) {
        log.warn('检测到 FACT_EVENT 序号跳号，已容忍并更新最大 seq', {
          bridgeSessionId: sessionId,
          seq,
          lastSeq: state.maxSeq,
        });
      }

      // 3) 记账（先内存，后落盘；落盘失败由 factLog 内部吞掉，不影响投递）。
      state.seen.add(seq);
      if (seq > state.maxSeq) state.maxSeq = seq;

      // 4) 落盘：只写 FactEvent + seq/session，不含任何对话内容。
      const record: FactLogRecord = { ...message.fact, seq, bridgeSessionId: sessionId };
      try {
        factLog?.append(record);
      } catch (err) {
        // 双保险：factLog 自身已吞异常，这里再兜一层，保证桥接摄入不崩。
        log.error('事实日志追加抛错（已忽略，事实仍继续投递）', { error: errorMessage(err) });
      }

      // 5) 进入进程内总线，由导演消费。
      emitFact(message.fact);
      return { accepted: true, reason: 'accepted', seq, bridgeSessionId: sessionId };
    },

    registerHello(bridgeSessionId: string, lastSeq: number): number {
      const state = getSession(bridgeSessionId);
      restoreFromLog(bridgeSessionId, state);
      // fromSeq 只以后端「已收到的最大 seq」为准；插件自报的 lastSeq 仅记录用于排查。
      log.info('登记 BRIDGE_HELLO 会话', {
        bridgeSessionId,
        pluginLastSeq: lastSeq,
        backendFromSeq: state.maxSeq,
      });
      return state.maxSeq;
    },

    maxSeqOf(bridgeSessionId: string): number {
      const state = sessions.get(bridgeSessionId);
      const memoryMax = state?.maxSeq ?? 0;
      const logMax = factLog?.enabled ? factLog.maxSeqOf(bridgeSessionId) : 0;
      return Math.max(memoryMax, logMax);
    },

    setConnected(next: boolean, nextInfo?: BridgeInfo): void {
      const wasConnected = connected;
      connected = next;

      if (next) {
        // 重复 BRIDGE_HELLO 时允许更新版本信息；未带 info 则保留旧值。
        if (nextInfo) {
          info = {
            ...(info ?? {}),
            ...(nextInfo.dshVersion !== undefined ? { dshVersion: nextInfo.dshVersion } : {}),
            ...(nextInfo.pluginVersion !== undefined ? { pluginVersion: nextInfo.pluginVersion } : {}),
          };
        }
      } else {
        info = undefined;
      }

      if (wasConnected !== connected) {
        log.info(connected ? 'dsh 桥接已连接' : 'dsh 桥接已断开', info ?? {});
        deps.bus.emitBridgeStatus(connected ? 'connected' : 'absent');
      }
    },

    isConnected(): boolean {
      return connected;
    },

    info(): BridgeInfo | undefined {
      return info ? { ...info } : undefined;
    },
  };
}

export type { FactEvent };
