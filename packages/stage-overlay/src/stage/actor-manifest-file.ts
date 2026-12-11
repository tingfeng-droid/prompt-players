/**
 * actor-manifest-file.ts — Node/测试侧的 manifest 文件读取 helper。
 *
 * 注意：本文件 import `node:fs`，**不要**被 Tauri webview 入口直接打包；
 * 浏览器/Tauri 侧请用 `actor-loader.ts` 的 `createActorLoader({ readManifest })`
 * 注入 Tauri fs 读取，或直接使用 actor-loader 内联的默认 manifest。
 *
 * 所有读取都不抛异常：文件不存在 / JSON 损坏 / 权限错误一律返回 null。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createActorLoader,
  normalizeManifest,
  type ActorLoader,
  type ActorManifest,
} from './actor-loader';

/** 读取并规范化 manifest 文件；任何失败返回 null（不抛）。 */
export function readManifestFile(filePath: string): ActorManifest | null {
  try {
    return normalizeManifest(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** 默认 manifest 路径：本文件位于 src/stage/，产物在 src/actors.manifest.json。 */
export function defaultManifestFilePath(): string {
  return fileURLToPath(new URL('../actors.manifest.json', import.meta.url));
}

/** 用文件 manifest 创建加载器；filePath 缺省用仓库内生成产物。 */
export function createFileActorLoader(filePath?: string): ActorLoader {
  const resolved = filePath ?? defaultManifestFilePath();
  return createActorLoader({ manifest: readManifestFile(resolved) });
}
