/**
 * 模板字段提取与中性措辞（契约 5.4）。
 *
 * 铁律：台词里出现的文件名、行号、数字、未读条数只能来自 FactEvent.fields；
 * 字段缺失时一律走中性措辞，绝不编造任何具体名称或数字。
 *
 * 本模块只做「读字段 + 格式化」，不做任何推断补全。
 */

import type { FactEvent, FactFields, WindowScene } from '@dsh-stage/protocol';

/** 从 FactEvent.fields 安全提取出的视图；所有字段都可能为 null（缺失）。 */
export interface FactView {
  file: string | null;
  module: string | null;
  appName: string | null;
  /** 假话/台词可挂钩的真实名称：优先文件名，其次模块，再次软件名；都没有则 null。 */
  anchor: string | null;
  line: number | null;
  errorType: string | null;
  message: string | null;
  testsPassed: number | null;
  testsTotal: number | null;
  filesChanged: number | null;
  attempt: number | null;
  newApproach: string | null;
  agentRole: 'main' | 'subagent' | null;
  agentName: string | null;
  charCount: number | null;
  url: string | null;
  dilemma: [string, string] | null;
  scene: WindowScene | null;
  unreadCount: number | null;
  localHour: number | null;
  idleMinutes: number | null;
  actor: FactFields['actor'];
  actionId: string | null;
  droppedText: string | null;
  userPrompt: string | null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function viewFact(fact: FactEvent): FactView {
  const f: FactFields = fact.fields ?? {};
  const file = str(f.file);
  const moduleName = str(f.module);
  const appName = str(f.appName);
  return {
    file,
    module: moduleName,
    appName,
    anchor: file ?? moduleName ?? appName,
    line: num(f.line),
    errorType: str(f.errorType),
    message: str(f.message),
    testsPassed: num(f.testsPassed),
    testsTotal: num(f.testsTotal),
    filesChanged: num(f.filesChanged),
    attempt: num(f.attempt),
    newApproach: str(f.newApproach),
    agentRole: f.agentRole === 'main' || f.agentRole === 'subagent' ? f.agentRole : null,
    agentName: str(f.agentName),
    charCount: num(f.charCount),
    url: str(f.url),
    dilemma: Array.isArray(f.dilemma) && f.dilemma.length === 2 ? [f.dilemma[0], f.dilemma[1]] : null,
    scene: f.scene ?? null,
    unreadCount: num(f.unreadCount),
    localHour: num(f.localHour),
    idleMinutes: num(f.idleMinutes),
    actor: f.actor,
    actionId: str(f.actionId),
    droppedText: str(f.droppedText),
    userPrompt: str(f.userPrompt),
  };
}

/** 文件名/模块名的中性说法：有真实名称就给名称，没有就给「相关文件」，不编造。 */
export function filePhrase(v: FactView): string {
  if (v.file) return `文件 ${v.file}`;
  if (v.module) return `模块 ${v.module}`;
  return '相关文件';
}

/** 行号短语；缺行号返回 null（台词里不得出现任何行号数字）。 */
export function linePhrase(v: FactView): string | null {
  return v.line === null ? null : `第 ${v.line} 行`;
}

/** 测试结果短语；两个数都在时原样输出，缺一个就只说有的那个，都缺返回 null。 */
export function testPhrase(v: FactView): string | null {
  if (v.testsPassed !== null && v.testsTotal !== null) {
    return `通过 ${v.testsPassed} 项、共 ${v.testsTotal} 项测试`;
  }
  if (v.testsPassed !== null) return `${v.testsPassed} 项测试通过`;
  if (v.testsTotal !== null) return `共 ${v.testsTotal} 项测试`;
  return null;
}

/** 未读条数短语；缺条数返回 null（不得编造数字）。 */
export function unreadPhrase(v: FactView): string | null {
  return v.unreadCount === null ? null : `新增 ${v.unreadCount} 条未读`;
}

/** 字符数短语。 */
export function charPhrase(v: FactView): string | null {
  return v.charCount === null ? null : `约 ${v.charCount} 字`;
}

/** 改动文件数短语。 */
export function filesChangedPhrase(v: FactView): string | null {
  return v.filesChanged === null ? null : `改动 ${v.filesChanged} 个文件`;
}

/** 尝试次数短语。 */
export function attemptPhrase(v: FactView): string | null {
  return v.attempt === null ? null : `第 ${v.attempt} 次尝试`;
}

/** 场景的中文说法（枚举映射，不是编造数据）。 */
export function sceneLabel(scene: WindowScene | null): string {
  switch (scene) {
    case 'writing':
      return '写作';
    case 'coding':
      return '编程';
    case 'browser':
      return '浏览网页';
    case 'meeting_or_fullscreen':
      return '会议或全屏';
    case 'desktop':
      return '桌面';
    default:
      return '当前窗口';
  }
}
