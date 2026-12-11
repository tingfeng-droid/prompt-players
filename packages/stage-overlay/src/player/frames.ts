/**
 * player/frames.ts — 动作 id → 打包后 PNG URL。
 *
 * 素材来源：`src/actors` 下所有 PNG（由 `scripts/gen-actors-manifest.mjs` 收录进 manifest）。
 * 这里用 Vite 的 `import.meta.glob` 在构建期收全量 URL，运行期按 manifest 的
 * `file` 字段（形如 `actors/claude/idle_saint.png`）查表，不做网络请求。
 *
 * 解析不到时返回 `url: null`，调用方显示空位，绝不抛异常。
 */

import { createActorLoader } from '../stage/actor-loader';

/** 构建期收集：key 形如 `../actors/claude/idle_saint.png`，value 是最终资源 URL。 */
const ACTOR_URLS = import.meta.glob<string>('../actors/**/*.png', {
  eager: true,
  query: '?url',
  import: 'default',
});

const loader = createActorLoader();

export interface FrameLookup {
  url: string | null;
  /** 实际命中的动作 id（回退时与请求的不同）。 */
  actionId: string;
  fallback: boolean;
  reason: string;
}

function toGlobKey(file: string): string {
  const normalized = String(file).replace(/\\/g, '/').replace(/^\.?\//, '');
  return `../${normalized}`;
}

/** 兜底：按 basename 找同名 PNG（manifest 路径风格变化时不至于全黑）。 */
function findByBasename(file: string): string | null {
  const base = String(file).split('/').pop();
  if (!base) return null;
  for (const [key, url] of Object.entries(ACTOR_URLS)) {
    if (key.endsWith(`/${base}`)) return url;
  }
  return null;
}

/**
 * 按 (actorId, actionId) 解析出可用的图片 URL。
 * 回退链由 actor-loader 负责（精确 → 待机 → 首个可用 → null）。
 */
export function lookupFrame(actorId: string, actionId: string): FrameLookup {
  try {
    const frame = loader.resolve(actorId, actionId);
    if (!frame) {
      return { url: null, actionId: '', fallback: true, reason: 'no-frame' };
    }
    const key = toGlobKey(frame.file);
    const url = ACTOR_URLS[key] ?? findByBasename(frame.file);
    return {
      url: url ?? null,
      actionId: frame.actionId,
      fallback: frame.fallback,
      reason: frame.reason,
    };
  } catch {
    return { url: null, actionId: '', fallback: true, reason: 'error' };
  }
}

/** 该角色待机帧的 URL（用于剧本开场先摆人）。 */
export function idleFrameUrl(actorId: string, idleActionId: string): string | null {
  return lookupFrame(actorId, idleActionId).url;
}

/** 供调试/自检：构建期实际收集到的素材数量。 */
export function actorAssetCount(): number {
  return Object.keys(ACTOR_URLS).length;
}

/** 全部素材 URL（用于挂载时预热，避免首次切帧闪白）。 */
export function allFrameUrls(): string[] {
  return Object.values(ACTOR_URLS).filter((url): url is string => typeof url === 'string');
}
