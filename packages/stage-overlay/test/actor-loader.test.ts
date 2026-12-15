/**
 * actor-loader.test.ts — 角色加载器测试（ROUND2-CONTRACT §2.6）
 *
 * 覆盖：
 * - 回退链：精确动作 → IDLE_ACTION_OF 待机帧 → 第一个可用动作 → null
 * - 未知 actor / 未知 action / manifest 缺失或 JSON 损坏 / 畸形条目
 * - resolveActorSlot 必须与协议 DEFAULT_SLOT_OF 一致
 * - 常量 DEFAULT_RENDER_SIZE_PX = 110
 * - 注入式 loader（readManifest 抛错不炸、reload 生效）
 * - Node 文件读取 helper（临时目录，不碰 src/actors）
 * - 纯模块约束：actor-loader.ts 不得 import @tauri-apps/api / node:fs
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACTOR_IDS,
  DEFAULT_SLOT_OF,
  IDLE_ACTION_OF,
} from '@dsh-stage/protocol';

import {
  DEFAULT_RENDER_SIZE_PX,
  resolveActorSlot,
  resolveActorFrame,
  resolveFrame,
  normalizeManifest,
  createActorLoader,
  type ActorManifest,
} from '../src/stage/actor-loader';
import { readManifestFile, createFileActorLoader } from '../src/stage/actor-manifest-file';

function entry(file: string, extra: Record<string, unknown> = {}) {
  return {
    file,
    bytes: 1234,
    sha256: '0123456789abcdef',
    width: 256,
    height: 256,
    ...extra,
  };
}

function makeManifest(actors: Record<string, unknown>): ActorManifest {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-11T00:00:00.000Z',
    actors: actors as ActorManifest['actors'],
    unknownActors: [],
    unknownActions: [],
  };
}

const claudeManifest = makeManifest({
  claude: {
    idleAction: 'idle_saint',
    actions: {
      idle_saint: entry('actors/claude/idle_saint.png'),
      pray_shield: entry('actors/claude/pray_shield.png'),
    },
  },
});

describe('常量与站位槽位', () => {
  it('DEFAULT_RENDER_SIZE_PX 冻结为 140', () => {
    expect(DEFAULT_RENDER_SIZE_PX).toBe(140);
  });

  it('resolveActorSlot 与协议 DEFAULT_SLOT_OF 完全一致', () => {
    for (const actorId of ACTOR_IDS) {
      expect(resolveActorSlot(actorId)).toBe(DEFAULT_SLOT_OF[actorId]);
    }
    // 契约点名的映射
    expect(resolveActorSlot('claude')).toBe(1);
    expect(resolveActorSlot('deepseek')).toBe(2);
    expect(resolveActorSlot('gpt')).toBe(3);
    expect(resolveActorSlot('gemini')).toBe(4);
    expect(resolveActorSlot('qwen')).toBe(5);
    expect(resolveActorSlot('grok')).toBe(6);
  });

  it('未知/非法 actor 槽位返回 null 且不抛', () => {
    expect(resolveActorSlot('ghost')).toBeNull();
    expect(resolveActorSlot('')).toBeNull();
    expect(resolveActorSlot(null as unknown)).toBeNull();
    expect(resolveActorSlot(undefined as unknown)).toBeNull();
    expect(resolveActorSlot(42 as unknown)).toBeNull();
    expect(resolveActorSlot({} as unknown)).toBeNull();
  });
});

describe('回退链（显式 manifest 核心 resolveFrame）', () => {
  it('1) 精确命中请求动作', () => {
    const r = resolveFrame(claudeManifest, 'claude', 'pray_shield');
    expect(r).not.toBeNull();
    expect(r?.reason).toBe('exact');
    expect(r?.fallback).toBe(false);
    expect(r?.actionId).toBe('pray_shield');
    expect(r?.file).toBe('actors/claude/pray_shield.png');
    expect(r?.slot).toBe(1);
    expect(r?.requestedActionId).toBe('pray_shield');
  });

  it('2) 缺动作帧时回退到协议 IDLE_ACTION_OF 待机帧', () => {
    // claude 的协议待机帧是 idle_saint；请求一个 manifest 里没有的 tea_sip
    const r = resolveFrame(claudeManifest, 'claude', 'tea_sip');
    expect(r).not.toBeNull();
    expect(r?.reason).toBe('idle');
    expect(r?.fallback).toBe(true);
    expect(r?.actionId).toBe(IDLE_ACTION_OF.claude);
    expect(r?.actionId).toBe('idle_saint');
    expect(r?.file).toBe('actors/claude/idle_saint.png');
  });

  it('未知 action id 同样回退到待机帧（不崩）', () => {
    const r = resolveFrame(claudeManifest, 'claude', 'totally_unknown_action');
    expect(r?.reason).toBe('idle');
    expect(r?.actionId).toBe('idle_saint');
  });

  it('3) 协议待机帧在 manifest 中也缺时，回退到第一个可用动作', () => {
    // grok 协议待机帧是 bluff_axe；manifest 里只有 axe_smirk
    const m = makeManifest({
      grok: {
        idleAction: 'bluff_axe',
        actions: {
          axe_smirk: entry('actors/grok/axe_smirk.png'),
        },
      },
    });
    const r = resolveFrame(m, 'grok', 'bluff_axe');
    expect(r).not.toBeNull();
    expect(r?.reason).toBe('first-available');
    expect(r?.fallback).toBe(true);
    expect(r?.actionId).toBe('axe_smirk');
    expect(r?.slot).toBe(6);
  });

  it('3b) 待机帧缺失且请求未知动作时，也走第一个可用动作', () => {
    const m = makeManifest({
      grok: {
        idleAction: 'bluff_axe',
        actions: {
          axe_smirk: entry('actors/grok/axe_smirk.png'),
          sign_mock: entry('actors/grok/sign_mock.png'),
        },
      },
    });
    const r = resolveFrame(m, 'grok', 'whatever');
    expect(r?.reason).toBe('first-available');
    // 按 manifest 键顺序第一个
    expect(r?.actionId).toBe('axe_smirk');
  });

  it('4) 该角色没有任何可用动作时返回 null', () => {
    const m = makeManifest({
      deepseek: { idleAction: 'idle_rice', actions: {} },
    });
    expect(resolveFrame(m, 'deepseek', 'idle_rice')).toBeNull();
  });

  it('manifest 中完全没有该角色时返回 null（未知 actor）', () => {
    expect(resolveFrame(claudeManifest, 'ghost', 'weird_action')).toBeNull();
  });

  it('协议外角色但 manifest 有数据：可精确/首个命中，slot 为 null', () => {
    const m = makeManifest({
      ghost: {
        idleAction: null,
        actions: { weird_action: entry('actors/ghost/weird_action.png') },
      },
    });
    const exact = resolveFrame(m, 'ghost', 'weird_action');
    expect(exact?.reason).toBe('exact');
    expect(exact?.slot).toBeNull();

    const fallback = resolveFrame(m, 'ghost', 'nope');
    expect(fallback?.reason).toBe('first-available');
    expect(fallback?.actionId).toBe('weird_action');
    expect(fallback?.slot).toBeNull();
  });
});

describe('manifest 缺失 / 损坏 / 畸形输入（绝不抛异常）', () => {
  it('null / undefined / 非对象 / 损坏 JSON 文本都安全返回 null', () => {
    expect(resolveFrame(null, 'claude', 'idle_saint')).toBeNull();
    expect(resolveFrame(undefined, 'claude', 'idle_saint')).toBeNull();
    expect(resolveFrame('{broken json', 'claude', 'idle_saint')).toBeNull();
    expect(resolveFrame('[]', 'claude', 'idle_saint')).toBeNull();
    expect(resolveFrame('42', 'claude', 'idle_saint')).toBeNull();
    expect(resolveFrame(true, 'claude', 'idle_saint')).toBeNull();
    expect(resolveFrame([], 'claude', 'idle_saint')).toBeNull();
  });

  it('normalizeManifest 对坏输入返回 null，对合法对象返回规范化结果', () => {
    expect(normalizeManifest(null)).toBeNull();
    expect(normalizeManifest('not-json')).toBeNull();
    expect(normalizeManifest({ actors: null })).not.toBeNull();
    expect(normalizeManifest({ actors: null })?.actors).toEqual({});
    const ok = normalizeManifest(
      JSON.stringify({ actors: { claude: { actions: { a: { file: 'x.png' } } } } }),
    );
    expect(ok?.actors?.claude?.actions?.a?.file).toBe('x.png');
  });

  it('畸形 actor/action 条目被剔除而不是炸掉解析', () => {
    const m = makeManifest({
      claude: {
        idleAction: 'idle_saint',
        actions: {
          idle_saint: entry('actors/claude/idle_saint.png'),
          badNull: null,
          badString: 'nope',
          noFile: { bytes: 1 },
          emptyFile: { file: '' },
        },
      },
    });
    const r = resolveFrame(m, 'claude', 'pray_shield');
    // 请求动作不存在 → 待机帧仍可用（畸形条目不影响）
    expect(r?.reason).toBe('idle');
    expect(r?.actionId).toBe('idle_saint');
  });

  it('actorId/actionId 类型异常时返回 null 且不抛', () => {
    expect(resolveFrame(claudeManifest, null, 'x')).toBeNull();
    expect(resolveFrame(claudeManifest, 42, 'x')).toBeNull();
    expect(resolveFrame(claudeManifest, 'claude', null)).not.toBeNull();
    expect(resolveFrame(claudeManifest, 'claude', 42)).not.toBeNull();
  });
});

describe('resolveActorFrame 兼容入口与默认 manifest', () => {
  it('两参形式 (actorId, actionId) 用默认 manifest：6 个协议待机帧都能精确命中', () => {
    // 美术目录会持续加帧，这里只断言契约保证长期存在的 6 个 IDLE_ACTION_OF 待机帧，
    // 不依赖「某个动作当前是否已落盘」，避免目录增长导致测试过期。
    for (const actorId of ACTOR_IDS) {
      const idle = IDLE_ACTION_OF[actorId];
      const r = resolveActorFrame(actorId, idle);
      expect(r, `${actorId}/${idle} 应能解析`).not.toBeNull();
      expect(r?.reason, `${actorId}/${idle}`).toBe('exact');
      expect(r?.actionId).toBe(idle);
      expect(r?.file).toBe(`actors/${actorId}/${idle}.png`);
    }
  });

  it('两参形式请求一个不存在的动作 id 时回退到待机帧（用不会被美术新增的占位 id）', () => {
    // 用明显不可能成为文件名的占位 id，避免美术后续补帧后该断言失效。
    const r = resolveActorFrame('claude', 'zzz_no_such_action_zzz');
    expect(r?.reason).toBe('idle');
    expect(r?.actionId).toBe('idle_saint');
    expect(r?.file).toBe('actors/claude/idle_saint.png');
  });

  it('第三参可覆盖默认 manifest；显式 null 表示缺失', () => {
    const m = makeManifest({
      qwen: { idleAction: 'idle_fan', actions: { fan_giggle: entry('a.png') } },
    });
    const r = resolveActorFrame('qwen', 'fan_giggle', m);
    expect(r?.reason).toBe('exact');
    expect(r?.file).toBe('a.png');

    expect(resolveActorFrame('qwen', 'fan_giggle', null)).toBeNull();
  });

  it('manifest 在前的三参形式也可用', () => {
    const m = makeManifest({
      qwen: { idleAction: 'idle_fan', actions: { fan_giggle: entry('a.png') } },
    });
    const r = resolveActorFrame(m, 'qwen', 'fan_giggle');
    expect(r?.reason).toBe('exact');
  });

  it('manifest 以 JSON 文本传入（第三参或第一参）都能解析', () => {
    const m = makeManifest({
      qwen: { idleAction: 'idle_fan', actions: { fan_giggle: entry('a.png') } },
    });
    const text = JSON.stringify(m);

    const viaThird = resolveActorFrame('qwen', 'fan_giggle', text);
    expect(viaThird?.reason).toBe('exact');
    expect(viaThird?.file).toBe('a.png');

    const viaFirst = resolveActorFrame(text, 'qwen', 'fan_giggle');
    expect(viaFirst?.reason).toBe('exact');

    // 损坏 JSON 文本不抛，返回 null
    expect(resolveActorFrame('qwen', 'fan_giggle', '{broken')).toBeNull();
    expect(resolveActorFrame('{broken', 'qwen', 'fan_giggle')).toBeNull();
  });
});

describe('createActorLoader 注入与 reload', () => {
  it('注入 manifest 后 resolve 生效', () => {
    const loader = createActorLoader({ manifest: claudeManifest });
    // pray_shield 在 manifest 中存在 → 精确命中
    expect(loader.resolve('claude', 'pray_shield')?.reason).toBe('exact');
    // tea_sip 不存在 → 回退待机帧
    expect(loader.resolve('claude', 'tea_sip')?.reason).toBe('idle');
    expect(loader.resolveSlot('claude')).toBe(1);
    expect(loader.getManifest()?.actors?.claude).toBeTruthy();
  });

  it('readManifest 抛错时 reload 降级为 null，resolve 不抛', () => {
    const loader = createActorLoader({
      readManifest: () => {
        throw new Error('disk gone');
      },
    });
    expect(loader.reload()).toBeNull();
    expect(loader.resolve('claude', 'idle_saint')).toBeNull();
  });

  it('reload 能拿到新 manifest；初始未加载时 resolve 为 null', () => {
    let current: unknown = null;
    const loader = createActorLoader({ readManifest: () => current });
    expect(loader.resolve('claude', 'idle_saint')).toBeNull();

    current = claudeManifest;
    expect(loader.reload()?.actors?.claude).toBeTruthy();
    // pray_shield 存在 → 精确命中；缺帧请求 → 待机帧
    expect(loader.resolve('claude', 'pray_shield')?.reason).toBe('exact');
    expect(loader.resolve('claude', 'tea_sip')?.actionId).toBe('idle_saint');

    current = makeManifest({
      claude: {
        idleAction: 'idle_saint',
        actions: { pray_shield: entry('actors/claude/pray_shield.png') },
      },
    });
    loader.reload();
    expect(loader.resolve('claude', 'pray_shield')?.reason).toBe('exact');
  });
});

describe('文件读取 helper（os.tmpdir 临时目录，不写 src/actors）', () => {
  let tmpDir: string;

  it('准备临时目录', () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'actor-loader-test-'));
    expect(tmpDir).toBeTruthy();
  });

  it('manifest 文件不存在 → null（不抛）', () => {
    expect(readManifestFile(path.join(tmpDir, 'missing.json'))).toBeNull();
  });

  it('manifest JSON 损坏 → null（不抛）', () => {
    const bad = path.join(tmpDir, 'bad.json');
    writeFileSync(bad, '{ "actors": ', 'utf8');
    expect(readManifestFile(bad)).toBeNull();
  });

  it('合法 manifest 可读回并被 loader 使用', () => {
    const file = path.join(tmpDir, 'manifest.json');
    writeFileSync(file, JSON.stringify(claudeManifest), 'utf8');
    const parsed = readManifestFile(file);
    expect(parsed?.actors?.claude?.actions?.idle_saint?.file).toBe(
      'actors/claude/idle_saint.png',
    );

    const loader = createFileActorLoader(file);
    const r = loader.resolve('claude', 'tea_sip');
    expect(r?.reason).toBe('idle');
    expect(r?.actionId).toBe('idle_saint');
  });

  it('缺省路径 loader 直接读仓库内生成的 src/actors.manifest.json', () => {
    const loader = createFileActorLoader();
    const r = loader.resolve('claude', 'idle_saint');
    expect(r?.reason).toBe('exact');
    expect(r?.file).toBe('actors/claude/idle_saint.png');
  });

  it('清理临时目录', () => {
    rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('纯模块约束', () => {
  it('actor-loader.ts 不得 import @tauri-apps/api 或 node:fs（注释里的说明文字不算）', () => {
    const loaderPath = fileURLToPath(new URL('../src/stage/actor-loader.ts', import.meta.url));
    const source = readFileSync(loaderPath, 'utf8');
    // 只匹配真正的 import 语句（行首可选空白后接 import），不匹配注释中的反引号说明。
    const tauriStaticImport = /(?:^|\n)\s*import\s+(?:type\s+)?[\w*{},\s]*\s+from\s+['"]@tauri-apps\/api['"]/;
    const tauriSideEffectImport = /(?:^|\n)\s*import\s+['"]@tauri-apps\/api['"]/;
    const tauriDynamicImport = /import\(\s*['"]@tauri-apps\/api['"]\s*\)/;
    const nodeFsImport = /(?:^|\n)\s*import\s+[\w*{},\s]*\s+from\s+['"]node:fs['"]/;
    expect(source).not.toMatch(tauriStaticImport);
    expect(source).not.toMatch(tauriSideEffectImport);
    expect(source).not.toMatch(tauriDynamicImport);
    expect(source).not.toMatch(nodeFsImport);
  });
});
