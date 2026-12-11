#!/usr/bin/env node
/**
 * gen-actors-manifest.mjs — 角色素材清单生成器（ROUND2-CONTRACT §2 任务一）
 *
 * 扫描 src/actors/<actorId>/*.png，生成 src/actors.manifest.json（写在 actors 目录之外）。
 *
 * 用法：
 *   node scripts/gen-actors-manifest.mjs [actorsDir] [outFile] [sourcesFile]
 *
 * 不带参数时使用相对本脚本的默认路径：
 *   actorsDir    = ../src/actors
 *   outFile      = ../src/actors.manifest.json
 *   sourcesFile  = ../src/actors.sources.json   （人工维护的旁路来源文件，可缺省）
 *
 * 硬约束：
 * - 目录扫描，不写封闭动作清单：新增 PNG 后重跑本脚本即可进入 manifest；
 * - 协议词表（@dsh-stage/protocol 的 ACTOR_IDS / KNOWN_ACTIONS）之外的角色/动作 id
 *   只列入 unknownActors / unknownActions（及 details 明细），不删文件、不因此报错退出；
 * - 来源/生成方式/上游版本只从旁路 actors.sources.json 合并进每个动作条目的 source 字段，
 *   脚本内不写死任何素材来源；
 * - 任何单个文件读不了、PNG 头损坏、来源 JSON 损坏，都只告警并继续，不中断整体生成。
 */

import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTOR_IDS, KNOWN_ACTIONS, IDLE_ACTION_OF } from '@dsh-stage/protocol';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const defaultActorsDir = path.resolve(scriptDir, '../src/actors');
const defaultOutFile = path.resolve(scriptDir, '../src/actors.manifest.json');
const defaultSourcesFile = path.resolve(scriptDir, '../src/actors.sources.json');

const [actorsDirArg, outFileArg, sourcesFileArg] = process.argv.slice(2);
const actorsDir = path.resolve(actorsDirArg ?? defaultActorsDir);
const outFile = path.resolve(outFileArg ?? defaultOutFile);
const sourcesFile = path.resolve(sourcesFileArg ?? defaultSourcesFile);

const KNOWN_ACTOR_SET = new Set(ACTOR_IDS);
const KNOWN_ACTION_SET = new Set(KNOWN_ACTIONS);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * 从 PNG 字节解析 IHDR 宽高；任何异常/非 PNG 都返回 0，不抛。
 * PNG 结构：8 字节签名 + IHDR chunk（4 字节长度 + 4 字节 'IHDR' + 4 字节宽 + 4 字节高）。
 */
function pngDimensions(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 24) return { width: 0, height: 0 };
    if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return { width: 0, height: 0 };
    if (buf.toString('ascii', 12, 16) !== 'IHDR') return { width: 0, height: 0 };
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return { width: 0, height: 0 };
  }
}

/**
 * 读取人工维护的来源旁路文件。
 * 兼容两种形态：
 *   1) { "version": 1, "actors": { "<actorId>": { "<actionId>": <sourceEntry> } } }
 *   2) 直接 { "<actorId>": { "<actionId>": <sourceEntry> } }
 * 文件不存在 = 正常缺省；JSON 损坏 = 告警并按空来源继续（不致命）。
 */
async function loadSources(file) {
  if (!existsSync(file)) {
    return { sources: {}, missing: true, warning: null };
  }
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const map =
        parsed.actors && typeof parsed.actors === 'object' && !Array.isArray(parsed)
          ? parsed.actors
          : parsed;
      return { sources: map, missing: false, warning: null };
    }
    return { sources: {}, missing: false, warning: '来源旁路文件顶层不是对象，按空来源处理' };
  } catch (err) {
    return {
      sources: {},
      missing: false,
      warning: `来源旁路文件解析失败，本次不合并来源：${file}（${err && err.message ? err.message : err}）`,
    };
  }
}

