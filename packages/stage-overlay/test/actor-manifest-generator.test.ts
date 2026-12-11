/**
 * actor-manifest-generator.test.ts — 生成器扫描行为测试（ROUND2-CONTRACT §2.6）
 *
 * 全部素材都在 os.tmpdir() 下的临时目录构造，**绝不往 src/actors/ 写测试文件**。
 * 通过子进程真实执行 scripts/gen-actors-manifest.mjs（CLI 参数覆盖默认路径），
 * 验证：目录扫描、sha256/bytes/宽高、相对 file 路径、unknown 只列出不报错、
 * 旁路 sources 合并与损坏降级、新增帧重跑即生效、缺目录降级。
 */

import { describe, expect, it, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(
  new URL('../scripts/gen-actors-manifest.mjs', import.meta.url),
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 构造带合法 PNG 签名与 IHDR 宽高的最小缓冲（解析器只读前 24 字节）。 */
function fakePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13, 0);
  const type = Buffer.from('IHDR', 'ascii');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  return Buffer.concat([signature, length, type, ihdr, Buffer.alloc(12)]);
}

function writePng(dir: string, relativePath: string, width = 256, height = 256): string {
  const full = path.join(dir, relativePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, fakePng(width, height));
  return full;
}

function runGenerator(args: string[]) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function readManifest(file: string) {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
}

