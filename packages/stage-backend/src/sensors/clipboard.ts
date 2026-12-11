/**
 * 剪贴板哨兵（方案 6.1 / 契约 5.6）。
 *
 * 每 800ms 轮询系统剪贴板文本哈希：内容变更且长度 > 15 字符才做本地正则分类，
 * 产出 CLIPBOARD_ERROR_STACK / CLIPBOARD_LONG_CONTENT / CLIPBOARD_DECISION_DILEMMA。
 * 分类只用本地正则，不调模型；不做敏感信息过滤（用户已确认正常读取）。
 * clipboardWatch === false 时不读取、不产出任何事实。
 *
 * 默认读取器走常驻 powershell.exe 子进程（Get-Clipboard -Raw）；
 * 测试可注入 readText。子进程起不来时传感器降级为缺席：不抛错、不崩进程。
 */

import { createHash } from 'node:crypto';
import type { FactEvent, FactFields, FactKind, HazardLevel } from '@dsh-stage/protocol';
import { newId, truncate } from '../util';
import type {
  ClipboardReader,
  ClipboardSensorOptions,
  Sensor,
  SensorContext,
} from './index';
import { isJsonObject, startPowerShellJsonStream, type PsJsonStream } from './ps-child';

export const DEFAULT_CLIPBOARD_INTERVAL_MS = 800;
/** 契约 5.6：长度 > 15 字符才分类（即 <= 15 不产出）。 */
export const CLIPBOARD_MIN_CHARS = 15;

// ───────────────────────── 纯函数：报错位置提取 ─────────────────────────

/** 错误类型行：TypeError: / java.lang.NullPointerException: / 中文「错误：」等。 */
const ERROR_TYPE_RE =
  /(?:^|\n)\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:Error|Exception|Fault|Failure))\s*[:：]/;

/** Node 风格堆栈帧：at fn (C:\path\foo.ts:42:17) / (foo.js:10)。 */
const NODE_FRAME_RE =
  /\(([^()\n]*?\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|java|go|rs|rb|php|cs|cpp|cc|c|h|hpp|vue|svelte|json|yaml|yml|toml|sql|sh|ps1)):(\d+)(?::\d+)?\)/;

/** 无括号的裸帧：at foo.ts:42。 */
const BARE_FRAME_RE =
  /(?:^|\n)\s*at\s+([^\s()\n]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|java|go|rs|rb|php|cs|cpp|cc|c|h|hpp|vue|svelte)):(\d+)(?::\d+)?/;

/** Python 风格堆栈帧：File "D:\work\app.py", line 18。 */
const PY_FRAME_RE = /File\s+"([^"]+\.(?:py))",\s*line\s+(\d+)/;

export interface ErrorLocation {
  file?: string;
  line?: number;
  errorType?: string;
}

/**
 * 从剪贴板文本里提取真实报错位置。提取不到的字段一律缺省，绝不编造。
 */
export function extractErrorLocation(text: string): ErrorLocation {
  const out: ErrorLocation = {};
  if (typeof text !== 'string' || text.length === 0) return out;

  const typeMatch = text.match(ERROR_TYPE_RE);
  if (typeMatch?.[1]) out.errorType = typeMatch[1];

  const frame = text.match(NODE_FRAME_RE) ?? text.match(BARE_FRAME_RE) ?? text.match(PY_FRAME_RE);
  if (frame?.[1] && frame[2] !== undefined) {
    out.file = frame[1];
    const line = Number.parseInt(frame[2], 10);
    if (Number.isInteger(line) && line > 0) out.line = line;
  }
  return out;
}

// ───────────────────────── 纯函数：纠结句式提取 ─────────────────────────

