/**
 * hotkey.ts — 清场热键常量、解析/归一化、禁用组合、注册状态机（纯逻辑，不 import Tauri）。
 *
 * 契约 §5.6 + PROTOCOL §9.2：
 * - 唯一指定组合：Ctrl+Alt+Shift+P（P = Panic）；
 * - 禁止 Alt+Esc（Windows 自带窗口切换，全局注册会冲突/失效）；
 * - 备选 Ctrl+Alt+Shift+X；主组合注册失败再试备选，都失败则降级为窗口内按钮并提示；
 * - 触发后：本地清场 + 发 STAGE_EVENT{PANIC_CLEAR}。
 *
 * 本模块只做字符串/状态机；真正注册在 tauri-hotkey.ts（invoke 插件 IPC）。
 */

import type { StageEventMessage } from '@dsh-stage/protocol';

/** 用户可见的主热键（契约冻结写法）。 */
export const PANIC_HOTKEY = 'Ctrl+Alt+Shift+P' as const;
/** PROTOCOL §9.2 允许的备选组合。 */
export const PANIC_HOTKEY_FALLBACK = 'Ctrl+Alt+Shift+X' as const;
/** 明确禁止的系统占用组合（禁止 Alt+Esc）。 */
export const FORBIDDEN_HOTKEYS: readonly string[] = ['Alt+Esc'] as const;
/** 热键触发后映射到的协议事件。 */
export const PANIC_HOTKEY_ACTION = 'PANIC_CLEAR' as const;

export type ModifierToken = 'Ctrl' | 'Alt' | 'Shift' | 'Super';

export interface ParsedAccelerator {
  modifiers: ModifierToken[];
  /** 主键，大写形式，如 'P' / 'Esc'。 */
  key: string;
  /** 规范化展示串，固定顺序 Ctrl+Alt+Shift+Super+Key。 */
  canonical: string;
}

const MODIFIER_ALIASES: Record<string, ModifierToken> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  win: 'Super',
  super: 'Super',
  meta: 'Super',
  cmd: 'Super',
  command: 'Super',
};

const MODIFIER_ORDER: Record<ModifierToken, number> = {
  Ctrl: 0,
  Alt: 1,
  Shift: 2,
  Super: 3,
};

/** 常见命名键（大小写不敏感匹配）；单字符键（字母/数字/标点）无需在此。 */
const NAMED_KEYS_LOWER = new Set([
  'esc',
  'escape',
  'space',
  'tab',
  'enter',
  'return',
  'backspace',
  'delete',
  'del',
  'insert',
  'ins',
  'home',
  'end',
  'pageup',
  'pagedown',
  'arrowup',
  'arrowdown',
  'arrowleft',
  'arrowright',
  'up',
  'down',
  'left',
  'right',
  'capslock',
  'printscreen',
  'scrolllock',
  'numlock',
  'pause',
  'contextmenu',
  'menu',
]);

function normalizeKeyToken(raw: string): string {
  const key = raw.trim();
  const lower = key.toLowerCase();
  if (lower === 'esc' || lower === 'escape') return 'Esc';
  if (/^[a-z]$/i.test(key)) return key.toUpperCase();
  return key;
}

/** 拒绝明显不是按键的 token（如 "garbage"），避免把任意字符串当成快捷键。 */
function isValidKey(key: string): boolean {
  if (key.length === 1) return true; // 字母 / 数字 / 标点
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return true;
  return NAMED_KEYS_LOWER.has(key.toLowerCase());
}

/**
 * 解析快捷键字符串；非法（无主键/空串/未知修饰键）返回 null，绝不抛。
 * 大小写、空格、修饰键顺序不敏感。
 */
export function parseAccelerator(input: string | null | undefined): ParsedAccelerator | null {
  if (typeof input !== 'string') return null;
  const tokens = input
    .split('+')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;

  const modifiers: ModifierToken[] = [];
  let key: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower in MODIFIER_ALIASES) {
      const mod = MODIFIER_ALIASES[lower];
      if (!modifiers.includes(mod)) modifiers.push(mod);
    } else if (key === null) {
      const normalized = normalizeKeyToken(token);
      if (!isValidKey(normalized)) return null;
      key = normalized;
    } else {
      // 出现第二个非修饰键，非法。
      return null;
    }
  }

  if (key === null || key.length === 0) return null;
  modifiers.sort((a, b) => MODIFIER_ORDER[a] - MODIFIER_ORDER[b]);
  return {
    modifiers,
    key,
    canonical: [...modifiers, key].join('+'),
  };
}

