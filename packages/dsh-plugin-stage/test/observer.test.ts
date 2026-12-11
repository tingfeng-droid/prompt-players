/**
 * observer 隐私构造测试（第二轮契约 §3.1/§3.4）。
 *
 * 用假 Cordis ctx 驱动真实 DshObserver（不连 dsh），证明：
 * - 工具命令原文 / 参数原文不进 FactEvent；
 * - summary 只由结构化字段拼装，不夹带工具结果/对话原文片段；
 * - 子代理 lastAssistantMessage（助手对话内容）不转发到 fields.message；
 * - 未知 stopReason 被收敛，不把任意载荷拼进 errorType/summary；
 * - 畸形事件 / ctx.on 抛错都不会把异常抛回调用方；
 * - 主会话完工 filesChanged 等既有映射不被改坏。
 */

import { describe, expect, it } from 'vitest';
import { isFactEvent, type FactEvent } from '@dsh-stage/protocol';
import { DshObserver, type DshCordisContext } from '../src/observer.js';
import { silentLogger } from '../src/util.js';

class FakeCordisCtx implements DshCordisContext {
  readonly listeners = new Map<string, (...args: any[]) => unknown>();
  on(name: string, listener: (...args: any[]) => unknown): unknown {
    this.listeners.set(name, listener);
    return () => {
      this.listeners.delete(name);
    };
  }
  emit(name: string, ...args: unknown[]): void {
    this.listeners.get(name)?.(...args);
  }
}

function createObserver(): { ctx: FakeCordisCtx; emitted: FactEvent[]; observer: DshObserver } {
  const ctx = new FakeCordisCtx();
  const emitted: FactEvent[] = [];
  const observer = new DshObserver(ctx, (fact) => emitted.push(fact), silentLogger);
  observer.start();
  return { ctx, emitted, observer };
}

const mainSession = { id: 'sess-main-1', header: { origin: 'main' } };

