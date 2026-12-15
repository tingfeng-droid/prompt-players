/**
 * player/frames.ts — 动作 id → 打包后 PNG URL，以及像素级命中判定。
 *
 * 素材来源：`src/actors` 下所有 PNG（由 `scripts/gen-actors-manifest.mjs` 收录进 manifest）。
 * 这里用 Vite 的 `import.meta.glob` 在构建期收全量 URL，运行期按 manifest 的
 * `file` 字段（形如 `actors/claude/idle_saint.png`）查表，不做网络请求。
 *
 * 额外提供：
 * - `idleActionIdOf` / `listActorActions`：给待机微动作挑帧用；
 * - `frameAlphaAt`：按当前帧的 alpha 通道判定"光标是不是真的压在角色身上"，
 *   透明像素（立绘四周的空白、投影边缘）一律算没命中、让点击穿透到下层窗口。
 *   这是 OpenPets / dsh-desktop-pet-naiwa 都在用的做法，比矩形包围盒准确得多。
 */

import { IDLE_ACTION_OF, isActorId } from '@dsh-stage/protocol';

import { createActorLoader } from '../stage/actor-loader';

/** 构建期收集：key 形如 `../actors/claude/idle_saint.png`，value 是最终资源 URL。 */
const ACTOR_URLS = import.meta.glob<string>('../actors/**/*.png', {
  eager: true,
  query: '?url',
  import: 'default',
});

const loader = createActorLoader();

/** alpha 采样画布：用 256 原分辨率，渲染尺寸随便改都能正确缩放。 */
const ALPHA_SAMPLE_SIZE = 256;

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

/** 该角色的待机动作 id。 */
export function idleActionIdOf(actorId: string): string | null {
  try {
    if (!isActorId(actorId)) return null;
    return (IDLE_ACTION_OF as unknown as Record<string, string>)[actorId] ?? null;
  } catch {
    return null;
  }
}

/** 该角色待机帧的 URL（剧本开场先摆人 / 常驻用）。 */
export function idleFrameUrl(actorId: string): string | null {
  const action = idleActionIdOf(actorId);
  if (!action) return null;
  return lookupFrame(actorId, action).url;
}

/** 该角色所有可用动作（含待机帧），给待机微动作随机挑帧用。 */
export function listActorActions(actorId: string): Array<{ actionId: string; url: string }> {
  try {
    const manifest = loader.getManifest();
    const actor = manifest?.actors?.[actorId];
    const actions = actor?.actions ?? {};
    const out: Array<{ actionId: string; url: string }> = [];
    for (const actionId of Object.keys(actions)) {
      const frame = lookupFrame(actorId, actionId);
      if (frame.url) out.push({ actionId, url: frame.url });
    }
    return out;
  } catch {
    return [];
  }
}

/** 供调试/自检：构建期实际收集到的素材数量。 */
export function actorAssetCount(): number {
  return Object.keys(ACTOR_URLS).length;
}

/** 全部素材 URL（用于挂载时预热，避免首次切帧闪白）。 */
export function allFrameUrls(): string[] {
  return Object.values(ACTOR_URLS).filter((url): url is string => typeof url === 'string');
}

/* ───────────────────── 像素级命中（alpha 采样） ───────────────────── */

interface AlphaMask {
  size: number;
  /** 长度 size*size 的 alpha 数组。 */
  data: Uint8ClampedArray;
}

const alphaCache = new Map<string, AlphaMask | null>();

function buildAlphaMask(url: string): AlphaMask | null {
  const doc = (globalThis as any).document;
  const ImageCtor = (globalThis as any).Image;
  if (!doc || typeof ImageCtor !== 'function') return null;
  const img = new ImageCtor();
  img.src = url;
  // 未解码完成就先不建缓存（下次再试）。调用方按"命中"放行，
  // 宁可多放行一次，也不要把角色弄得抓不住。
  if (!img.complete || img.naturalWidth === 0) {
    img.onload = () => {
      alphaCache.delete(url);
    };
    return null;
  }
  const size = ALPHA_SAMPLE_SIZE;
  const canvas = doc.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);
    const pixels = ctx.getImageData(0, 0, size, size).data;
    const alphas = new Uint8ClampedArray(size * size);
    for (let i = 0; i < alphas.length; i += 1) alphas[i] = pixels[i * 4 + 3];
    return { size, data: alphas };
  } catch {
    return null;
  }
}

/**
 * 判定某个 CSS 点在某张帧图上是否"实心"。
 * `x`/`y` 是相对角色框左上角的 CSS 像素。
 * 素材不可用/采样失败一律返回 true（fail-open），保证角色永远抓得住。
 */
export function frameAlphaAt(url: string, x: number, y: number, boxSize: number): boolean {
  if (!url) return true;
  let mask = alphaCache.get(url);
  if (mask === undefined) {
    mask = buildAlphaMask(url);
    alphaCache.set(url, mask);
  }
  if (!mask) return true;
  const scale = mask.size / (boxSize > 0 ? boxSize : mask.size);
  const px = Math.floor(x * scale);
  const py = Math.floor(y * scale);
  if (px < 0 || py < 0 || px >= mask.size || py >= mask.size) return false;
  return mask.data[py * mask.size + px] > 24;
}

/** 预热 alpha 缓存（挂载时调用，避免第一次悬停才去解码）。 */
export function warmAlpha(urls?: string[]): void {
  const list = urls ?? allFrameUrls();
  for (const url of list) {
    if (!alphaCache.has(url)) {
      const mask = buildAlphaMask(url);
      if (mask) alphaCache.set(url, mask);
    }
  }
}