async function scanActors() {
  const warnings = [];
  const unknownActors = [];
  const unknownActions = [];
  const unknownActorDetails = [];
  const unknownActionDetails = [];
  const actors = {};

  let actorDirNames = [];
  try {
    actorDirNames = (await readdir(actorsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch (err) {
    warnings.push(
      `角色素材目录不可读，按空清单生成：${actorsDir}（${err && err.message ? err.message : err}）`,
    );
  }

  const sourcesResult = await loadSources(sourcesFile);
  if (sourcesResult.warning) warnings.push(sourcesResult.warning);
  const sourcesMap = sourcesResult.sources ?? {};

  const manifestBaseDir = path.dirname(outFile);

  for (const actorId of actorDirNames) {
    const actorDir = path.join(actorsDir, actorId);
    const knownActor = KNOWN_ACTOR_SET.has(actorId);

    if (!knownActor) {
      unknownActors.push(actorId);
      unknownActorDetails.push({
        actorId,
        dir: toPosix(path.relative(manifestBaseDir, actorDir)),
      });
    }

    let fileNames = [];
    try {
      fileNames = (await readdir(actorDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && /\.png$/i.test(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch (err) {
      warnings.push(
        `角色目录不可读，跳过：${actorDir}（${err && err.message ? err.message : err}）`,
      );
      continue;
    }

    const actions = {};
    const actionIds = [];

    for (const fileName of fileNames) {
      const actionId = fileName.replace(/\.png$/i, '');
      const pngPath = path.join(actorDir, fileName);

      let buf;
      try {
        buf = await readFile(pngPath);
      } catch (err) {
        warnings.push(
          `素材文件不可读，跳过：${pngPath}（${err && err.message ? err.message : err}）`,
        );
        continue;
      }

      const { width, height } = pngDimensions(buf);
      const entry = {
        file: toPosix(path.relative(manifestBaseDir, pngPath)),
        bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        width,
        height,
      };

      const sourceEntry = sourcesMap?.[actorId]?.[actionId];
      if (sourceEntry !== undefined) {
        entry.source = sourceEntry;
      }

      actions[actionId] = entry;
      actionIds.push(actionId);

      if (!KNOWN_ACTION_SET.has(actionId)) {
        if (!unknownActions.includes(actionId)) unknownActions.push(actionId);
        unknownActionDetails.push({ actorId, actionId, file: entry.file });
      }
    }

    // 协议内角色：idleAction 以协议 IDLE_ACTION_OF 为准（即使对应 PNG 暂缺也如实写，
    // 加载器会在运行时发现缺帧并回退）；协议外角色：取扫描到的第一个动作，没有则 null。
    const idleAction = knownActor
      ? (IDLE_ACTION_OF[actorId] ?? actionIds[0] ?? null)
      : (actionIds[0] ?? null);

    if (knownActor && idleAction && !actions[idleAction]) {
      warnings.push(
        `角色 ${actorId} 的协议待机帧 ${idleAction}.png 不存在；加载器将回退到该角色第一个可用动作`,
      );
    }

    actors[actorId] = { idleAction, actions };
  }

  unknownActors.sort((a, b) => a.localeCompare(b));
  unknownActions.sort((a, b) => a.localeCompare(b));

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    actors,
    unknownActors,
    unknownActions,
    // 明细字段是对上面两个 id 列表的补充（契约要求的两个字段保持为纯字符串数组）。
    unknownActorDetails,
    unknownActionDetails,
  };

  return { manifest, warnings, sourcesResult };
}

async function main() {
  const { manifest, warnings, sourcesResult } = await scanActors();

  await writeFile(outFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  for (const warning of warnings) {
    console.warn(`[gen-actors] 警告：${warning}`);
  }

  const actorCount = Object.keys(manifest.actors).length;
  const frameCount = Object.values(manifest.actors).reduce(
    (sum, actor) => sum + Object.keys(actor.actions ?? {}).length,
    0,
  );

  console.log(`[gen-actors] 已生成 ${outFile}`);
  console.log(`[gen-actors] 角色 ${actorCount} 个，动作帧 ${frameCount} 张`);
  console.log(
    `[gen-actors] unknownActors=${JSON.stringify(manifest.unknownActors)} ` +
      `unknownActions=${JSON.stringify(manifest.unknownActions)}`,
  );
  if (sourcesResult.missing) {
    console.log(`[gen-actors] 来源旁路文件不存在，跳过来源合并：${sourcesFile}`);
  } else {
    console.log(`[gen-actors] 来源旁路文件已读取：${sourcesFile}`);
  }
}

main().catch((err) => {
  // 只在真正的意外错误（如输出文件无法写入）时非零退出；
  // 未知 id、坏来源、缺目录都已在 scanActors 内降级处理。
  console.error('[gen-actors] 生成失败：', err);
  process.exitCode = 1;
});
