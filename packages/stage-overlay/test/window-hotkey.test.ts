/**
 * window-hotkey.test.ts — 清场热键常量、解析、禁用组合、注册状态机。
 */

import { describe, expect, it } from 'vitest';
import {
  buildPanicClearEvent,
  classifyRegistrationOutcome,
  FORBIDDEN_HOTKEYS,
  initHotkeyReg,
  isForbiddenAccelerator,
  isPanicAccelerator,
  normalizeAccelerator,
  PANIC_HOTKEY,
  PANIC_HOTKEY_FALLBACK,
  parseAccelerator,
  planHotkeyRegistration,
  reduceHotkeyReg,
  toPluginAccelerator,
} from '../src/window/hotkey';

describe('hotkey 常量与解析', () => {
  it('主组合冻结为 Ctrl+Alt+Shift+P，备选 X', () => {
    expect(PANIC_HOTKEY).toBe('Ctrl+Alt+Shift+P');
    expect(PANIC_HOTKEY_FALLBACK).toBe('Ctrl+Alt+Shift+X');
    expect(FORBIDDEN_HOTKEYS).toContain('Alt+Esc');
  });

  it('大小写/空格/顺序不敏感，规范化为固定顺序', () => {
    expect(normalizeAccelerator('ctrl + alt + shift + p')).toBe('Ctrl+Alt+Shift+P');
    expect(normalizeAccelerator('P+Shift+Alt+Ctrl')).toBe('Ctrl+Alt+Shift+P');
    expect(parseAccelerator('Control+Alt+Shift+P')?.canonical).toBe('Ctrl+Alt+Shift+P');
  });

  it('非法输入返回 null/空串，不抛', () => {
    expect(parseAccelerator('')).toBeNull();
    expect(parseAccelerator('Ctrl+Alt')).toBeNull();
    expect(parseAccelerator(null)).toBeNull();
    expect(normalizeAccelerator('garbage')).toBe('');
  });

  it('识别清场热键（含等价写法），不误判其他组合', () => {
    expect(isPanicAccelerator('Ctrl+Alt+Shift+P')).toBe(true);
    expect(isPanicAccelerator('ctrl+alt+shift+p')).toBe(true);
    expect(isPanicAccelerator('Ctrl+Alt+Shift+X')).toBe(false);
    expect(isPanicAccelerator('Ctrl+Shift+P')).toBe(false);
  });

  it('禁止 Alt+Esc（顺序/大小写不敏感），但不禁止 Ctrl+Alt+Esc', () => {
    expect(isForbiddenAccelerator('Alt+Esc')).toBe(true);
    expect(isForbiddenAccelerator('esc+alt')).toBe(true);
    expect(isForbiddenAccelerator('ALT+ESCAPE')).toBe(true);
    expect(isForbiddenAccelerator('Ctrl+Alt+Esc')).toBe(false);
    expect(isForbiddenAccelerator('Ctrl+Alt+Shift+P')).toBe(false);
  });

  it('转插件线格式：Ctrl 映射为 Control', () => {
    expect(toPluginAccelerator('Ctrl+Alt+Shift+P')).toBe('Control+Alt+Shift+P');
    expect(toPluginAccelerator('Ctrl+Alt+Shift+X')).toBe('Control+Alt+Shift+X');
  });
});

describe('hotkey 注册计划与状态机', () => {
  it('尝试顺序为主组合→备选，去重且排除禁止项', () => {
    const plan = planHotkeyRegistration();
    expect(plan.attempts).toEqual(['Ctrl+Alt+Shift+P', 'Ctrl+Alt+Shift+X']);
    expect(plan.primary).toBe('Ctrl+Alt+Shift+P');
  });

  it('主组合成功 → registered；备选成功 → fallback-registered；都失败 → degraded', () => {
    expect(classifyRegistrationOutcome(true, false)).toEqual({ state: 'registered', usedFallback: false });
    expect(classifyRegistrationOutcome(false, true)).toEqual({ state: 'fallback-registered', usedFallback: true });
    expect(classifyRegistrationOutcome(false, false)).toEqual({ state: 'degraded', usedFallback: false });
  });

  it('reducer 状态流转', () => {
    let s = initHotkeyReg();
    expect(s).toBe('idle');
    s = reduceHotkeyReg(s, { type: 'start', accelerator: PANIC_HOTKEY });
    expect(s).toBe('registering');
    s = reduceHotkeyReg(s, { type: 'registered', accelerator: PANIC_HOTKEY, usedFallback: false });
    expect(s).toBe('registered');
    s = reduceHotkeyReg(s, { type: 'degrade', reason: 'taken' });
    expect(s).toBe('degraded');
    s = reduceHotkeyReg(s, { type: 'reset' });
    expect(s).toBe('idle');
  });

  it('触发事件为无载荷 PANIC_CLEAR', () => {
    expect(buildPanicClearEvent()).toEqual({ type: 'STAGE_EVENT', event: 'PANIC_CLEAR' });
  });
});
