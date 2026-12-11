/**
 * 冷却阀门与免打扰（方案 8.2，契约 5.1）。
 *
 * 数值口径（写死，见 BACKEND-CONTRACT.md 5.1）：
 * - group_debate：每 90 分钟最多主动 1 次。
 * - solo_probe / 外部软件提醒（APP_UNREAD_CHANGED）：全局冷却 20 分钟，同类事件 45 分钟。
 * - PANIC_CLEAR：立即进入 60 分钟免打扰（DND），期间所有事实触发的演出一律拦截。
 * - chatterLevel 倍率 quiet×2 / balanced×1 / lively×0.5，作用于上述三个**主动冷却时长**；
 *   DND 是用户一键清场的硬免打扰，固定 60 分钟，不随搭话频率缩放（后端口径，已在报告说明）。
 * - 用户主动交互（ACTOR_CLICKED / ACTION_CLICKED / TEXT_DROPPED / SCRIPT_DISMISSED）
 *   不经过本阀门，由 director 直接放行。
 *
 * 本模块只做纯状态判定，不碰 bus、不碰时钟（now 由调用方注入，测试用假时钟）。
 */

import type { StageSettings } from '@dsh-stage/protocol';

export interface CooldownConfig {
  /** group_debate 每 90 分钟最多主动 1 次。 */
  groupDebateMs: number;
  /** solo_probe / 外部软件提醒：全局冷却 20 分钟。 */
  probeGlobalMs: number;
  /** solo_probe / 外部软件提醒：同类事件冷却 45 分钟。 */
  probeSameKindMs: number;
  /** 一键清场（PANIC_CLEAR）后免打扰 60 分钟。 */
  dndMs: number;
}

export const DEFAULT_COOLDOWN: Readonly<CooldownConfig> = Object.freeze({
  groupDebateMs: 90 * 60_000,
  probeGlobalMs: 20 * 60_000,
  probeSameKindMs: 45 * 60_000,
  dndMs: 60 * 60_000,
});

/** 主动搭话频率对冷却的倍率（方案未给数值，由后端定义并写进文档）。 */
export const CHATTER_MULTIPLIER: Readonly<Record<StageSettings['chatterLevel'], number>> = Object.freeze({
  quiet: 2,
  balanced: 1,
  lively: 0.5,
});

export type CooldownGateKind = 'group_debate' | 'probe';

export type CooldownVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'dnd' | 'cooldown_group_debate' | 'cooldown_probe_global' | 'cooldown_probe_kind' };

export interface CooldownSnapshot {
  dndUntil: number;
  lastGroupDebateAt: number | null;
  lastProbeAt: number | null;
  lastProbeByKindAt: Record<string, number>;
}

export interface CooldownGate {
  /** 只判定，不改状态。 */
  check(kind: CooldownGateKind, eventKey: string, now: number): CooldownVerdict;
  /** 判定通过后调用，记录本次触发时间。 */
  commit(kind: CooldownGateKind, eventKey: string, now: number): void;
  /** 进入免打扰，返回截止时间。 */
  startDnd(now: number): number;
  isDnd(now: number): boolean;
  snapshot(): CooldownSnapshot;
  reset(): void;
}

export function createCooldownGate(
  config?: Partial<CooldownConfig>,
  chatterLevel?: () => StageSettings['chatterLevel'],
): CooldownGate {
  const cfg: CooldownConfig = { ...DEFAULT_COOLDOWN, ...(config ?? {}) };
  const getLevel: () => StageSettings['chatterLevel'] = chatterLevel ?? (() => 'balanced');

  let dndUntil = 0;
  let lastGroupDebateAt: number | null = null;
  let lastProbeAt: number | null = null;
  const lastProbeByKindAt: Record<string, number> = {};

  /** 当前搭话频率下的主动冷却时长（倍率只作用于主动冷却，不作用于 DND）。 */
  function scaled(baseMs: number): number {
    const mult = CHATTER_MULTIPLIER[getLevel()] ?? 1;
    return baseMs * mult;
  }

  function check(kind: CooldownGateKind, eventKey: string, now: number): CooldownVerdict {
    // 1) 免打扰优先级最高：PANIC_CLEAR 后 60 分钟内全部拦截。
    if (now < dndUntil) {
      return { allowed: false, reason: 'dnd' };
    }

    if (kind === 'group_debate') {
      if (
        lastGroupDebateAt !== null &&
        now - lastGroupDebateAt < scaled(cfg.groupDebateMs)
      ) {
        return { allowed: false, reason: 'cooldown_group_debate' };
      }
      return { allowed: true };
    }

    // 2) probe：先查全局冷却（任意 probe 事件共享），再查同类冷却。
    if (lastProbeAt !== null && now - lastProbeAt < scaled(cfg.probeGlobalMs)) {
      return { allowed: false, reason: 'cooldown_probe_global' };
    }
    const lastKindAt = lastProbeByKindAt[eventKey];
    if (lastKindAt !== undefined && now - lastKindAt < scaled(cfg.probeSameKindMs)) {
      return { allowed: false, reason: 'cooldown_probe_kind' };
    }
    return { allowed: true };
  }

  function commit(kind: CooldownGateKind, eventKey: string, now: number): void {
    if (kind === 'group_debate') {
      lastGroupDebateAt = now;
      return;
    }
    lastProbeAt = now;
    lastProbeByKindAt[eventKey] = now;
  }

  function startDnd(now: number): number {
    dndUntil = now + cfg.dndMs;
    return dndUntil;
  }

  function isDnd(now: number): boolean {
    return now < dndUntil;
  }

  function snapshot(): CooldownSnapshot {
    return {
      dndUntil,
      lastGroupDebateAt,
      lastProbeAt,
      lastProbeByKindAt: { ...lastProbeByKindAt },
    };
  }

  function reset(): void {
    dndUntil = 0;
    lastGroupDebateAt = null;
    lastProbeAt = null;
    for (const key of Object.keys(lastProbeByKindAt)) {
      delete lastProbeByKindAt[key];
    }
  }

  return { check, commit, startDnd, isDnd, snapshot, reset };
}
