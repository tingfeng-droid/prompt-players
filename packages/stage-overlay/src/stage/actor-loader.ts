/**
 * actor-loader.ts — 角色素材加载器（ROUND2-CONTRACT §2 任务一）
 *
 * 纯逻辑模块：
 * - 不 import `@tauri-apps/api`，也不 import `node:fs`，可直接被 Tauri webview 打包，
 *   也可在 vitest（node 环境）下单测；
 * - manifest 默认由生成器产物 `../actors.manifest.json` 经打包器内联（Vite 支持 JSON import），
 *   也允许调用方注入任意 manifest 对象 / 文本（Node 侧读文件见 `./actor-manifest-file.ts`，
 *   Tauri 侧可由窗口 glue 用 fs 插件读取后注入 `createActorLoader({ readManifest })`）。
 *
 * 回退链（契约 §2.4，顺序不可变）：
 *   1. 精确动作 manifest.actors[actor].actions[actionId]
 *   2. 该角色协议待机帧 IDLE_ACTION_OF[actor]
 *   3. manifest 中该角色第一个可用动作（按 manifest 内键顺序，生成器按文件名排序）
 *   4. null（调用方显示占位，不崩）
 *
 * 任何输入（null/undefined/损坏 JSON 字符串/未知 actor/未知 action/畸形条目）都不得抛异常。
 */

import { ACTOR_IDS, DEFAULT_SLOT_OF, IDLE_ACTION_OF } from '@dsh-stage/protocol';
import type { ActorId } from '@dsh-stage/protocol';
// 生成器产物（scripts/gen-actors-manifest.mjs 扫描 src/actors 生成，勿手改）。
import defaultManifestJson from '../actors.manifest.json';

/** 前端默认渲染尺寸（px）。契约冻结值，不要修改。 */
export const DEFAULT_RENDER_SIZE_PX = 110 as const;

export type ActorSlot = 1 | 2 | 3 | 4 | 5 | 6;

/** 旁路 actors.sources.json 合并进来的来源信息（结构由人工维护，字段保持宽松）。 */
export interface ActorActionSource {
  source?: string;
  generator?: string;
  upstreamVersion?: string;
  license?: string;
  note?: string;
  [key: string]: unknown;
}

/** manifest 中单个动作帧条目。 */
export interface ActorActionEntry {
  /** 相对 manifest 所在目录的 POSIX 风格路径，如 actors/claude/idle_saint.png */
  file: string;
  bytes?: number;
  sha256?: string;
  width?: number;
  height?: number;
  /** 来自 actors.sources.json 的人工来源信息（可能缺省）。 */
  source?: ActorActionSource | unknown;
  [key: string]: unknown;
}

export interface ActorManifestActor {
  idleAction?: string | null;
  actions?: Record<string, ActorActionEntry>;
  [key: string]: unknown;
}

export interface ActorManifest {
  schemaVersion?: number;
  generatedAt?: string;
  actors?: Record<string, ActorManifestActor>;
  unknownActors?: string[];
  unknownActions?: string[];
  unknownActorDetails?: unknown[];
  unknownActionDetails?: unknown[];
  [key: string]: unknown;
}

export type FrameResolveReason =
  | 'exact' // 精确命中请求动作
  | 'idle' // 回退到协议待机帧 IDLE_ACTION_OF[actor]
  | 'first-available' // 待机帧也缺，回退到该角色第一个可用动作
  | 'missing-manifest' // manifest 缺失/损坏，无法给出条目
  | 'no-frame'; // manifest 正常但该角色没有任何可用帧

export interface ResolvedActorFrame {
  actorId: string;
  requestedActionId: string;
  /** 实际命中的动作 id（回退时与 requestedActionId 不同）。 */
  actionId: string;
  /** 实际命中的素材相对路径。 */
  file: string;
  entry: ActorActionEntry;
  /** 是否走了回退链。 */
  fallback: boolean;
  reason: FrameResolveReason;
  /** 协议站位槽位；未知 actor 为 null。 */
  slot: ActorSlot | null;
}

const DEFAULT_MANIFEST: ActorManifest | null = normalizeManifest(defaultManifestJson);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * 宽松规范化 manifest：
 * - 接受对象或 JSON 文本（损坏文本 → null）；
 * - 非对象 / 无 actors → null；
 * - 畸形的 actor/action 条目直接剔除，保证后续遍历不炸；
 * - 永不抛异常。
 */