describe('gen-actors-manifest.mjs 扫描生成', () => {
  it('扫描角色目录：元数据/校验值/相对路径正确，非 PNG 忽略', () => {
    const tmp = makeTempDir('actor-gen-basic-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    const idle = writePng(actorsDir, 'claude/idle_saint.png', 256, 256);
    writePng(actorsDir, 'claude/pray_shield.png', 128, 64);
    writePng(actorsDir, 'deepseek/idle_rice.png');
    writePng(actorsDir, 'gpt/idle_clipboard.png');
    // 非 PNG 文件必须被忽略
    writeFileSync(path.join(actorsDir, 'gpt', 'notes.txt'), 'ignore me');

    const run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code, `stderr=${run.stderr}`).toBe(0);
    expect(run.stdout).toContain('已生成');

    const m = readManifest(outFile);
    expect(m.schemaVersion).toBe(1);
    expect(typeof m.generatedAt).toBe('string');
    expect(m.actors.claude.idleAction).toBe('idle_saint');
    expect(Object.keys(m.actors.claude.actions)).toEqual([
      'idle_saint',
      'pray_shield',
    ]);

    const idleEntry = m.actors.claude.actions.idle_saint;
    expect(idleEntry.file).toBe('actors/claude/idle_saint.png');
    expect(idleEntry.width).toBe(256);
    expect(idleEntry.height).toBe(256);
    expect(idleEntry.bytes).toBe(readFileSync(idle).length);
    expect(idleEntry.sha256).toBe(
      createHash('sha256').update(readFileSync(idle)).digest('hex'),
    );

    const pray = m.actors.claude.actions.pray_shield;
    expect(pray.width).toBe(128);
    expect(pray.height).toBe(64);

    expect(m.actors.gpt.actions).toEqual({
      idle_clipboard: expect.objectContaining({ file: 'actors/gpt/idle_clipboard.png' }),
    });
    expect(m.unknownActors).toEqual([]);
    expect(m.unknownActions).toEqual([]);
  });

  it('协议词表外的角色/动作只列出，不删文件、不报错退出', () => {
    const tmp = makeTempDir('actor-gen-unknown-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    writePng(actorsDir, 'claude/idle_saint.png');
    writePng(actorsDir, 'ghost/weird_action.png');

    const run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code, `stderr=${run.stderr}`).toBe(0);

    const m = readManifest(outFile);
    expect(m.unknownActors).toContain('ghost');
    expect(m.unknownActions).toContain('weird_action');
    // 未知角色的文件仍被扫描进 actors，没有被删
    expect(m.actors.ghost.actions.weird_action.file).toBe(
      'actors/ghost/weird_action.png',
    );
    // 明细字段保留上下文
    expect(m.unknownActorDetails).toEqual([
      expect.objectContaining({ actorId: 'ghost' }),
    ]);
    expect(m.unknownActionDetails).toEqual([
      expect.objectContaining({ actorId: 'ghost', actionId: 'weird_action' }),
    ]);
  });

  it('新增动作帧后重跑脚本即进入清单（扫描而非封闭清单）', () => {
    const tmp = makeTempDir('actor-gen-incremental-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    writePng(actorsDir, 'claude/idle_saint.png');

    const first = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(first.code).toBe(0);
    expect(Object.keys(readManifest(outFile).actors.claude.actions)).toEqual([
      'idle_saint',
    ]);

    // 美术新增一帧，不改脚本，直接重跑
    writePng(actorsDir, 'claude/tea_sip.png');
    const second = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(second.code, second.stderr).toBe(0);

    const m = readManifest(outFile);
    expect(Object.keys(m.actors.claude.actions).sort()).toEqual([
      'idle_saint',
      'tea_sip',
    ]);
    expect(m.actors.claude.actions.tea_sip.file).toBe(
      'actors/claude/tea_sip.png',
    );
  });

  it('旁路 sources 合并进 source 字段；缺省文件时不报错且无 source', () => {
    const tmp = makeTempDir('actor-gen-sources-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    writePng(actorsDir, 'claude/idle_saint.png');
    writePng(actorsDir, 'claude/pray_shield.png');

    // 先跑一次：sources 不存在
    let run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code).toBe(0);
    let m = readManifest(outFile);
    expect(m.actors.claude.actions.idle_saint.source).toBeUndefined();
    expect(run.stdout).toContain('来源旁路文件不存在');

    // 写入人工来源（契约形态：{ actors: { <actor>: { <action>: entry } } }）
    const sources = {
      version: 1,
      actors: {
        claude: {
          idle_saint: {
            source: 'AI 生成二创风格（测试）',
            generator: 'unit-test-generator',
            upstreamVersion: 'v0.1-test',
            license: '测试许可，不得外发',
          },
        },
      },
    };
    writeFileSync(sourcesFile, JSON.stringify(sources, null, 2), 'utf8');

    run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code, run.stderr).toBe(0);
    m = readManifest(outFile);
    expect(m.actors.claude.actions.idle_saint.source).toEqual(sources.actors.claude.idle_saint);
    // 未在旁路登记的动作不带 source
    expect(m.actors.claude.actions.pray_shield.source).toBeUndefined();
  });

  it('兼容直接以 actor 为顶层键的 sources 形态', () => {
    const tmp = makeTempDir('actor-gen-sources-flat-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    writePng(actorsDir, 'qwen/idle_fan.png');
    writeFileSync(
      sourcesFile,
      JSON.stringify({ qwen: { idle_fan: { source: 'flat-shape' } } }),
      'utf8',
    );

    const run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code, run.stderr).toBe(0);
    const m = readManifest(outFile);
    expect(m.actors.qwen.actions.idle_fan.source).toEqual({ source: 'flat-shape' });
  });

  it('sources JSON 损坏时告警但不中断生成（退出 0，manifest 仍写出）', () => {
    const tmp = makeTempDir('actor-gen-bad-sources-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    writePng(actorsDir, 'claude/idle_saint.png');
    writeFileSync(sourcesFile, '{ this is not json', 'utf8');

    const run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code, `stderr=${run.stderr}`).toBe(0);
    expect(run.stderr).toContain('来源旁路文件解析失败');
    const m = readManifest(outFile);
    expect(m.actors.claude.actions.idle_saint.file).toBe(
      'actors/claude/idle_saint.png',
    );
    expect(m.actors.claude.actions.idle_saint.source).toBeUndefined();
  });

  it('角色目录缺失时按空清单生成，退出 0 不抛', () => {
    const tmp = makeTempDir('actor-gen-missing-dir-');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    const run = runGenerator([path.join(tmp, 'no-such-actors'), outFile, sourcesFile]);
    expect(run.code, `stderr=${run.stderr}`).toBe(0);
    const m = readManifest(outFile);
    expect(Object.keys(m.actors)).toEqual([]);
    expect(m.unknownActors).toEqual([]);
    expect(m.unknownActions).toEqual([]);
  });

  it('协议待机帧缺 PNG 时给出告警但仍生成（加载器负责运行时回退）', () => {
    const tmp = makeTempDir('actor-gen-missing-idle-');
    const actorsDir = path.join(tmp, 'actors');
    const outFile = path.join(tmp, 'manifest.json');
    const sourcesFile = path.join(tmp, 'sources.json');

    // claude 只有 pray_shield，没有 idle_saint
    writePng(actorsDir, 'claude/pray_shield.png');

    const run = runGenerator([actorsDir, outFile, sourcesFile]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain('idle_saint.png 不存在');
    const m = readManifest(outFile);
    expect(m.actors.claude.idleAction).toBe('idle_saint');
    expect(Object.keys(m.actors.claude.actions)).toEqual(['pray_shield']);
  });
});
