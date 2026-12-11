/**
 * window-tray-model.test.ts — 托盘菜单模型与 SETTINGS_CHANGED 纯 reducer。
 * 重点：任何设置改动都必须产出完整 5 字段 settings（PROTOCOL §7.3）。
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_STAGE_SETTINGS } from '@dsh-stage/protocol';
import {
  applyTrayAction,
  buildTrayModel,
  CHATTER_OPTIONS,
  TRAY_IDS,
  type TrayItem,
} from '../src/window/tray-model';

function flatten(items: readonly TrayItem[]): TrayItem[] {
  const out: TrayItem[] = [];
  for (const item of items) {
    out.push(item);
    if (item.children) out.push(...flatten(item.children));
  }
  return out;
}

describe('tray-model 菜单结构', () => {
  const model = buildTrayModel(DEFAULT_STAGE_SETTINGS);
  const all = flatten(model.items);
  const ids = new Set(all.map((i) => i.id));

  it('覆盖 5 个设置字段对应的菜单项', () => {
    expect(ids.has(TRAY_IDS.alwaysOnTop)).toBe(true);
    expect(ids.has(TRAY_IDS.edgeAutoHide)).toBe(true);
    expect(ids.has(TRAY_IDS.silentMotionOnly)).toBe(true);
    expect(ids.has(TRAY_IDS.chatterLevel)).toBe(true);
    expect(ids.has(TRAY_IDS.clipboardWatch)).toBe(true);
  });

  it('包含「休息一小时」与「立即清场」', () => {
    expect(ids.has(TRAY_IDS.restOneHour)).toBe(true);
    expect(ids.has(TRAY_IDS.panicClear)).toBe(true);
  });

  it('搭话频率三档且默认 balanced 勾选', () => {
    const chatter = all.find((i) => i.id === TRAY_IDS.chatterLevel);
    expect(chatter?.kind).toBe('submenu');
    const checked = CHATTER_OPTIONS.map((o) => ({
      value: o.value,
      checked: all.find((i) => i.id === o.id)?.checked,
    }));
    expect(checked).toEqual([
      { value: 'quiet', checked: false },
      { value: 'balanced', checked: true },
      { value: 'lively', checked: false },
    ]);
  });

  it('默认设置下布尔项勾选态正确', () => {
    const byId = new Map(all.map((i) => [i.id, i]));
    expect(byId.get(TRAY_IDS.alwaysOnTop)?.checked).toBe(true);
    expect(byId.get(TRAY_IDS.edgeAutoHide)?.checked).toBe(true);
    expect(byId.get(TRAY_IDS.silentMotionOnly)?.checked).toBe(false);
    expect(byId.get(TRAY_IDS.clipboardWatch)?.checked).toBe(true);
  });
});

describe('tray-model applyTrayAction', () => {
  it('翻转 alwaysOnTop 并返回完整 5 字段', () => {
    const result = applyTrayAction(DEFAULT_STAGE_SETTINGS, TRAY_IDS.alwaysOnTop);
    expect(result.kind).toBe('settings');
    if (result.kind !== 'settings') throw new Error('expected settings');
    expect(result.settings).toEqual({ ...DEFAULT_STAGE_SETTINGS, alwaysOnTop: false });
    expect(Object.keys(result.settings).sort()).toEqual(
      ['alwaysOnTop', 'chatterLevel', 'clipboardWatch', 'edgeAutoHide', 'silentMotionOnly'].sort(),
    );
  });

  it('其余四个布尔开关各自翻转且不丢字段', () => {
    const cases: Array<[string, keyof typeof DEFAULT_STAGE_SETTINGS, unknown]> = [
      [TRAY_IDS.edgeAutoHide, 'edgeAutoHide', false],
      [TRAY_IDS.silentMotionOnly, 'silentMotionOnly', true],
      [TRAY_IDS.clipboardWatch, 'clipboardWatch', false],
    ];
    for (const [id, key, expected] of cases) {
      const r = applyTrayAction(DEFAULT_STAGE_SETTINGS, id);
      expect(r.kind).toBe('settings');
      if (r.kind === 'settings') {
        expect(r.settings[key]).toBe(expected);
        expect(Object.keys(r.settings)).toHaveLength(5);
      }
    }
  });

  it('切换搭话频率到 lively', () => {
    const r = applyTrayAction(DEFAULT_STAGE_SETTINGS, TRAY_IDS.chatterLively);
    expect(r.kind).toBe('settings');
    if (r.kind === 'settings') expect(r.settings.chatterLevel).toBe('lively');
  });

  it('休息一小时与立即清场都映射为 panic（PANIC_CLEAR）', () => {
    expect(applyTrayAction(DEFAULT_STAGE_SETTINGS, TRAY_IDS.restOneHour)).toEqual({ kind: 'panic' });
    expect(applyTrayAction(DEFAULT_STAGE_SETTINGS, TRAY_IDS.panicClear)).toEqual({ kind: 'panic' });
  });

  it('显示/退出/未知 id 分派正确', () => {
    expect(applyTrayAction(DEFAULT_STAGE_SETTINGS, TRAY_IDS.showWindow)).toEqual({ kind: 'show' });
    expect(applyTrayAction(DEFAULT_STAGE_SETTINGS, TRAY_IDS.quit)).toEqual({ kind: 'quit' });
    expect(applyTrayAction(DEFAULT_STAGE_SETTINGS, 'nope')).toEqual({ kind: 'none' });
  });

  it('返回对象与入参隔离（改返回值不污染当前设置）', () => {
    const current = { ...DEFAULT_STAGE_SETTINGS };
    const r = applyTrayAction(current, TRAY_IDS.alwaysOnTop);
    if (r.kind === 'settings') r.settings.alwaysOnTop = 'mutated' as unknown as boolean;
    expect(current.alwaysOnTop).toBe(true);
  });
});