const TOKEN_SEP_RE =
  /[\s，。！？、；：,.!?;:（）()【】\[\]“”"'‘’「」<>《》~～…—\-]+/u;

const FILLER_PREFIXES = [
  '我在', '我们', '纠结', '到底', '应该', '选择', '比较', '对比', '一下',
  '我', '在', '该', '选', '要', '买', '用', '去', '吃', '看', '做', '换', '加', '挑',
];

/** 多字引导词：可用于在无空格中文长前缀里定位真正选项的起点。 */
const MULTI_CHAR_FILLERS = ['我在', '我们', '纠结', '到底', '应该', '选择', '比较', '对比', '一下'];

const TRAILING_PARTICLES = ['呢', '吗', '吧', '啊', '呀', '哦', '嘛', '呗', '嘞'];

function stripPrefixes(value: string): string {
  let out = value;
  let guard = 0;
  let changed = true;
  while (changed && guard < 8 && out.length > 0) {
    changed = false;
    guard += 1;
    for (const pre of FILLER_PREFIXES) {
      if (out.length > pre.length && out.startsWith(pre)) {
        out = out.slice(pre.length);
        changed = true;
        break;
      }
    }
  }
  return out;
}

function cleanOption(raw: string): string {
  let s = raw.trim();
  // 去掉首尾非字母/数字字符（标点、引号等）。
  s = s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

  s = stripPrefixes(s);

  // 无空格中文长前缀（如「这个方案到底选React」）：在多字引导词之后切开，再剥一次前缀。
  let cut = -1;
  for (const pre of MULTI_CHAR_FILLERS) {
    const idx = s.lastIndexOf(pre);
    if (idx >= 0 && idx + pre.length < s.length) {
      cut = Math.max(cut, idx + pre.length);
    }
  }
  if (cut > 0) s = stripPrefixes(s.slice(cut));

  // 尾部语气词。
  let guard = 0;
  let changed = true;
  while (changed && guard < 8 && s.length > 0) {
    changed = false;
    guard += 1;
    for (const suf of TRAILING_PARTICLES) {
      if (s.length > suf.length && s.endsWith(suf)) {
        s = s.slice(0, -suf.length);
        changed = true;
        break;
      }
    }
  }
  return s;
}

/**
 * 提取「选 A 还是 B」「A 和 B 哪个好」里的两个选项；提取不到返回 null。
 */
export function extractDilemma(text: string): [string, string] | null {
  if (typeof text !== 'string' || text.length === 0) return null;

  const marker = text.indexOf('还是');
  if (marker >= 0) {
    const before = text.slice(0, marker);
    const after = text.slice(marker + 2);
    const leftRaw = before.split(TOKEN_SEP_RE).filter((part) => part.length > 0).pop() ?? '';
    const rightRaw = after.split(TOKEN_SEP_RE).filter((part) => part.length > 0)[0] ?? '';
    const left = cleanOption(leftRaw);
    const right = cleanOption(rightRaw);
    if (left.length > 0 && right.length > 0 && left.length <= 40 && right.length <= 40) {
      return [left, right];
    }
  }

  const m = text.match(
    /([\p{L}\p{N}_.\-+#]{1,24})\s*[和与]\s*([\p{L}\p{N}_.\-+#]{1,24})\s*(?:哪个|哪家|哪种|哪个好|更好|区别|对比|选|划算|值得|还是)/u,
  );
  if (m) {
    const left = cleanOption(m[1] ?? '');
    const right = cleanOption(m[2] ?? '');
    if (left.length > 0 && right.length > 0) return [left, right];
  }
  return null;
}

const DILEMMA_KEYWORD_RE =
  /纠结|二选一|选哪个|选啥|选什么|到底选|怎么选|哪个更好|哪个好|哪个更|对比一下|比较一下|对比|比较/;

function isDilemmaText(text: string): boolean {
  if (extractDilemma(text)) return true;
  return DILEMMA_KEYWORD_RE.test(text);
}

// ───────────────────────── 纯函数：URL 提取 ─────────────────────────

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'`）)】\]]+/i;

export function extractUrl(text: string): string | undefined {
  const match = text.match(URL_RE);
  if (!match) return undefined;
  return match[0].replace(/[.,;:!?。，；：！？'")\]\}>]+$/u, '');
}

// ───────────────────────── 纯函数：分类入口 ─────────────────────────

/**
 * 对剪贴板文本做本地正则分类。
 * - 长度 <= 15 字符一律 null（契约 5.6 的门槛，纯函数自身也守住）；
 * - 报错堆栈优先（含错误类型或真实文件:行号）；
 * - 其次纠结句式；
 * - 其余长文本（含 URL）归为长内容。
 */
export function classifyClipboardText(text: string): FactKind | null {
  if (typeof text !== 'string' || text.length <= CLIPBOARD_MIN_CHARS) return null;

  const location = extractErrorLocation(text);
  if (location.errorType || location.file) return 'CLIPBOARD_ERROR_STACK';

  if (isDilemmaText(text)) return 'CLIPBOARD_DECISION_DILEMMA';

  return 'CLIPBOARD_LONG_CONTENT';
}

// ───────────────────────── FactEvent 构造 ─────────────────────────

function buildClipboardFact(
  ctx: SensorContext,
  text: string,
  kind: FactKind,
): FactEvent {
  const ts = ctx.clock();
  const fields: FactFields = { charCount: text.length };
  let hazard: HazardLevel = 'none';
  let summary: string;

  if (kind === 'CLIPBOARD_ERROR_STACK') {
    const location = extractErrorLocation(text);
    if (location.file) fields.file = location.file;
    if (location.line !== undefined) fields.line = location.line;
    if (location.errorType) fields.errorType = location.errorType;
    fields.message = truncate(text, 600);
    // 契约 5.2：剪贴板报错堆栈不是高危，hazard 必须是 elevated（grok 可以吓唬）。
    hazard = 'elevated';
    const locationPart = [
      location.errorType,
      location.file ? `${location.file}${location.line !== undefined ? `:${location.line}` : ''}` : '',
    ]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ');
    summary = `剪贴板检测到报错堆栈${locationPart ? `：${locationPart}` : ''}`;
  } else if (kind === 'CLIPBOARD_LONG_CONTENT') {
    const url = extractUrl(text);
    if (url) fields.url = url;
    summary = url
      ? `剪贴板长文本包含链接：${url}`
      : `剪贴板复制了 ${text.length} 字符的长文本`;
  } else {
    const dilemma = extractDilemma(text);
    if (dilemma) fields.dilemma = dilemma;
    summary = dilemma
      ? `剪贴板出现纠结句式：${dilemma[0]} 还是 ${dilemma[1]}`
      : '剪贴板出现对比/纠结句式';
  }

  return {
    id: newId('fact'),
    ts,
    source: 'clipboard',
    kind,
    hazard,
    summary,
    fields,
  };
}

// ───────────────────────── 默认 PowerShell 读取器 ─────────────────────────

const CLIPBOARD_PS_SCRIPT = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  try {
    $t = Get-Clipboard -Raw
    if ($null -eq $t) { $t = '' }
    $o = [pscustomobject]@{ text = [string]$t }
    $o | ConvertTo-Json -Compress -Depth 2
  } catch {
    [pscustomobject]@{ text = ''; error = $_.Exception.Message } | ConvertTo-Json -Compress
  }
  Start-Sleep -Milliseconds 800
}
`;

/**
 * 默认 PS 读取子进程：每轮把剪贴板文本通过 onText 回调推给传感器。
 * 生命周期由传感器按 clipboardWatch 开关懒启动/停止，保证关闭时完全不读取。
 */
function createDefaultClipboardStream(
  log: SensorContext['log'],
  onText: (text: string) => void,
): PsJsonStream {
  return startPowerShellJsonStream({
    label: 'clipboard',
    log,
    script: CLIPBOARD_PS_SCRIPT,
    onLine: (value) => {
      if (isJsonObject(value) && typeof value.text === 'string') {
        onText(value.text);
      }
    },
  });
}

// ───────────────────────── 传感器工厂 ─────────────────────────

export function createClipboardSensor(
  ctx: SensorContext,
  options: ClipboardSensorOptions = {},
): Sensor {
  const log = ctx.log.child('clipboard');
  const intervalMs =
    typeof options.intervalMs === 'number' && options.intervalMs > 0
      ? options.intervalMs
      : DEFAULT_CLIPBOARD_INTERVAL_MS;

  const injectedReader: ClipboardReader | null =
    typeof options.readText === 'function' ? options.readText : null;
  let latestText: string | null = null;
  let stream: PsJsonStream | null = null;
  // 注入读取器优先；默认实现读 PS 子进程缓存的最新文本。
  const reader: ClipboardReader = injectedReader ?? (() => latestText);

  const startDefaultStream = (): void => {
    if (injectedReader || stream) return;
    stream = createDefaultClipboardStream(log, (text) => {
      latestText = text;
    });
  };

  const stopDefaultStream = (): void => {
    if (!stream) return;
    try {
      stream.stop();
    } catch (err) {
      log.warn('停止剪贴板 PowerShell 子进程失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    stream = null;
    latestText = null;
  };

  let timer: NodeJS.Timeout | null = null;
  let lastHash: string | null = null;
  let started = false;
  let stopped = false;

  const emitFact = (fact: FactEvent): void => {
    try {
      ctx.bus.emitFact(fact);
    } catch (err) {
      log.error('剪贴板事实写入总线失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const poll = (): void => {
    if (stopped) return;

    // 契约 5.6：开关关闭时不读取、不产出（必须在调用 reader 之前判断）。
    let settings: ReturnType<SensorContext['getSettings']>;
    try {
      settings = ctx.getSettings();
    } catch (err) {
      log.warn('读取设置失败，本轮跳过剪贴板采集', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (settings?.clipboardWatch === false) {
      // 关闭时不仅不调用 reader，还要停掉默认 PS 读取子进程，确保完全不碰剪贴板。
      stopDefaultStream();
      return;
    }

    // 开启状态：默认实现懒启动 PS 子进程（注入 reader 时无此步骤）。
    startDefaultStream();

    let text: string | null;
    try {
      text = reader();
    } catch (err) {
      log.warn('读取剪贴板失败，本轮跳过', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (typeof text !== 'string') return;

    // 哈希去重：内容没变不重复产出。
    const hash = createHash('sha256').update(text, 'utf8').digest('hex');
    if (hash === lastHash) return;
    lastHash = hash;

    if (text.length <= CLIPBOARD_MIN_CHARS) return;

    const kind = classifyClipboardText(text);
    if (!kind) return;

    try {
      emitFact(buildClipboardFact(ctx, text, kind));
    } catch (err) {
      log.error('构造剪贴板事实失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return {
    id: 'clipboard',

    start(): void {
      if (started || stopped) return;
      started = true;
      try {
        timer = setInterval(poll, intervalMs);
      } catch (err) {
        // 启动失败只记日志并降级为缺席，绝不让进程崩溃。
        log.error('剪贴板传感器启动失败，已降级为缺席', {
          error: err instanceof Error ? err.message : String(err),
        });
        timer = null;
      }
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      stopDefaultStream();
    },
  };
}
