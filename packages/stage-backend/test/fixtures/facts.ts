/**
 * 测试用 FactEvent 工厂：默认值合法（能过 isFactEvent），按需覆盖。
 * 字段默认空对象，方便验证「缺字段时不编造」。
 */

import type { FactEvent, FactFields, FactKind, FactSource, HazardLevel } from '@dsh-stage/protocol';

let seq = 0;

export interface MakeFactOptions {
  id?: string;
  ts?: number;
  source?: FactSource;
  kind?: FactKind;
  hazard?: HazardLevel;
  summary?: string;
  fields?: Partial<FactFields>;
}

export function makeFact(opts: MakeFactOptions = {}): FactEvent {
  seq += 1;
  return {
    id: opts.id ?? `fact-${seq}`,
    ts: opts.ts ?? 1_700_000_000_000 + seq,
    source: opts.source ?? 'dsh',
    kind: opts.kind ?? 'CLUE_OR_ERROR',
    hazard: opts.hazard ?? 'none',
    summary: opts.summary ?? '测试事实',
    fields: { ...(opts.fields ?? {}) },
  };
}

/** 带真实文件名/行号/测试数的报错事实（模板保真用）。 */
export function errorFact(overrides: MakeFactOptions = {}): FactEvent {
  return makeFact({
    kind: 'CLUE_OR_ERROR',
    source: 'dsh',
    fields: {
      file: 'Button.test.ts',
      line: 12,
      errorType: 'AssertionError',
      testsPassed: 48,
      testsTotal: 49,
      module: 'frontend',
      ...(overrides.fields ?? {}),
    },
    ...overrides,
  });
}

/** 高危红线事实：真实构建崩溃 / 删除权限 / 额度耗尽。 */
export function criticalFact(overrides: MakeFactOptions = {}): FactEvent {
  return errorFact({ hazard: 'critical', ...overrides });
}

/** 窗口场景事实。 */
export function windowFact(scene: FactFields['scene'], extra: Partial<FactFields> = {}): FactEvent {
  return makeFact({
    source: 'window',
    kind: 'WINDOW_SCENE_CHANGED',
    fields: { scene, ...extra },
  });
}

/** 剪贴板报错堆栈事实。 */
export function clipboardErrorFact(overrides: MakeFactOptions = {}): FactEvent {
  return makeFact({
    source: 'clipboard',
    kind: 'CLIPBOARD_ERROR_STACK',
    fields: { file: 'clipboard-stack.txt', line: 3, errorType: 'TypeError', ...(overrides.fields ?? {}) },
    ...overrides,
  });
}

/** 外部软件未读事实。 */
export function appUnreadFact(unreadCount: number, appName = '微信'): FactEvent {
  return makeFact({
    source: 'app-watcher',
    kind: 'APP_UNREAD_CHANGED',
    fields: { appName, unreadCount },
  });
}

/** 子代理事实。 */
export function subagentFact(overrides: MakeFactOptions = {}): FactEvent {
  return makeFact({
    source: 'dsh',
    kind: 'CLUE_OR_ERROR',
    fields: { agentRole: 'subagent', agentName: '检索子代理', file: 'search.ts', line: 7, ...(overrides.fields ?? {}) },
    ...overrides,
  });
}
