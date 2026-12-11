/**
 * hit-test.ts — 命中矩形判定 + elementFromPoint 结果分类 + 穿透决策（纯逻辑）。
 *
 * 契约 §5.3：忽略鼠标事件后 webview 收不到 mousemove，glue 轮询得到 CSS 坐标后
 * 调 document.elementFromPoint()，再用本模块判定是否命中角色/气泡/按钮。
 *
 * 本模块不碰 DOM：真实 Element 由 dom.ts 适配成 HitNodeLike 后传入。
 */

import type { ActorId } from '@dsh-stage/protocol';
import type {
  CssPoint,
  CssRect,
  HitKind,
  HitNodeLike,
  HitResult,
  HitTarget,
} from './types';

const ACTOR_IDS: readonly ActorId[] = ['deepseek', 'claude', 'gpt', 'gemini', 'qwen', 'grok'];
const SLOT_VALUES = new Set<number>([1, 2, 3, 4, 5, 6]);

/** 点是否在 CSS 矩形内（含边界）。 */
export function pointInRect(point: CssPoint, rect: CssRect): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x <= rect.x + rect.width &&
    point.y <= rect.y + rect.height
  );
}

/**
 * 矩形命中：返回包含该点、优先级最高的目标；都不命中返回 null。
 * 同优先级时后注册者（数组靠后）胜出，符合「后渲染在上层」的直觉。
 */
export function hitTestRects(
  point: CssPoint,
  targets: readonly HitTarget[],
): HitTarget | null {
  let best: HitTarget | null = null;
  for (const target of targets) {
    if (!pointInRect(point, target.rect)) continue;
    if (best === null || (target.priority ?? 0) >= (best.priority ?? 0)) {
      best = target;
    }
  }
  return best;
}

export function isInteractiveKind(kind: HitKind): boolean {
  return kind === 'actor' || kind === 'bubble' || kind === 'quick-action' || kind === 'panel' || kind === 'chrome';
}

function parseSlot(raw: string | undefined): 1 | 2 | 3 | 4 | 5 | 6 | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && SLOT_VALUES.has(n) ? (n as 1 | 2 | 3 | 4 | 5 | 6) : null;
}

function normalizeKind(raw: string | undefined): HitKind | null {
  if (!raw) return null;
  switch (raw.trim().toLowerCase()) {
    case 'actor':
    case 'character':
      return 'actor';
    case 'bubble':
    case 'speech':
      return 'bubble';
    case 'quick-action':
    case 'quickaction':
    case 'quick_action':
    case 'action':
    case 'button':
      return 'quick-action';
    case 'panel':
      return 'panel';
    case 'chrome':
    case 'ui':
    case 'control':
      return 'chrome';
    case 'empty':
    case 'none':
      return 'empty';
    default:
      return null;
  }
}

export interface ClassifiedElement {
  kind: HitKind;
  id: string | null;
  actor: ActorId | null;
  slot: 1 | 2 | 3 | 4 | 5 | 6 | null;
}

/**
 * 把 elementFromPoint 命中的节点（或其祖先）上的 data-stage-hit 标记分类。
 * 播放器渲染时应在可交互元素上打：
 *   data-stage-hit="actor" data-actor="claude" data-slot="1" data-target-id="..."
 * 未打标记 / 未知值 → null（按透明区域处理，宁可穿透也不误挡点击）。
 */
export function classifyElement(node: HitNodeLike | null): ClassifiedElement | null {
  if (!node || typeof node.closest !== 'function') return null;
  const hitNode = node.closest('[data-stage-hit]');
  if (!hitNode) return null;
  const dataset = hitNode.dataset ?? {};
  const kind = normalizeKind(dataset.stageHit ?? dataset['stage-hit']);
  if (!kind || kind === 'empty') return null;

  const actorRaw = dataset.actor ?? dataset.actorId;
  const actor =
    actorRaw && (ACTOR_IDS as readonly string[]).includes(actorRaw)
      ? (actorRaw as ActorId)
      : null;
  const slot = parseSlot(dataset.slot);
  const id = dataset.targetId ?? dataset.targetid ?? dataset.id ?? null;
  return { kind, id, actor, slot };
}

/**
 * 综合 DOM 分类与注册矩形，产出一次命中结果。
 * DOM 标记优先（反映真实渲染像素），矩形作为播放器未打标记时的兜底。
 */
export function resolveHit(
  point: CssPoint,
  element: HitNodeLike | null,
  targets: readonly HitTarget[],
): HitResult {
  const classified = classifyElement(element);
  const rectTarget = hitTestRects(point, targets);

  if (classified) {
    const target: HitTarget = {
      id: classified.id ?? rectTarget?.id ?? '',
      kind: classified.kind === 'empty' ? 'panel' : classified.kind,
      actor: classified.actor ?? rectTarget?.actor,
      slot: classified.slot ?? rectTarget?.slot,
      rect: rectTarget?.rect ?? { x: point.x, y: point.y, width: 0, height: 0 },
      priority: rectTarget?.priority,
    };
    return {
      point,
      hit: isInteractiveKind(classified.kind),
      kind: classified.kind,
      target,
      element,
    };
  }

  if (rectTarget) {
    return {
      point,
      hit: isInteractiveKind(rectTarget.kind),
      kind: rectTarget.kind,
      target: rectTarget,
      element,
    };
  }

  return { point, hit: false, kind: 'empty', target: null, element };
}

/**
 * 穿透决策（契约 §5.3）：
 * - 命中角色/气泡/按钮/面板/控件 → 不穿透（setIgnoreCursorEvents(false)），webview 收点击；
 * - 透明区域/未命中 → 穿透（setIgnoreCursorEvents(true)），点击落到下层应用。
 */
export function decideIgnoreCursorEvents(hit: HitResult | null): boolean {
  if (!hit) return true;
  return !isInteractiveKind(hit.kind);
}