/** 规范化为展示串；非法输入返回空串。 */
export function normalizeAccelerator(input: string): string {
  return parseAccelerator(input)?.canonical ?? '';
}

/** 是否为被禁止的系统组合（当前仅 Alt+Esc；顺序/大小写不敏感）。 */
export function isForbiddenAccelerator(input: string): boolean {
  const parsed = parseAccelerator(input);
  if (!parsed) return false;
  return (
    parsed.modifiers.length === 1 &&
    parsed.modifiers[0] === 'Alt' &&
    parsed.key === 'Esc'
  );
}

/** 是否就是清场热键（主组合，不含备选）。 */
export function isPanicAccelerator(input: string): boolean {
  const parsed = parseAccelerator(input);
  const target = parseAccelerator(PANIC_HOTKEY);
  if (!parsed || !target) return false;
  return parsed.canonical === target.canonical;
}

/**
 * 转成 tauri-plugin-global-shortcut / global-hotkey 解析器使用的线格式。
 * 该解析器以 `Control` 为规范修饰名；这里把 Ctrl 显式映射成 Control，
 * 避免不同解析器对 `Ctrl` 别名支持不一致导致注册失败。
 */
export function toPluginAccelerator(input: string): string {
  const parsed = parseAccelerator(input);
  if (!parsed) return input;
  const wireMods = parsed.modifiers.map((m) => (m === 'Ctrl' ? 'Control' : m));
  return [...wireMods, parsed.key].join('+');
}

/** 注册尝试顺序：主组合 → 备选（去重、去禁止项）。 */
export function planHotkeyRegistration(
  primary: string = PANIC_HOTKEY,
  fallback: string = PANIC_HOTKEY_FALLBACK,
): { attempts: string[]; primary: string; fallback: string | null } {
  const attempts: string[] = [];
  for (const candidate of [primary, fallback]) {
    if (!candidate || isForbiddenAccelerator(candidate)) continue;
    const normalized = normalizeAccelerator(candidate);
    if (normalized && !attempts.includes(normalized)) attempts.push(normalized);
  }
  return {
    attempts,
    primary: normalizeAccelerator(primary),
    fallback: fallback && !isForbiddenAccelerator(fallback) ? normalizeAccelerator(fallback) : null,
  };
}

export type HotkeyRegState =
  | 'idle'
  | 'registering'
  | 'registered'
  | 'fallback-registered'
  | 'degraded';

export type HotkeyRegEvent =
  | { type: 'start'; accelerator: string }
  | { type: 'registered'; accelerator: string; usedFallback: boolean }
  | { type: 'degrade'; reason: string }
  | { type: 'reset' };

export function initHotkeyReg(): HotkeyRegState {
  return 'idle';
}

export function reduceHotkeyReg(state: HotkeyRegState, event: HotkeyRegEvent): HotkeyRegState {
  switch (event.type) {
    case 'start':
      return 'registering';
    case 'registered':
      return event.usedFallback ? 'fallback-registered' : 'registered';
    case 'degrade':
      return 'degraded';
    case 'reset':
      return 'idle';
    default:
      return state;
  }
}

/** 注册结果分类：主/备成功，或全部失败需降级。 */
export function classifyRegistrationOutcome(
  primaryOk: boolean,
  fallbackOk: boolean,
): { state: HotkeyRegState; usedFallback: boolean } {
  if (primaryOk) return { state: 'registered', usedFallback: false };
  if (fallbackOk) return { state: 'fallback-registered', usedFallback: true };
  return { state: 'degraded', usedFallback: false };
}

/** 热键触发时要发送的协议事件（无载荷）。 */
export function buildPanicClearEvent(): StageEventMessage {
  return { type: 'STAGE_EVENT', event: PANIC_HOTKEY_ACTION };
}