export function normalizeManifest(input: unknown): ActorManifest | null {
  try {
    let value: unknown = input;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    if (!isPlainObject(value)) return null;

    const actorsRaw = value.actors;
    const actors: Record<string, ActorManifestActor> = {};

    if (isPlainObject(actorsRaw)) {
      for (const [actorId, actorRaw] of Object.entries(actorsRaw)) {
        if (!isPlainObject(actorRaw)) continue;

        const actions: Record<string, ActorActionEntry> = {};
        const actionsRaw = actorRaw.actions;
        if (isPlainObject(actionsRaw)) {
          for (const [actionId, entryRaw] of Object.entries(actionsRaw)) {
            if (!isPlainObject(entryRaw)) continue;
            if (typeof entryRaw.file !== 'string' || entryRaw.file.length === 0) continue;
            actions[actionId] = entryRaw as unknown as ActorActionEntry;
          }
        }

        actors[actorId] = {
          ...(actorRaw as Record<string, unknown>),
          idleAction:
            typeof actorRaw.idleAction === 'string' ? actorRaw.idleAction : null,
          actions,
        };
      }
    }

    return { ...(value as Record<string, unknown>), actors } as ActorManifest;
  } catch {
    return null;
  }
}

export function isKnownActor(actorId: unknown): actorId is ActorId {
  return typeof actorId === 'string' && (ACTOR_IDS as readonly string[]).includes(actorId);
}

/**
 * 角色站位槽位：必须使用协议 DEFAULT_SLOT_OF（1 Claude / 2 DeepSeek / 3 GPT /
 * 4 Gemini / 5 Qwen / 6 Grok）。未知 actor 或任何异常输入返回 null，不抛。
 */
export function resolveActorSlot(actorId: unknown): ActorSlot | null {
  try {
    if (typeof actorId !== 'string' || actorId.length === 0) return null;
    const slot = (DEFAULT_SLOT_OF as Readonly<Record<string, ActorSlot>>)[actorId];
    return typeof slot === 'number' ? slot : null;
  } catch {
    return null;
  }
}

function getActorEntry(
  manifest: ActorManifest | null,
  actorId: string,
): ActorManifestActor | null {
  try {
    if (!manifest || !manifest.actors || !hasOwn(manifest.actors, actorId)) return null;
    const actor = manifest.actors[actorId];
    return actor && typeof actor === 'object' ? actor : null;
  } catch {
    return null;
  }
}

function getActionEntry(
  actor: ActorManifestActor,
  actionId: string,
): ActorActionEntry | null {
  try {
    const actions = actor.actions;
    if (!actions || !hasOwn(actions, actionId)) return null;
    const entry = actions[actionId];
    return entry && typeof entry.file === 'string' && entry.file.length > 0 ? entry : null;
  } catch {
    return null;
  }
}

