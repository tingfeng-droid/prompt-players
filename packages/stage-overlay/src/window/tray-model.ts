/**
 * tray-model.ts — 托盘菜单的声明式模型 + 纯 reducer（不 import Tauri）。
 *
 * 契约 §5.5：菜单项对应 StageSettings 的 5 个字段
 * （alwaysOnTop / edgeAutoHide / silentMotionOnly / chatterLevel / clipboardWatch）
 * 与「休息一小时」；任何设置改动都必须产出**完整 5 字段** settings，
 * 由 glue 经 STAGE_EVENT{event:'SETTINGS_CHANGED', payload:{settings}} 回传后端。
 *
 * 本模块只描述菜单结构与「点了某项后状态怎么变」；真正用 Tauri Menu/TrayIcon 建原生菜单
 * 在 tauri-tray.ts。这样菜单模型可单测，不依赖 Tauri 运行时。
 */

import { DEFAULT_STAGE_SETTINGS, type StageSettings } from '@dsh-stage/protocol';

export type ChatterLevel = StageSettings['chatterLevel'];

export type TrayItemKind = 'check' | 'action' | 'separator' | 'submenu';

export interface TrayItem {
  id: string;
  kind: TrayItemKind;
  label: string;
  checked?: boolean;
  enabled?: boolean;
  children?: TrayItem[];
}

export interface TrayModel {
  items: TrayItem[];
}

/** 托盘项稳定 id（glue 据此分派，测试据此断言）。 */
export const TRAY_IDS = {
  alwaysOnTop: 'settings.alwaysOnTop',
  edgeAutoHide: 'settings.edgeAutoHide',
  silentMotionOnly: 'settings.silentMotionOnly',
  chatterLevel: 'settings.chatterLevel',
  chatterQuiet: 'settings.chatterLevel.quiet',
  chatterBalanced: 'settings.chatterLevel.balanced',
  chatterLively: 'settings.chatterLevel.lively',
  clipboardWatch: 'settings.clipboardWatch',
  restOneHour: 'action.restOneHour',
  panicClear: 'action.panicClear',
  showWindow: 'action.showWindow',
  quit: 'action.quit',
} as const;

export interface ChatterOption {
  value: ChatterLevel;
  id: string;
  label: string;
}

/** 主动搭话频率三档（倍率口径见 PROTOCOL §10.3：quiet×2 / balanced×1 / lively×0.5）。 */
export const CHATTER_OPTIONS: readonly ChatterOption[] = [
  { value: 'quiet', id: TRAY_IDS.chatterQuiet, label: '安静（冷却 ×2）' },
  { value: 'balanced', id: TRAY_IDS.chatterBalanced, label: '均衡（默认）' },
  { value: 'lively', id: TRAY_IDS.chatterLively, label: '活泼（冷却 ×0.5）' },
] as const;

const BOOLEAN_SETTING_IDS: Readonly<Record<string, keyof StageSettings>> = {
  [TRAY_IDS.alwaysOnTop]: 'alwaysOnTop',
  [TRAY_IDS.edgeAutoHide]: 'edgeAutoHide',
  [TRAY_IDS.silentMotionOnly]: 'silentMotionOnly',
  [TRAY_IDS.clipboardWatch]: 'clipboardWatch',
};