describe('observer 隐私边界', () => {
  it('工具失败：命令/参数原文不转发，summary 不含错误原文片段，message 仅留截断错误文本并脱敏', () => {
    const { ctx, emitted } = createObserver();

    ctx.emit('session/event', mainSession, {
      type: 'tool/call',
      data: {
        callId: 'c1',
        name: 'bash',
        turn: 1,
        step: 1,
        arguments: JSON.stringify({ command: 'rm -rf /tmp/secret && echo sk-ABCDEF1234567890abcdef' }),
      },
    });

    ctx.emit('session/event', mainSession, {
      type: 'tool/result',
      data: {
        callId: 'c1',
        message: {
          role: 'tool',
          isError: true,
          content: [
            {
              type: 'text',
              text: 'RAW_ERROR_MARKER_9f3a: command failed\nsk-ABCDEF1234567890abcdef',
            },
          ],
        },
        error: { name: 'Error', code: 'EXIT_1', reason: 'exit code 1' },
      },
    });

    expect(emitted).toHaveLength(1);
    const fact = emitted[0];
    expect(isFactEvent(fact)).toBe(true);
    expect(fact.kind).toBe('CLUE_OR_ERROR');
    expect(fact.fields.errorType).toBe('EXIT_1');

    const wire = JSON.stringify(fact);
    // 命令原文 / 工具参数原文绝不出现
    expect(wire).not.toContain('rm -rf');
    expect(wire).not.toContain('arguments');
    expect(wire).not.toContain('/tmp/secret');
    // summary 不夹带错误原文片段
    expect(fact.summary).not.toContain('RAW_ERROR_MARKER_9f3a');
    expect(fact.summary).not.toContain('sk-ABCDEF');
    // 截断的错误文本允许进 message，但密钥必须脱敏
    expect(fact.fields.message).toContain('RAW_ERROR_MARKER_9f3a');
    expect(fact.fields.message).not.toContain('sk-ABCDEF1234567890abcdef');
    expect(fact.fields.message).toContain('REDACTED');
  });

  it('子代理 end 的 lastAssistantMessage（对话内容）不转发', () => {
    const { ctx, emitted } = createObserver();

    ctx.emit('subagent/start', { id: 'child-1', provider: 'test-provider' });
    ctx.emit('subagent/end', {
      id: 'child-1',
      stopReason: 'error',
      lastAssistantMessage: [
        { type: 'text', text: 'CONVERSATION_SECRET_MARKER_zzz 这是模型的私密对话内容，不应出站' },
      ],
    });

    const errorFact = emitted.find((f) => f.kind === 'CLUE_OR_ERROR');
    expect(errorFact).toBeDefined();
    const wire = JSON.stringify(errorFact);
    expect(wire).not.toContain('CONVERSATION_SECRET_MARKER_zzz');
    expect(wire).not.toContain('私密对话内容');
    expect(errorFact!.fields.message).toBeUndefined();
    expect(errorFact!.summary).not.toContain('CONVERSATION_SECRET_MARKER');
    // 结构化错误类型仍在
    expect(errorFact!.fields.errorType).toBe('subagent_error');
  });

  it('未知 stopReason 收敛为 unknown，不把任意字符串拼进 errorType/summary', () => {
    const { ctx, emitted } = createObserver();
    ctx.emit('subagent/end', {
      id: 'child-2',
      stopReason: 'weird-reason <script>alert(1)</script>',
    });
    const fact = emitted[0];
    expect(fact.fields.errorType).toBe('subagent_unknown');
    expect(fact.summary).toContain('stopReason=unknown');
    expect(fact.summary).not.toContain('weird-reason');
    expect(fact.summary).not.toContain('<script>');
  });

  it('畸形事件与空载荷不抛异常', () => {
    const { ctx, observer } = createObserver();
    expect(() => {
      ctx.emit('session/event', null, null);
      ctx.emit('session/event', mainSession, null);
      ctx.emit('session/event', mainSession, { type: 'turn/end' });
      ctx.emit('subagent/end', 'garbage');
      ctx.emit('subagent/start', undefined);
      ctx.emit('unknown/event', { x: 1 });
    }).not.toThrow();
    observer.dispose();
  });

  it('ctx.on 抛错（事件名不存在/改名）时 start 不抛，静默跳过', () => {
    const badCtx: DshCordisContext = {
      on() {
        throw new Error('event not found');
      },
    };
    const emitted: FactEvent[] = [];
    expect(() => {
      const observer = new DshObserver(badCtx, (f) => emitted.push(f), silentLogger);
      observer.start();
    }).not.toThrow();
    expect(emitted).toHaveLength(0);
  });
});

describe('observer 既有映射不被改坏', () => {
  it('主会话 write 成功后 turn/end completed 统计 filesChanged=1', () => {
    const { ctx, emitted } = createObserver();

    ctx.emit('session/event', mainSession, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'write', turn: 1, step: 1, arguments: JSON.stringify({ file_path: 'src/new.ts' }) },
    });
    ctx.emit('session/event', mainSession, {
      type: 'tool/result',
      data: { callId: 'c1', message: { isError: false, content: [{ type: 'text', text: 'ok' }] } },
    });
    ctx.emit('session/event', mainSession, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    const completed = emitted.find((f) => f.kind === 'TASK_COMPLETED');
    expect(completed).toBeDefined();
    expect(completed!.fields.agentRole).toBe('main');
    expect(completed!.fields.filesChanged).toBe(1);
    expect(isFactEvent(completed!)).toBe(true);
  });

  it('主会话 turn/start 发 TASK_STARTED 且 agentRole=main', () => {
    const { ctx, emitted } = createObserver();
    ctx.emit('session/event', mainSession, { type: 'turn/start', data: { turn: 3 } });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].kind).toBe('TASK_STARTED');
    expect(emitted[0].fields.agentRole).toBe('main');
    expect(emitted[0].summary).toContain('3');
  });
});