function firstAvailableAction(
  actor: ActorManifestActor,
): { actionId: string; entry: ActorActionEntry } | null {
  try {
    const actions = actor.actions;
    if (!actions) return null;
    for (const [actionId, entry] of Object.entries(actions)) {
      if (entry && typeof entry.file === 'string' && entry.file.length > 0) {
        return { actionId, entry };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 纯核心：显式传入 manifest 的回退解析。永不抛异常。
 * manifest 为 null/损坏时返回 null（调用方显示占位）。
 */
export function resolveFrame(
  manifestInput: unknown,
  actorId: unknown,
  actionId: unknown,
): ResolvedActorFrame | null {
  try {
    if (typeof actorId !== 'string' || actorId.length === 0) return null;
    const requestedActionId = typeof actionId === 'string' ? actionId : '';
    const manifest = normalizeManifest(manifestInput);
    if (!manifest) return null;

    const actor = getActorEntry(manifest, actorId);
    if (!actor) return null;

    const slot = resolveActorSlot(actorId);
    const build = (
      hitActionId: string,
      entry: ActorActionEntry,
      reason: FrameResolveReason,
      fallback: boolean,
    ): ResolvedActorFrame => ({
      actorId,
      requestedActionId,
      actionId: hitActionId,
      file: entry.file,
      entry,
      fallback,
      reason,
      slot,
    });

    // 1) 精确动作
    if (requestedActionId.length > 0) {
      const exact = getActionEntry(actor, requestedActionId);
      if (exact) return build(requestedActionId, exact, 'exact', false);
    }

    // 2) 协议待机帧 IDLE_ACTION_OF[actor]（仅协议内角色有映射）
    if (isKnownActor(actorId)) {
      const idleActionId = IDLE_ACTION_OF[actorId];
      const idleEntry = getActionEntry(actor, idleActionId);
      if (idleEntry) return build(idleActionId, idleEntry, 'idle', true);
    }

    // 3) manifest 中该角色第一个可用动作
    const first = firstAvailableAction(actor);
    if (first) return build(first.actionId, first.entry, 'first-available', true);

    // 4) null
    return null;
  } catch {
    return null;
  }
}

/**
 * 角色加载器入口。兼容两种调用形态：
 *
 *   resolveActorFrame(actorId, actionId)
 *       —— 使用打包进 bundle 的默认 manifest（生成器产物）；
 *   resolveActorFrame(actorId, actionId, manifest)
 *       —— 第三参覆盖默认 manifest；显式传 null 表示「manifest 缺失」；
 *   resolveActorFrame(manifest, actorId, actionId)
 *       —— 显式 manifest 在前的等价写法（便于测试/注入）。
 *
 * 任何输入都不抛异常。
 */
export function resolveActorFrame(
  actorId: unknown,
  actionId: unknown,
  manifest?: unknown,
): ResolvedActorFrame | null;
export function resolveActorFrame(
  manifest: unknown,
  actorId: unknown,
  actionId: unknown,
): ResolvedActorFrame | null;
export function resolveActorFrame(
  a: unknown,
  b: unknown,
  c?: unknown,
): ResolvedActorFrame | null {
  // 形态二：第一个参数是 manifest（对象，或形如 JSON 对象的文本），第二参是 actorId。
  const isManifestObject = typeof a === 'object' && a !== null;
  const isManifestText =
    typeof a === 'string' && a.trimStart().startsWith('{') && typeof b === 'string';
  if (isManifestObject || isManifestText) {
    return resolveFrame(a, b, c);
  }
  // 形态一：(actorId, actionId, manifest?)；第三参缺省用默认 manifest。
  return resolveFrame(c === undefined ? DEFAULT_MANIFEST : c, a, b);
}

export interface ActorLoader {
  /** 按回退链解析素材；任何输入都不抛。 */
  resolve(actorId: unknown, actionId: unknown): ResolvedActorFrame | null;
  resolveSlot(actorId: unknown): ActorSlot | null;
  getManifest(): ActorManifest | null;
  /** 重新执行注入的 readManifest；读取失败时降级为 null，不抛。 */
  reload(): ActorManifest | null;
}

export interface CreateActorLoaderOptions {
  /** 直接注入 manifest（对象或 JSON 文本）；优先级高于 readManifest。 */
  manifest?: unknown;
  /** 惰性读取 manifest（返回对象或 JSON 文本；抛错/返回空都安全降级）。 */
  readManifest?: () => unknown;
}

/**
 * 可注入 manifest 来源的加载器工厂。
 * Tauri 窗口 glue 可用 `readManifest` 接 Tauri fs 插件；Node 侧见 actor-manifest-file.ts。
 */
export function createActorLoader(options: CreateActorLoaderOptions = {}): ActorLoader {
  // 三种情况要分清（之前一律写成 normalizeManifest(options.manifest ?? null)，
  // 无参调用会拿到空 manifest，所有帧解析静默失败，角色一个都画不出来）：
  //   1. 显式注入 manifest（含显式 null）→ 以注入值为准；
  //   2. 只给了 readManifest → 初始为 null，等调用方 reload() 后再取；
  //   3. 两者都没给 → 回落到打包内联的生成器产物 DEFAULT_MANIFEST。
  let current: ActorManifest | null;
  if (options.manifest !== undefined) {
    current = normalizeManifest(options.manifest);
  } else if (typeof options.readManifest === 'function') {
    current = null;
  } else {
    current = DEFAULT_MANIFEST;
  }
  const readManifest = options.readManifest;

  return {
    resolve(actorId, actionId) {
      return resolveFrame(current, actorId, actionId);
    },
    resolveSlot: resolveActorSlot,
    getManifest() {
      return current;
    },
    reload() {
      if (typeof readManifest === 'function') {
        try {
          current = normalizeManifest(readManifest());
        } catch {
          current = null;
        }
      }
      return current;
    },
  };
}