/** 由当前设置构建声明式托盘菜单模型（每次设置变更后重建，保证勾选态最新）。 */
export function buildTrayModel(settings: StageSettings): TrayModel {
  const chatterChildren: TrayItem[] = CHATTER_OPTIONS.map((option) => ({
    id: option.id,
    kind: 'check',
    label: option.label,
    checked: settings.chatterLevel === option.value,
  }));

  const items: TrayItem[] = [
    { id: TRAY_IDS.alwaysOnTop, kind: 'check', label: '始终置顶', checked: settings.alwaysOnTop },
    { id: TRAY_IDS.edgeAutoHide, kind: 'check', label: '贴边自动隐藏', checked: settings.edgeAutoHide },
    {
      id: TRAY_IDS.silentMotionOnly,
      kind: 'check',
      label: '纯动作静音（不弹气泡）',
      checked: settings.silentMotionOnly,
    },
    {
      id: TRAY_IDS.chatterLevel,
      kind: 'submenu',
      label: '主动搭话频率',
      children: chatterChildren,
    },
    { id: TRAY_IDS.clipboardWatch, kind: 'check', label: '监听剪贴板', checked: settings.clipboardWatch },
    { id: 'sep-1', kind: 'separator', label: '' },
    {
      id: TRAY_IDS.restOneHour,
      kind: 'action',
      label: '休息一小时（清场并免打扰 60 分钟）',
    },
    { id: TRAY_IDS.panicClear, kind: 'action', label: '立即清场（Ctrl+Alt+Shift+P）' },
    { id: 'sep-2', kind: 'separator', label: '' },
    { id: TRAY_IDS.showWindow, kind: 'action', label: '显示舞台' },
    { id: TRAY_IDS.quit, kind: 'action', label: '退出舞台' },
  ];

  return { items };
}

export type TrayActionResult =
  | { kind: 'settings'; settings: StageSettings }
  | { kind: 'panic' }
  | { kind: 'show' }
  | { kind: 'quit' }
  | { kind: 'none' };

function cloneSettings(settings: StageSettings): StageSettings {
  return {
    alwaysOnTop: settings.alwaysOnTop,
    edgeAutoHide: settings.edgeAutoHide,
    silentMotionOnly: settings.silentMotionOnly,
    chatterLevel: settings.chatterLevel,
    clipboardWatch: settings.clipboardWatch,
  };
}

/** 翻转一个布尔设置字段，返回完整 5 字段新对象（不修改入参）。 */
function flipBoolean(current: StageSettings, key: keyof StageSettings): StageSettings {
  const next = cloneSettings(current);
  switch (key) {
    case 'alwaysOnTop':
      next.alwaysOnTop = !current.alwaysOnTop;
      break;
    case 'edgeAutoHide':
      next.edgeAutoHide = !current.edgeAutoHide;
      break;
    case 'silentMotionOnly':
      next.silentMotionOnly = !current.silentMotionOnly;
      break;
    case 'clipboardWatch':
      next.clipboardWatch = !current.clipboardWatch;
      break;
    default:
      // 调用方只可能传入 4 个布尔键；防御性兜底，避免运行时写错字段。
      break;
  }
  return next;
}

/**
 * 纯 reducer：给定当前完整设置与被点菜单 id，返回下一步动作。
 * 任何 settings 结果都保证是完整 5 字段（不做字段级合并，符合 PROTOCOL §7.3）。
 */
export function applyTrayAction(current: StageSettings, actionId: string): TrayActionResult {
  // 布尔开关：翻转对应字段（flipBoolean 保证返回完整 5 字段）。
  const booleanKey = BOOLEAN_SETTING_IDS[actionId];
  if (booleanKey) {
    return { kind: 'settings', settings: flipBoolean(current, booleanKey) };
  }

  // 搭话频率三档。
  const chatter = CHATTER_OPTIONS.find((option) => option.id === actionId);
  if (chatter) {
    const next = cloneSettings(current);
    next.chatterLevel = chatter.value;
    return { kind: 'settings', settings: next };
  }

  switch (actionId) {
    case TRAY_IDS.restOneHour:
    case TRAY_IDS.panicClear:
      // 「休息一小时」与「立即清场」在协议层都落到 PANIC_CLEAR（后端 60 分钟 DND）。
      // 差异仅在本地提示文案；见 FRONTEND.md「待拍板」。
      return { kind: 'panic' };
    case TRAY_IDS.showWindow:
      return { kind: 'show' };
    case TRAY_IDS.quit:
      return { kind: 'quit' };
    default:
      return { kind: 'none' };
  }
}

/** 供 glue/测试使用的默认设置（协议冻结值）。 */
export function defaultTraySettings(): StageSettings {
  return cloneSettings(DEFAULT_STAGE_SETTINGS);
}
