/**
 * 字段白名单与隐私边界测试（第二轮契约 §3 任务二+三）。
 *
 * 证伪目标：
 * - 造一个带对话内容 / 提示词 / 工具参数原文 / 命令原文 / 凭据 / API Key / 原始错误全文的
 *   假 FactEvent，断言这些键在出站 fields 里被剥离（或整条被拒绝）；
 * - 白名单必须与协议 schema 的 FactFields 键集合一致（防漂移）；
 * - 协议内但本插件不允许的字段（userPrompt 等）同样被剥离；
 * - message 截断、密钥脱敏、summary 清洗、结构非法拒绝。
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isFactEvent } from '@dsh-stage/protocol';
import {
  DSH_BRIDGE_FIELD_KEYS,
  PROTOCOL_FACT_FIELD_KEYS,
  sanitizeFactEvent,
  sanitizeFactFields,
  redactSecrets,
  SUMMARY_MAX_CHARS,
} from '../src/whitelist.js';

function loadSchemaFactFieldKeys(): string[] {
  const url = new URL('../../protocol/schema/protocol.v1.schema.json', import.meta.url);
  const schema = JSON.parse(readFileSync(url, 'utf8')) as {
    $defs: { FactEvent: { properties: { fields: { properties: Record<string, unknown> } } } };
  };
  return Object.keys(schema.$defs.FactEvent.properties.fields.properties).sort();
}

function validFact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'fact-1',
    ts: 1_700_000_000_000,
    source: 'dsh',
    kind: 'CLUE_OR_ERROR',
    hazard: 'elevated',
    summary: '工具 bash 执行失败：EXIT_1',
    fields: { errorType: 'EXIT_1', file: 'src/a.ts' },
    ...overrides,
  };
}

describe('白名单与协议一致性', () => {
  it('协议镜像键集合与 protocol schema 的 FactFields 完全一致（防漂移）', () => {
    const schemaKeys = loadSchemaFactFieldKeys();
    expect([...PROTOCOL_FACT_FIELD_KEYS].sort()).toEqual(schemaKeys);
    expect(PROTOCOL_FACT_FIELD_KEYS).toHaveLength(25);
  });

  it('dsh 桥接子集是协议 FactFields 的真子集', () => {
    const protocolSet = new Set(PROTOCOL_FACT_FIELD_KEYS);
    for (const key of DSH_BRIDGE_FIELD_KEYS) {
      expect(protocolSet.has(key), `白名单键 ${key} 不在协议 FactFields 中`).toBe(true);
    }
  });

  it('dsh 子集只含 dsh 里程碑字段，不含传感器/前端交互字段', () => {
    // 这些是协议已定义但 dsh 插件结构性不转发的字段（提示词/剪贴板/窗口/用户交互）。
    const excluded = [
      'userPrompt',
      'droppedText',
      'charCount',
      'url',
      'dilemma',
      'appName',
      'windowTitle',
      'scene',
      'unreadCount',
      'localHour',
      'idleMinutes',
      'actor',
      'actionId',
    ];
    for (const key of excluded) {
      expect(DSH_BRIDGE_FIELD_KEYS).not.toContain(key);
    }
  });
});

describe('sanitizeFactFields：伪造隐私字段必须被剥离', () => {
  it('对话内容/提示词/工具参数/命令/凭据/原始错误等非协议键全部剥离', () => {
    const fakeFields = {
      // 合法键
      errorType: 'tool_error',
      file: 'src/x.ts',
      // —— 以下全部是明确不转发的内容 ——
      conversation: '用户和模型的完整对话原文……',
      messages: [{ role: 'user', content: '帮我删库' }],
      prompt: '系统提示词原文：你是一个……',
      userPromptText: '用户输入的提示词',
      toolArguments: '{"command":"rm -rf /"}',
      arguments: '{"file_path":"C:\\\\secret.txt"}',
      rawArgs: '*** Delete File: C:\\\\secret.txt',
      command: 'Remove-Item C:\\\\secret.txt -Force',
      rawCommand: 'rm -rf /var/log',
      apiKey: 'sk-ABCDEF1234567890abcdef',
      api_key: 'sk-ABCDEF1234567890abcdef',
      token: 'ghp_ABCDEF1234567890abcdef1234567890',
      password: 'p@ssw0rd-123',
      credentials: { user: 'root', password: 'p@ss' },
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      rawError: 'Error: ENOENT\n    at Object.<anonymous> (/secret/path.js:1:1)\n    at Module._compile',
      stackTrace: 'at foo (/secret/a.js:10:5)\n    at bar (/secret/b.js:20:3)',
      fullErrorText: '上游原始错误全文……'.repeat(50),
      env: { PATH: '...', SECRET_KEY: 'x' },
    };

    const { fields, dropped } = sanitizeFactFields(fakeFields);

    // 合法键保留
    expect(fields.errorType).toBe('tool_error');
    expect(fields.file).toBe('src/x.ts');

    // 所有伪造隐私键都不在出站 fields 里
    const wireKeys = Object.keys(fields);
    for (const forbidden of [
      'conversation',
      'messages',
      'prompt',
      'userPromptText',
      'toolArguments',
      'arguments',
      'rawArgs',
      'command',
      'rawCommand',
      'apiKey',
      'api_key',
      'token',
      'password',
      'credentials',
      'authorization',
      'rawError',
      'stackTrace',
      'fullErrorText',
      'env',
    ]) {
      expect(wireKeys, `禁止转发字段 ${forbidden}`).not.toContain(forbidden);
      expect(dropped).toContain(forbidden);
    }

    // 序列化后的 JSON 也不得出现这些键名对应的敏感值
    const json = JSON.stringify(fields);
    expect(json).not.toContain('rm -rf');
    expect(json).not.toContain('Remove-Item');
    expect(json).not.toContain('sk-ABCDEF');
    expect(json).not.toContain('ghp_');
    expect(json).not.toContain('p@ssw0rd');
    expect(json).not.toContain('系统提示词');
    expect(json).not.toContain('完整对话原文');
  });

  it('协议内但不在 dsh 子集的字段（userPrompt/windowTitle/url 等）同样剥离', () => {
    const { fields, dropped } = sanitizeFactFields({
      userPrompt: '我刚才输入的提示词',
      droppedText: '剪贴板里的长文本',
      windowTitle: '微信 - 聊天窗口',
      url: 'https://example.com/secret',
      charCount: 12345,
      scene: 'browser',
      actor: 'claude',
      actionId: 'wave',
      unreadCount: 9,
      localHour: 23,
      idleMinutes: 5,
      dilemma: ['A', 'B'],
      appName: 'WeChat',
      // 合法
      agentRole: 'main',
    });
    expect(Object.keys(fields).sort()).toEqual(['agentRole']);
    for (const key of [
      'userPrompt',
      'droppedText',
      'windowTitle',
      'url',
      'charCount',
      'scene',
      'actor',
      'actionId',
      'unreadCount',
      'localHour',
      'idleMinutes',
      'dilemma',
      'appName',
    ]) {
      expect(dropped).toContain(key);
    }
  });

  it('类型错误的值被丢弃而不是透传', () => {
    const { fields } = sanitizeFactFields({
      line: '12', // 应为 number
      attempt: '1',
      agentRole: 'boss', // 枚举越界
      filesChanged: NaN,
      errorType: 123, // 应为 string
      file: '', // 空串不进
    });
    expect(fields).toEqual({});
  });

  it('message 截断到 600 字符，不转发上游原始错误全文', () => {
    const huge = `Error: boom\n${'x'.repeat(5000)}`;
    const { fields } = sanitizeFactFields({ message: huge });
    expect(typeof fields.message).toBe('string');
    expect(fields.message!.length).toBe(600); // 599 字符 + 省略号
    expect(fields.message).toContain('…');
    // 5000 个连续 x 的原始全文不可能出现在 600 字符的截断结果里
    expect(fields.message).not.toContain('x'.repeat(1000));
  });

  it('白名单字符串值中的疑似密钥被脱敏', () => {
    const redacted = redactSecrets(
      'request failed with key sk-ABCDEF1234567890abcdef and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnopqrstuvwxyz123456 and password=hunter2hunter2',
    );
    expect(redacted).not.toContain('sk-ABCDEF1234567890abcdef');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('hunter2hunter2');
    expect(redacted).toContain('REDACTED');

    const { fields } = sanitizeFactFields({
      message: '401 unauthorized, api_key=abcdef1234567890abcdef',
    });
    expect(fields.message).not.toContain('abcdef1234567890abcdef');
    expect(fields.message).toContain('REDACTED');
  });
});

describe('sanitizeFactEvent：整条事件边界', () => {
  it('合法事件清洗后仍通过协议 isFactEvent 守卫', () => {
    const result = sanitizeFactEvent(validFact());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(isFactEvent(result.fact)).toBe(true);
      expect(result.fact.source).toBe('dsh');
    }
  });

  it('顶层未知键被剥离（只保留协议 FactEvent 键）', () => {
    const result = sanitizeFactEvent(validFact({ evilTopLevel: 'x', extra: 1 }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.keys(result.fact).sort()).toEqual(
        ['fields', 'hazard', 'id', 'kind', 'source', 'summary', 'ts'].sort(),
      );
      expect((result.fact as unknown as Record<string, unknown>).evilTopLevel).toBeUndefined();
    }
  });

  it.each([
    ['null', null],
    ['非对象', 'nope'],
    ['缺 id', validFact({ id: '' })],
    ['id 非字符串', validFact({ id: 123 })],
    ['ts 非法', validFact({ ts: 'now' })],
    ['source 越界', validFact({ source: 'wechat' })],
    ['kind 越界', validFact({ kind: 'CHAT_MESSAGE' })],
    ['hazard 越界', validFact({ hazard: 'super-critical' })],
    ['summary 为空', validFact({ summary: '   ' })],
    ['fields 缺失', validFact({ fields: undefined })],
    ['fields 非对象', validFact({ fields: [] })],
  ])('结构非法 → 拒绝：%s', (_name, input) => {
    const result = sanitizeFactEvent(input);
    expect(result.ok).toBe(false);
  });

  it('summary 限长并脱敏，且不保留换行原文', () => {
    const result = sanitizeFactEvent(
      validFact({ summary: `第一行\n第二行 sk-ABCDEF1234567890abcdef ${'y'.repeat(500)}` }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fact.summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
      expect(result.fact.summary).not.toContain('\n');
      expect(result.fact.summary).not.toContain('sk-ABCDEF1234567890abcdef');
    }
  });

  it('伪造事件里的对话内容即使伪装成 summary 也不会带密钥（脱敏兜底）', () => {
    const result = sanitizeFactEvent(
      validFact({ summary: '用户说：我的密钥是 sk-ABCDEF1234567890abcdef 请记住' }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fact.summary).not.toContain('sk-ABCDEF1234567890abcdef');
    }
  });
});
