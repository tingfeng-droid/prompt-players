/**
 * stage3d-selfcheck.ts — 3D 角色接入的**可截图自检页**（不是正式入口）。
 *
 * 它只做一件事：把真实播放器（`src/player/index.ts`）按真实剧本跑起来，
 * 然后把各项事实逐条打在页面上，供无头浏览器截图取证。
 *
 * 为什么要单独一个页面而不是直接开正式舞台：正式舞台是 460×400 的透明无边框窗口，
 * 无头浏览器截它等于截一张全透明的图，什么也证明不了；而且它连真后端、会收到推送。
 * 这一页尺寸自定、背景自带、不连后端（用本地构造的合法 PLAY_SCRIPT）。
 *
 * 参数：
 *   ?n=1|2|6    上台人数（默认 1）
 *   ?size=140   角色尺寸
 *   ?action=..  强制播某个动作（默认走剧本）
 *   ?report=0   隐藏报告面板，只看画面
 *   ?wait=ms    等多久再开始判定（默认自动等到首帧 + 模型加载）
 */

import { DEFAULT_SLOT_OF } from '@dsh-stage/protocol';
import type { ActorId, PlayScriptMessage } from '@dsh-stage/protocol';

import { createStagePlayer } from './src/player/index';
import { actorAssetDiag, webglAvailable } from './src/stage3d/stage';
import {
  HEAD_LIMITS,
  clipFor,
  poseAt,
  addPose,
  ACTION_CLIPS,
} from './src/stage3d/pose';

const q = new URLSearchParams(location.search);
const COUNT = Math.max(1, Math.min(6, Number(q.get('n') ?? '1') || 1));
const SIZE = Math.max(80, Number(q.get('size') ?? '140') || 140);
const FORCED_ACTION = q.get('action') ?? '';
const SHOW_REPORT = q.get('report') !== '0';
const WAIT_MS = Math.max(500, Number(q.get('wait') ?? '2600') || 2600);
/**
 * ?pose=idle|rest 让角色停在"纯中立站姿"或"完全静置（不打任何姿态）"。
 * 这是查"渲染里的怪相到底是资产自己的，还是我的姿态驱动搞坏的"的对照实验入口：
 * - `idle`：姿态库里的中性站姿（所有骨 0 度，只叠呼吸）；
 * - `rest`：连呼吸都不叠，直接用资产原始骨架（= glb 里未动过的静置姿态）。
 */
const POSE_MODE = q.get('pose') ?? '';

const reportEl = document.getElementById('report') as HTMLPreElement;
const stageEl = document.getElementById('stage') as HTMLDivElement;
if (!SHOW_REPORT) reportEl.dataset.hide = 'true';

const lines: string[] = [];
function say(text: string): void {
  lines.push(text);
  reportEl.textContent = lines.join('\n');
}

/** 挑上台的人：固定顺序，保证每次截图可比。已交付的五人排在前，未交付的 qwen 垫后。 */
const ORDER: ActorId[] = ['claude', 'deepseek', 'gpt', 'gemini', 'grok', 'qwen'];
// ?cast=grok 可单独拉一个角色上台，便于按应用尺寸放大验收。
const CAST_OVERRIDE = (q.get('cast') ?? '').split(',').filter(Boolean) as ActorId[];
const CAST = CAST_OVERRIDE.length ? CAST_OVERRIDE : ORDER.slice(0, COUNT);

/**
 * 构造一条**合法**的 PLAY_SCRIPT。
 * 注意 `mode` 必须取协议里定义的值（'solo_idle' / 'duo_silent' / ...），
 * 自己编 'solo' 这种会被守卫整条丢掉——9.4 节踩过一次，别再踩。
 */
function buildScript(): PlayScriptMessage {
  const mode = COUNT === 1 ? 'solo_idle' : COUNT === 2 ? 'duo_silent' : 'group_debate';
  // ?pose=idle → 用中性动作，便于判断"手在头两侧"是不是我的姿态造成的。
  const action = POSE_MODE || FORCED_ACTION || 'wave_bye';
  return {
    type: 'PLAY_SCRIPT',
    scriptId: 'selfcheck-1',
    mode,
    priority: 'high',
    autoDismissMs: 600_000, // 判完再看，别中途自动退场
    cast: CAST,
    preempt: 'replace',
    timeline: CAST.map((actor, i) => ({
      atMs: i * 220,
      actor,
      slot: DEFAULT_SLOT_OF[actor],
      action,
      // 用**最长的那句**做气泡几何测试：短句永远放得下，测不出裁切问题。
      // 这句 20 个汉字，正好压在 maxWidth 边界上，是之前实测被切三行的那句。
      bubble: `${actor} 的 3D 自检台词：非常抱歉打扰一下，我在这里，有什么需要我先帮你梳理的吗？`,
      durationMs: 60_000,
      interruptible: true,
    })),
  };
}

function fmt(n: number, digits = 3): string {
  return Number.isFinite(n) ? n.toFixed(digits) : String(n);
}

/** 采样画布上的不透明像素数（>24 的 alpha 才算画了东西）。失败返回 -1。 */
function opaquePixelCount(canvas: HTMLCanvasElement): number {
  try {
    const probe = document.createElement('canvas');
    probe.width = canvas.width;
    probe.height = canvas.height;
    const ctx = probe.getContext('2d');
    if (!ctx) return -1;
    ctx.drawImage(canvas, 0, 0);
    const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
    let opaque = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 24) opaque += 1;
    return opaque;
  } catch {
    return -1;
  }
}

/**
 * 采样画布上**某个矩形区域**的不透明像素数。
 *
 * 用途：查"手时隐时现"这类局部缺失 —— 整幅画布的像素数几乎不变
 * （手没了但头发多露出来一点），只看总数发现不了，必须按区域量。
 *
 * @param box 归一化坐标 [x0, y0, x1, y1]，0..1，相对画布宽高。
 */
function regionOpaqueCount(canvas: HTMLCanvasElement, box: [number, number, number, number]): number {
  try {
    const probe = document.createElement('canvas');
    probe.width = canvas.width;
    probe.height = canvas.height;
    const ctx = probe.getContext('2d');
    if (!ctx) return -1;
    ctx.drawImage(canvas, 0, 0);
    const x0 = Math.max(0, Math.floor(box[0] * probe.width));
    const y0 = Math.max(0, Math.floor(box[1] * probe.height));
    const w = Math.max(1, Math.floor((box[2] - box[0]) * probe.width));
    const h = Math.max(1, Math.floor((box[3] - box[1]) * probe.height));
    const data = ctx.getImageData(x0, y0, w, h).data;
    let opaque = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 24) opaque += 1;
    return opaque;
  } catch {
    return -1;
  }
}

async function main(): Promise<void> {
  say(`WebGL: ${webglAvailable() ? '可用' : '不可用'}`);
  say(`视口: ${innerWidth}×${innerHeight}  devicePixelRatio=${devicePixelRatio}`);
  say(`人数: ${COUNT}（${CAST.join(', ')}）  尺寸: ${SIZE}px  强制动作: ${FORCED_ACTION || '(剧本)'}`);

  /* ── 一、姿态库自检（纯函数，不需要显卡） ───────────────── */
  const clipIds = Object.keys(ACTION_CLIPS);
  let headViolation = 0;
  for (const id of clipIds) {
    const clip = ACTION_CLIPS[id];
    for (const frame of clip.frames) {
      for (const r of frame.bones) {
        if (r.bone !== 'Head') continue;
        const limit = r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
        if (Math.abs(r.radians) > limit + 1e-9) headViolation += 1;
      }
    }
  }
  say(`姿态库: ${clipIds.length} 个动作  head 超限帧=${headViolation}`);
  for (const id of clipIds) {
    const clip = ACTION_CLIPS[id];
    let max = 0;
    for (const frame of clip.frames) {
      for (const r of frame.bones) {
        if (r.bone !== 'Head') continue;
        max = Math.max(max, Math.abs(r.radians));
      }
    }
    if (max > 0) {
      say(
        `  ${id.padEnd(16)} head 最大 ${fmt(max)} rad  ` +
          `pitch ${fmt(max)} / yaw ${fmt(HEAD_LIMITS.yaw)} / roll ${fmt(HEAD_LIMITS.roll)}`,
      );
    }
  }
  // 叠加检查：呼吸 + 点头 + 动作 在同一根 Head 上也不能超限。
  let stackedViolation = 0;
  for (const id of clipIds) {
    const clip = ACTION_CLIPS[id];
    for (let t = 0; t < 2000; t += 100) {
      const stacked = addPose(
        poseAt(clip, t),
        poseAt(clipFor('__idle_breath'), t),
        poseAt(clipFor('__talk_nod'), t),
      );
      for (const r of stacked.bones) {
        if (r.bone !== 'Head') continue;
        const lim = r.axis === 'x' ? HEAD_LIMITS.pitch : r.axis === 'y' ? HEAD_LIMITS.yaw : HEAD_LIMITS.roll;
        if (Math.abs(r.radians) > lim + 1e-9) stackedViolation += 1;
      }
    }
  }
  say(`叠加后 head 超限帧=${stackedViolation}（呼吸+点头+动作叠一起仍须为 0）`);

  /* ── 二、真实播放器接管舞台 ─────────────────────────────── */
  // 播放器要挂在真正的窗口尺寸上；自检页把 body 撑满，直接用它。
  const container = document.createElement('div');
  container.id = 'selfcheck-host';
  container.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
  stageEl.appendChild(container);

  const player = createStagePlayer({ verbose: true, renderSize: SIZE });
  const sent: string[] = [];
  player.mount(container as any, {
    send: (ev) => {
      sent.push(`${ev.event}${ev.actionId ? ':' + ev.actionId : ''}`);
    },
    getScriptId: () => 'selfcheck-1',
  });

  player.playScript(buildScript());

  /**
   * ⚠️ 采样前必须等**台上每个人都 loaded=true**。
   *
   * 我第一版从 playScript 之后立刻开始采样，结果采到"模型还没加载完"的瞬间：
   * 那一帧整幅画布有像素（另一个角色画着），但这个角色的区域是 0，
   * 于是判据"整幅正常而区域为 0"被误触发，报出"手真的消失了"。
   * 实测两轮对照：一轮说 deepseek 缺面、另一轮说 claude 缺面 —— 缺面跟角色无关，
   * 是采样窗口开早了。
   */
  const loadDeadline = Date.now() + 25_000;
  let allLoaded = false;
  while (Date.now() < loadDeadline) {
    await new Promise((r) => setTimeout(r, 100));
    const diag = ((player as any).get3DStatus?.() ?? []) as Array<{ actor: string; loaded: boolean }>;
    const ready = CAST.every((a) => diag.find((d) => d.actor === a)?.loaded === true);
    if (ready) {
      allLoaded = true;
      break;
    }
  }
  // 再多等 600ms：loaded 之后还有首帧与摆位校正，过早采样同样会漏。
  await new Promise((r) => setTimeout(r, 600));
  say(`采样前置: 全员 loaded=${allLoaded ? '是' : '否（超时，下面的区域采样可能不可信）'}`);

  /**
   * 手部缺失检测：连续采样**手所在区域**的不透明像素数。
   *
   * 对应用户实测反馈："deepseek 的右手看不到了，一会儿又好了，时好时坏"。
   * 整幅画布的像素总数发现不了这个 —— 手没了但头发多露一点，总数几乎不变，
   * 必须按区域量。
   *
   * 区域怎么定：不写死像素，按角色框在画布里的实际位置算。
   * 右手在角色**画面左侧**（角色面朝观众，她的右手在观众左边），
   * 大致在框内 x∈[0.05,0.45]、y∈[0.35,0.62]（腰线上下）。
   */
  const handPresence = await new Promise<string[]>((resolve) => {
    const rows: string[] = [];
    /** 每个角色一份采样：{ 区域像素[], 整幅像素[], 同帧复读[] }。 */
    const perActor = new Map<string, { region: number[]; whole: number[]; reread: number[] }>();
    for (const a of CAST) perActor.set(a, { region: [], whole: [], reread: [] });
    let ticks = 0;
    const MAX_TICKS = 24;
    const timer = setInterval(() => {
      ticks += 1;
      const cv = document.querySelector('.dsh-3d-canvas') as HTMLCanvasElement | null;
      if (cv) {
        const cr = cv.getBoundingClientRect();
        if (cr.width > 0 && cr.height > 0) {
          const all = opaquePixelCount(cv);
          for (const actorId of CAST) {
            const actorEl = document.querySelector(`.dsh-actor[data-actor="${actorId}"]`) as HTMLElement | null;
            const ar = actorEl?.getBoundingClientRect();
            if (!ar || ar.width <= 0) continue;
            const nx = (ar.left - cr.left) / cr.width;
            const ny = (ar.top - cr.top) / cr.height;
            const nw = ar.width / cr.width;
            const nh = ar.height / cr.height;
            // 角色自己的右手（观众视角左侧）：框内 x 0.05~0.45，y 0.35~0.62
            const box: [number, number, number, number] = [
              nx + nw * 0.05,
              ny + nh * 0.35,
              nx + nw * 0.45,
              ny + nh * 0.62,
            ];
            const n = regionOpaqueCount(cv, box);
            if (n < 0) continue;
            const rec = perActor.get(actorId);
            if (!rec) continue;
            rec.region.push(n);
            rec.whole.push(all);
            rec.reread.push(regionOpaqueCount(cv, box));
          }
        }
      }
      if (ticks >= MAX_TICKS) {
        clearInterval(timer);
        let any = false;
        for (const actorId of CAST) {
          const rec = perActor.get(actorId);
          if (!rec || rec.region.length === 0) continue;
          any = true;
          const samples = rec.region;
          const min = Math.min(...samples);
          const max = Math.max(...samples);
          const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
          rows.push(
            `手部区域 ${actorId}（采样 ${samples.length} 次/间隔 120ms）: ` +
              `min=${min} max=${max} 均值=${fmt(mean, 0)} 波动=${max - min}（${fmt(((max - min) / Math.max(1, mean)) * 100, 1)}%）`,
          );

          // ── 先排除"读取时序"这个假阳性 ──────────────────────
          // 两种可能必须分开，否则会拿读取 bug 当成模型缺面去改资产：
          //  A) 整幅画布那一帧也是 0  ⇒ 读到了**未绘制的帧**（preserveDrawingBuffer 的时序），
          //     不是模型问题，是我的采样方式不可靠；
          //  B) 整幅正常、只有手部区域为 0 ⇒ 手真的消失了（面被撕开/剔除）。
          const zeroIdx = samples.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
          const wholeAtZero = zeroIdx.map((i) => rec.whole[i]);
          const mismatch = samples.filter((v, i) => v !== rec.reread[i]).length;
          rows.push(
            `  诊断: 区域为 0 的帧 ${zeroIdx.length} 次；这些帧整幅画布像素=[${wholeAtZero.join(', ')}]` +
              `；同帧两次读数不一致 ${mismatch} 次`,
          );
          const readingArtifact = zeroIdx.length > 0 && wholeAtZero.every((w) => w <= 0);
          if (zeroIdx.length > 0 && readingArtifact) {
            rows.push('  ⚠️ 区域为 0 的那些帧**整幅画布也是 0** —— 是采样读到了未绘制的帧，不是模型缺面');
          } else if (zeroIdx.length > 0) {
            rows.push('  ⚠️ 整幅正常而手部区域为 0 —— 手真的消失了（面被撕开/剔除），要查姿态与资产');
          }

          const swing = (max - min) / Math.max(1, mean);
          if (!readingArtifact) {
            rows.push(
              swing > 0.35
                ? `  ⚠️ 波动 ${fmt(swing * 100, 0)}% —— 该区域的面在某些姿态下消失`
                : `  ✅ 波动 ${fmt(swing * 100, 0)}%（正常范围）`,
            );
          }
        }
        if (!any) rows.push('手部区域: ⚠️ 采样失败（拿不到画布或角色框）');
        resolve(rows);
      }
    }, 120);
  });

  /**
   * 气泡几何必须在**剧本刚播出来的那几秒**内量，不能等到最后。
   *
   * 原因：`autoDismissDelayMs` 把退场尾巴钳在最多 10 秒（`MAX_DISMISS_TAIL_MS`），
   * 所以哪怕剧本写 `durationMs: 60000`，10 秒后舞台也会回落到常驻、气泡消失。
   * 我第一版把几何检测放在整个流程末尾（20 多秒后），量到的是"0 个气泡在显示"，
   * 白跑一轮。⇒ 播完立刻抓，而且要**连续采样**。
   *
   * ⚠️ 为什么必须连续采样而不是只量一次：
   * 用户反馈"气泡位置一直在左右互博"——只量一次永远只看到其中一侧，
   * 得不出"它在两个值之间跳"。采样 40 次 / 每 50ms，统计出现过的 distinct 值，
   * 就能把"稳定偏移"和"来回振荡"这两种性质完全不同的问题分开。
   */
  const bubbleGeometry = await new Promise<string[]>((resolve) => {
    const samples: Array<{ left: number; width: number; center: number; actorLeft: number }> = [];
    let ticks = 0;
    const MAX_TICKS = 40;
    const timer = setInterval(() => {
      ticks += 1;
      const el = document.querySelector('.dsh-bubble[data-show="true"]') as HTMLElement | null;
      if (el) {
        const r = el.getBoundingClientRect();
        const actorId = el.dataset.actor ?? '?';
        const actorEl = document.querySelector(`.dsh-actor[data-actor="${actorId}"]`) as HTMLElement | null;
        const ar = actorEl?.getBoundingClientRect();
        samples.push({
          left: Math.round(r.left),
          width: Math.round(r.width),
          center: ar ? Math.round(ar.left + ar.width / 2) : NaN,
          actorLeft: ar ? Math.round(ar.left) : NaN,
        });
      }
      if (ticks >= MAX_TICKS) {
        clearInterval(timer);
        resolve(summarizeBubbleSamples(samples));
      }
    }, 50);
  });

  /** 把逐帧采样压成几句结论：稳定偏移 vs来回振荡，两种性质要分开报。 */
  function summarizeBubbleSamples(
    samples: Array<{ left: number; width: number; center: number; actorLeft: number }>,
  ): string[] {
    const rows: string[] = [];
    rows.push(`气泡几何（采样 ${samples.length} 次 / 间隔 50ms）:`);
    if (samples.length === 0) {
      rows.push('  ⚠️ 采样期间没有任何气泡在显示');
      return rows;
    }
    const lefts = samples.map((s) => s.left);
    const widths = samples.map((s) => s.width);
    const centers = samples.map((s) => s.center);
    const uniq = (xs: number[]): number[] => Array.from(new Set(xs)).sort((a, b) => a - b);
    const leftSet = uniq(lefts);
    const widthSet = uniq(widths);
    const centerSet = uniq(centers);

    rows.push(`  left 出现过的值: [${leftSet.join(', ')}]  （共 ${leftSet.length} 种）`);
    rows.push(`  width 出现过的值: [${widthSet.join(', ')}]  （共 ${widthSet.length} 种）`);
    rows.push(`  角色中心出现过的值: [${centerSet.join(', ')}]  （共 ${centerSet.length} 种）`);

    // 振荡判据：同一个量出现了 2 种以上、且来回切换。
    const flips = (xs: number[]): number => {
      let n = 0;
      for (let i = 1; i < xs.length; i += 1) if (xs[i] !== xs[i - 1]) n += 1;
      return n;
    };
    const leftFlips = flips(lefts);
    const centerFlips = flips(centers);
    rows.push(`  left 切换次数=${leftFlips}  角色中心切换次数=${centerFlips}`);

    if (leftFlips > 2) {
      rows.push('  ⚠️ 气泡 left 在多个值之间跳 —— 这是"左右互博"，问题在气泡定位');
    } else if (centerFlips > 2) {
      rows.push('  ⚠️ 角色中心在跳 —— 这是角色自己在闪，问题在站位/摆位');
    } else {
      rows.push('  ✅ 气泡与角色位置都稳定（没有来回跳）');
    }

    // 偏移（取最后一帧，稳定后的值）
    const last = samples[samples.length - 1];
    const bubbleCenter = last.left + last.width / 2;
    const offset = Math.round(bubbleCenter - last.center);
    rows.push(
      `  末帧: 气泡 x=${last.left}..${last.left + last.width} 宽=${last.width} | ` +
        `角色中心=${last.center} 气泡中心=${Math.round(bubbleCenter)} 偏移=${offset}px`,
    );
    if (Math.abs(offset) > 20) {
      rows.push(
        `  ⚠️ 气泡中心偏离角色中心 ${offset}px —— 气泡没贴着角色（窗口放不下时会被夹偏）`,
      );
    }
    return rows;
  }

  /**
   * 等"3D 层真的建好并且模型真的进了场"，而不是死等一个固定毫秒数。
   *
   * 为什么之前用固定等待会判错：无头浏览器第一次加载 5MB 的 glb 要几百毫秒到几秒，
   * 固定等 2.6 秒赶上冷启动就拍到空画布，然后得出"3D 没画"的错误结论。
   * 判据是**画布上出现了不透明像素**（这是唯一不可伪造的证据：加载失败只会画占位，
   * 而占位也是像素，所以"有像素"只能说明渲染链路通了；是否有真人由下面的 loaded 决定）。
   */
  /**
   * 等"3D 层真的建好并且模型真的进了场"。
   *
   * ⚠️ 判据不能是"画布上出现像素"：没资产的角色会画**占位胶囊**，那也是像素，
   * 于是循环在 glb 还没下载完时就退出了，测出来全员 loaded=false——
   * 我第一版就是这么误判的。正确判据是**登记为 ready 的资产都报 loaded=true**。
   */
  const startedAt = Date.now();
  const deadline = startedAt + WAIT_MS + 12_000;
  let ticks = 0;
  const readyActors = actorAssetDiag()
    .filter((a) => a.ready)
    .map((a) => a.actor);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    ticks += 1;
    const diag = ((player as any).get3DStatus?.() ?? []) as Array<{ actor: string; loaded: boolean }>;
    const pending = readyActors.filter((id) => !diag.find((d) => d.actor === id && d.loaded));
    if (pending.length === 0 && diag.length > 0) break;
    if (ticks > 200) break;
  }
  say(`等待: ${Date.now() - startedAt}ms / ${ticks} 次轮询（判据=${readyActors.length} 个就绪资产全部 loaded）`);

  // ?pose=rest：把骨架钉在资产原始静置姿态，一个角度都不改。
  // 这是用来分清"怪相是资产自己的，还是我摆坏的"唯一干净的对照。
  if (POSE_MODE === 'rest') {
    (player as any).freezeRest3D?.(true);
    await new Promise((r) => setTimeout(r, 400));
    say('姿态模式: rest（骨架钉在资产原始静置姿态，不打任何角度）');
  }

  const canvas = document.querySelector('.dsh-3d-canvas') as HTMLCanvasElement | null;

  // 场景实体数：查"同一角色被画两遍"。
  // actors() 是登记数，groups/meshes 是场景里真实在渲染的数量——两者对不上就是重复创建。
  const sceneCounts = (player as any).get3DSceneCounts?.() ?? null;
  if (sceneCounts) {
    say(
      `场景实体: actors=${sceneCounts.actors} groups=${sceneCounts.groups} meshes=${sceneCounts.meshes}` +
        (sceneCounts.groups > sceneCounts.actors
          ? '  ⚠️ 场景里的 group 比登记数多 —— 有角色被画了两遍（重复创建或 dispose 没移出场景）'
          : '  ✅ 数量一致'),
    );
  }

  // 每个角色的世界坐标：定位"画了两遍"到底是谁、画在哪。
  // ⚠️ 光数实体个数会误判——`gltf.scene` 本身是 Group，计数天然翻倍。
  // 真正的判据是**坐标**：两个 group 的 x 相同 = 同一模型画两次；
  // x 不同 = 摆位算错了两套（角色看起来上下都有）。
  const groups = ((player as any).get3DGroups?.() ?? []) as Array<{
    name: string;
    visible: boolean;
    x: number;
    y: number;
    z: number;
    scale: number;
    rectLeft: number;
    rectSize: number;
    stageWidth: number;
    stageHeight: number;
    loaded: boolean;
  }>;
  for (const g of groups) {
    say(
      `  摆位 ${g.name.padEnd(16)} visible=${String(g.visible).padEnd(5)} ` +
        `world=(${g.x.toFixed(1)},${g.y.toFixed(1)},${g.z.toFixed(1)}) scale=${g.scale.toFixed(2)} ` +
        `框 left=${g.rectLeft} size=${g.rectSize} 舞台=${g.stageWidth}x${g.stageHeight}`,
    );
  }
  const xs = groups.map((g) => g.x.toFixed(1));
  const dupX = xs.length !== new Set(xs).size;
  say(
    dupX
      ? `  ⚠️ 有两个 group 的世界 x 相同 ⇒ 同一模型被画了两遍`
      : `  ✅ 各角色世界 x 互不相同（${xs.join(', ')}）`,
  );

  // 场景里**所有** group（含 glb 自带的根 Group），不做前缀过滤。
  // ⚠️ 前缀过滤会漏掉"多出来的那一套"：实测画面上每个角色画了两遍
  // （下方正常大小、上方一个小），而前缀计数却说"数量一致"，差点误判没问题。
  const allGroups = ((player as any).get3DAllGroups?.() ?? []) as Array<{
    name: string;
    type: string;
    visible: boolean;
    x: number;
    y: number;
    z: number;
    scale: number;
    parent: string;
    childMeshes: number;
  }>;
  say(`  场景全部 group（${allGroups.length} 个）:`);
  for (const g of allGroups) {
    say(
      `    ${g.name.padEnd(18)} type=${g.type.padEnd(6)} vis=${String(g.visible).padEnd(5)} ` +
        `pos=(${g.x},${g.y},${g.z}) scale=${g.scale} parent=${g.parent} meshes=${g.childMeshes}`,
    );
  }
  // 只作信息展示：分件件（M_body / M_hair / M_tail）会让 1 个角色挂多条链，
  // 「4 角色 12 条」是正常的，**不能**拿它跟角色数比 —— 2026-12-13 这里误报过
  // “同一模型被挂了两遍”。真正的重复画由上面的「同 x 判据」兜底（同一模型画两次
  // 世界 x 必然相同），这里只把数字打出来供人眼核对。
  const withMesh = allGroups.filter((g) => g.childMeshes > 0);
  say(
    `  含 mesh 的 group 链: ${withMesh.length} 条（分件件 1 角色多链属正常；` +
      `重复画以「各角色世界 x 互不相同」为准）`,
  );

  // 页面里每个 `.dsh-actor`（2D 立绘容器）的实际位置与可见性。
  //
  // ⚠️ 这一条是查"页面上出现两套身影"的关键：3D 画布只有一份，
  // 如果画面上还有另一套，多出来的那套就是 **DOM 元素**（2D 立绘没被隐藏）。
  // 实测踩过：画布 PNG 里只有下方两个身影（y=728..858），
  // 可页面上方还有两个小的（y≈0..190）——那不是 3D，是没藏住的 DOM。
  const domActors = Array.from(document.querySelectorAll('.dsh-actor')) as HTMLElement[];
  say(`  DOM .dsh-actor ${domActors.length} 个:`);
  for (const el of domActors) {
    const r = el.getBoundingClientRect();
    const imgs = Array.from(el.querySelectorAll('img')) as HTMLImageElement[];
    const vis = imgs.map((im) => `${im.style.visibility || '(继承)'}/${getComputedStyle(im).visibility}`).join(',');
    say(
      `    ${(el.dataset.actor ?? '?').padEnd(10)} rect=(${Math.round(r.left)},${Math.round(r.top)}) ` +
        `${Math.round(r.width)}x${Math.round(r.height)} data-visible=${el.dataset.visible} img可见性=${vis}`,
    );
  }

  // 画布清单：3D 画布有几张、各自在哪、尺寸多少。
  // ⚠️ 出现两张画布 ⇒ 渲染循环有两个，"上面一套下面一套"就是这么来的。
  const canvases = Array.from(document.querySelectorAll('canvas')) as HTMLCanvasElement[];
  say(`  canvas ${canvases.length} 张:`);
  for (const cv of canvases) {
    const r = cv.getBoundingClientRect();
    say(
      `    class="${cv.className}" rect=(${Math.round(r.left)},${Math.round(r.top)}) ` +
        `${Math.round(r.width)}x${Math.round(r.height)} ` +
        `内部分辨率=${cv.width}x${cv.height} z=${getComputedStyle(cv).zIndex} ` +
        `display=${getComputedStyle(cv).display} opacity=${getComputedStyle(cv).opacity}`,
    );
  }

  // 资产台账与真实加载状态分两行报。
  // ⚠️ `actorAssetDiag()` 只返回**登记**信息（actor/ready/file），
  // 真实加载状态（loaded/error）来自 `stage.status()` —— 两者不是同一份。
  // 混用会报"loaded 不存在"。
  const loadStatus = ((player as any).get3DStatus?.() ?? []) as Array<{
    actor: string;
    loaded: boolean;
    error: string | null;
  }>;
  for (const s of actorAssetDiag()) {
    const st = loadStatus.find((d) => d.actor === s.actor);
    say(
      `  登记 ${s.actor.padEnd(9)} ready=${String(s.ready).padEnd(5)} file=${s.file} ` +
        `加载 ${s.actor.padEnd(9)} loaded=${String(st?.loaded ?? false).padEnd(5)}` +
        (st?.error ? `  error=${st.error}` : ''),
    );
  }
  const m = (player as any).get3DMetrics?.(CAST[0]) ?? null;
  if (m) {
    const key = (k: string) => (typeof m[k] === 'number' ? fmt(m[k], 4) : 'n/a');
    say(
      `  度量 ${CAST[0]}: 模型高=${key('modelHeightM')}m 最低点=${key('modelMinY')}m ` +
        `中心x=${key('modelCenterX')}m 缩放=${key('scale')} 世界=(${key('worldX')},${key('worldY')}) ` +
        `舞台高=${key('stageHeight')} 框顶px=${key('boxTopPx')}`,
    );
    // glTF 根节点自带的变换：多出来的那一层身影就是它造成的。
    const gr = (m as any).gltfRoot;
    if (gr) {
      say(
        `  glTF 根节点变换: pos=(${gr.px},${gr.py},${gr.pz}) rot=(${gr.rx},${gr.ry},${gr.rz}) ` +
          `scale=(${gr.sx},${gr.sy},${gr.sz})` +
          (gr.sx !== 1 || gr.sy !== 1 || gr.sz !== 1
            ? '  ⚠️ 根节点带缩放 —— 叠在我的 group 上会出现第二个身影'
            : '  ✅ 根节点无缩放'),
      );
    }
  }
  // 手的位置客观量测：head 高度 vs hand 高度。
  // 这是判定"手是不是跑到头上去了"的硬指标，不依赖看图（我先看错过一次）。
  if (m?.boneWorld) {
    const w = m.boneWorld as Record<string, [number, number, number]>;
    const headY = w.Head?.[1];
    const rows = ['LeftHand', 'RightHand']
      .filter((k) => w[k])
      .map((k) => `${k} y=${fmt(w[k][1], 3)} x=${fmt(w[k][0], 3)}`);
    if (typeof headY === 'number') {
      const lh = w.LeftHand?.[1];
      const rh = w.RightHand?.[1];
      const above = [lh, rh].filter((y) => typeof y === 'number' && y > headY * 0.75).length;
      say(
        `  手位置: head_y=${fmt(headY, 3)}  ${rows.join('  ')}  ` +
          `→ ${above > 0 ? `⚠️ ${above} 只手高于 head_y×0.75（跑到头附近）` : '双手在头下方（正常）'}`,
      );
    }
  }

  // 画布是否真的画出了东西。
  // ⚠️ 判据不能是"opaque>0"：克隆骨骼出错时整只塌成一个点，画布上只有 2 个像素，
  // `>0` 会判成"画上去了"——我第一版就是这么被骗过去的。
  // 一个 140px 的角色至少占几千像素，所以取 500 做门槛（实测正常值在 2 万以上）。
  const MIN_OPAQUE_PX = 500;
  if (canvas) {
    const opaque = opaquePixelCount(canvas);
    const total = canvas.width * canvas.height;
    const pct = (opaque / Math.max(1, total)) * 100;
    const verdict =
      opaque < 0
        ? '← 采样失败'
        : opaque >= MIN_OPAQUE_PX
          ? `← 正常（门槛 ${MIN_OPAQUE_PX}px）`
          : `← 不足 ${MIN_OPAQUE_PX}px，3D 没正常画出来`;
    say(`画布不透明像素: ${opaque}/${total} (${fmt(pct, 2)}%) ${verdict}`);
  }

  // 命中判定：头/躯干中心应当命中，框角空白应当穿透。
  // ⚠️ 探针坐标必须按**真实布局**算，不能写死"贴右 26px"：多人时是均分站位。
  if (canvas) {
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    const size = SIZE;
    // 与 player/layout.ts 的 computeActorLefts 同口径：solo 贴右 26px；group 两端各留 26px 均分。
    const margin = 26;
    const firstLeft = COUNT === 1 ? w - size - margin : margin;
    const firstCenterX = firstLeft + size / 2;
    const lastCenterX =
      COUNT === 1 ? firstCenterX : margin + (w - margin * 2 - size) + size / 2;
    const probes: Array<{ label: string; x: number; y: number; want: 'hit' | 'pass' }> = [
      { label: '1号躯干', x: firstCenterX, y: h - size * 0.42, want: 'hit' },
      { label: '1号头部', x: firstCenterX, y: h - size * 0.86, want: 'hit' },
      { label: '1号脚下', x: firstCenterX, y: h - 1, want: 'pass' },
      { label: '1号框角', x: firstCenterX + size * 0.47, y: h - size * 0.02, want: 'pass' },
    ];
    if (COUNT > 1) {
      probes.push({ label: '末位躯干', x: lastCenterX, y: h - size * 0.42, want: 'hit' });
    } else {
      // 单人时画面正中一定是空的（角色贴在右边）。
      probes.push({ label: '画面正中', x: w / 2, y: h / 2, want: 'pass' });
    }
    for (const p of probes) {
      const opaque = (player as any).isOpaqueAt?.(p.x, p.y);
      const ok = p.want === 'hit' ? opaque === true : opaque === false;
      say(
        `命中 ${p.label.padEnd(6)} (${fmt(p.x, 0)},${fmt(p.y, 0)}) 期望=${p.want.padEnd(4)} ` +
          `实测=${opaque ? 'hit ' : 'pass'} ${ok ? 'OK' : '✗ 不符'}`,
      );
    }
  }

  say(`已发事件: ${sent.length ? sent.join(', ') : '(无)'}`);

  /* ── 三点五、待机是否真的在动 ───────────────────────────
   * 这一项对应两个真实缺陷：
   *  1. 用户反馈"待机动作很丑，都没怎么动"；
   *  2. 我刚查出 actor.ts 用 performance.now() 记起点、而 stage 传 THREE.Clock 相对时间，
   *     两套时钟差一整个起点 ⇒ elapsed 永远被夹成 0 ⇒ **每个动作都卡在首帧**。
   *
   * 判据：不播任何剧本，只让角色待在待机，隔 400ms 采一次骨骼，
   * 连采 8 次（跨 3.2 秒），看**同一根骨在不同时刻是否不同**。
   * 如果全相同 ⇒ 时间没在走（就是上面那个 bug）。
   */
  if (POSE_MODE !== 'rest') {
    const idleSamples: Array<Record<string, [number, number, number, number]>> = [];
    // ⚠️ 采样窗口必须覆盖**最长的那个待机层的完整周期**，否则量到的是局部低点。
    // 重心转移 7.4s、头部游移 9.6s ⇒ 采 10 秒（每 250ms 一次 = 40 次）。
    // 我第一版只采 3.2 秒，量出 Head 5.05° / Spine1 4.00°，
    // 但那很可能只是呼吸的幅度——重心转移和头部游移的峰值根本没采到。
    const IDLE_SAMPLES = 40;
    const IDLE_INTERVAL_MS = 250;
    for (let i = 0; i < IDLE_SAMPLES; i += 1) {
      const cur = (player as any).get3DMetrics?.(CAST[0]) ?? null;
      if (cur?.bones) idleSamples.push(cur.bones);
      await new Promise((r) => setTimeout(r, IDLE_INTERVAL_MS));
    }
    if (idleSamples.length >= 2) {
      // 逐骨算"这些采样里与第一次的最大夹角"，取全场最大。
      let maxDrift = 0;
      let maxBone = '';
      for (const name of Object.keys(idleSamples[0])) {
        for (let i = 1; i < idleSamples.length; i += 1) {
          const a = idleSamples[0][name];
          const b = idleSamples[i][name];
          if (!a || !b) continue;
          const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
          const ang = 2 * Math.acos(Math.min(1, dot));
          if (ang > maxDrift) {
            maxDrift = ang;
            maxBone = name;
          }
        }
      }
      say(
        `待机活性: 采样 ${idleSamples.length} 次/间隔 ${IDLE_INTERVAL_MS}ms（覆盖 10s ≥ 最长待机周期 9.6s）  ` +
          `最大骨漂移=${fmt(maxDrift, 4)} rad` +
          `（${maxBone || '?'}）` +
          (maxDrift > 0.02
            ? ' OK 时间在走'
            : ' ✗ 骨骼一动不动 —— 时间没在走（检查 actor.ts 的时钟口径）'),
      );

      // ── 幅度够不够：光"在动"不够，得看动多大 ──────────────
      // 用户反馈是"待机动作很丑，都没怎么动"。之前只验了"时间在走"，
      // 那只能证明不是时钟坏了，证明不了幅度看得见。
      // 判据：躯干/头部的最大漂移要 ≥ 2°（0.035 rad），否则肉眼几乎看不出。
      // 参照：第三方 VRM 程序化待机脊柱 z ±0.015 rad；MateEngine spine ±15°。
      const perBone: Array<{ name: string; deg: number }> = [];
      for (const name of Object.keys(idleSamples[0])) {
        let m = 0;
        for (let i = 1; i < idleSamples.length; i += 1) {
          const a = idleSamples[0][name];
          const b = idleSamples[i][name];
          if (!a || !b) continue;
          const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
          m = Math.max(m, 2 * Math.acos(Math.min(1, dot)));
        }
        perBone.push({ name, deg: (m * 180) / Math.PI });
      }
      perBone.sort((a, b) => b.deg - a.deg);
      const rows = perBone.slice(0, 6).map((p) => `${p.name}=${fmt(p.deg, 2)}°`);
      say(`  各骨最大漂移（度）: ${rows.join('  ')}`);
      const visible = perBone.filter((p) => p.deg >= 2).length;
      say(
        `  幅度判据: ${visible} 根骨 ≥2°（肉眼可见）` +
          (visible >= 2 ? ' OK 待机看得见在动' : ' ✗ 幅度太小 —— 这就是"没怎么动"'),
      );
    }
  }

  /* ── 四之二、Head 轴向标定：做"视线跟随"必须先知道 ──────────
   *
   * 调研结论（VPet / clawd-on-desk / airi）：让角色"活起来"最有效的一招是
   * **头部跟随光标**（眼球跟随我们做不了——资产没有眼球骨）。
   *
   * 但混元骨架的骨轴朝向不一定与世界轴对齐（手臂那次就踩过：
   * 我凭直觉写 Z 轴，手被甩到耳侧）。所以这里量的是**头骨自己的世界坐标变化**：
   * 转哪个轴，头是往水平方向走（yaw）还是往上下走（pitch）。
   *
   * 放在自检页而不是标定页：标定页在无头环境里 glb 一直加载不出来
   * （fetch 能拿到 5.2MB，GLTFLoader 却加载不出），而自检页能。
   */
  {
    const probeHead = (player as any).probeBone3D?.(CAST[0], 'Head', 'x', 0) ?? null;
    const base = probeHead?.Head ?? null;
    if (base) {
      say('Head 轴向标定（转 1.2 rad，看头骨世界坐标往哪跑）:');
      for (const axis of ['x', 'y', 'z'] as const) {
        for (const sign of [1, -1]) {
          const probe = (player as any).probeBone3D?.(CAST[0], 'Head', axis, 1.2 * sign);
          const head = probe?.Head;
          if (!head) continue;
          const dx = head[0] - base[0];
          const dy = head[1] - base[1];
          const dz = head[2] - base[2];
          const mag = { x: Math.abs(dx), y: Math.abs(dy), z: Math.abs(dz) };
          const axisOf = mag.x >= mag.y && mag.x >= mag.z ? 'x' : mag.y >= mag.z ? 'y' : 'z';
          const verdict =
            axisOf === 'x' ? '←→ 水平转头（yaw）'
            : axisOf === 'y' ? '↑↓ 抬头低头（pitch）'
            : '↕↔ 前后倾（roll）';
          say(
            `  Head${sign > 0 ? '+' : '-'}${axis}  Δx=${fmt(dx, 3)} Δy=${fmt(dy, 3)} Δz=${fmt(dz, 3)}  ${verdict}`,
          );
        }
      }
    } else {
      say('Head 轴向标定: 跳过（拿不到骨快照）');
    }
  }

  /* ── 四、动作驱动验证：骨骼是不是真的在动 ─────────────────
   * 只看"画面上有人"是不够的：角色可能站着不动，动作全废。
   * 这里逐个动作播一遍，比较关键骨四元数与待机态的差异，并校验头骨限幅在运行时确实生效
   * （姿态库那一段验的是纯函数，这一段验的是**接上渲染之后**的实际角度）。
   */
  const target = CAST[0];
  const poseRows: string[] = [];
  if (POSE_MODE === 'rest') {
    say('动作驱动: 跳过（rest 对照模式不播动作）');
  } else {
  /**
   * 基线：让角色回**纯 idle 姿态**再取骨快照。
   *
   * ⚠️ 不能用 claude 的待机动作（idle_saint → pray_shield）当基线：
   * claude 的待机本身就是"双手合十祈祷"，如果基线取它，再拿 pray_shield 来比，
   * 两者是同一个姿态，差值必然接近 0，会被误判成"这个动作没生效"。
   * 实测踩过：同一轮里另外五个动作都是 1.1+ rad，只有 pray_shield 是 0.003 rad。
   */
  player.playScript({
    ...buildScript(),
    scriptId: 'selfcheck-idle',
    timeline: [
      {
        atMs: 0,
        actor: target,
        slot: DEFAULT_SLOT_OF[target],
        // 用 `idle` 这个"中性站立"姿态当基线。它不在 claude 的 manifest 动作表里，
        // 但 3D 层会把它当合法动作（stage.play 只过滤 manifest 外的 id 是为了防止乱播，
        // 而 'idle' 在 stage3d/pose.ts 的 ACTION_CLIPS 里是明确定义的中性姿态）。
        action: 'idle',
        bubble: '',
        durationMs: 60_000,
        interruptible: true,
      },
    ],
  } as any);
  await new Promise((r) => setTimeout(r, 300));
  const base = (player as any).get3DMetrics?.(target) ?? null;
  if (base?.bones) {
    for (const action of ['wave_bye', 'peek', 'retreat', 'highfive', 'tea_sip', 'pray_shield']) {
      player.playScript({
        ...buildScript(),
        scriptId: `selfcheck-${action}`,
        timeline: [
          {
            atMs: 0,
            actor: target,
            slot: DEFAULT_SLOT_OF[target],
            action,
            bubble: '',
            durationMs: 60_000,
            // ⚠️ 这里必须是可打断的。
            // 播放器的 preempt 语义是「当前拍 interruptible=false 时，新剧本要等它播完」，
            // 我第一版把它写成 false 又给 60 秒时长，于是第一个动作锁了 60 秒，
            // 后面五个动作全被 wait-current 挡掉、一次 setFrame 都没发生——
            // 自检结果就变成"6 个动作全部没动"，而真实原因在自检脚本自己身上。
            interruptible: true,
          },
        ],
      } as any);
      // 采样到动作中段。
      // ⚠️ 单点采样会误判：`pray_shield` 这一类"首尾帧姿态几乎一样"的循环动作，
      // 在某个时刻采刚好落在插值低点，读出来只有 0.015 rad，看着像"没动"。
      // 所以沿时间轴多点采样取最大值——这才是"这个动作最大动到多少"的正确口径。
      let maxDelta = 0;
      let playing = '';
      const samples = 6;
      for (let si = 0; si < samples; si += 1) {
        await new Promise((r) => setTimeout(r, 130));
        const cur = (player as any).get3DMetrics?.(target) ?? null;
        if (!cur?.bones) continue;
        playing = (player as any).get3DAction?.(target) ?? '';
        for (const name of Object.keys(base.bones)) {
          const a = base.bones[name];
          const b = cur.bones[name];
          if (!a || !b) continue;
          // 四元数夹角：q 与 -q 表示同一旋转，所以先取绝对值。
          const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
          const ang = 2 * Math.acos(Math.min(1, dot));
          maxDelta = Math.max(maxDelta, ang);
        }
      }
      poseRows.push(
        `  ${action.padEnd(13)} 3D认为在播=${String(playing || '(n/a)').padEnd(13)} ` +
          `最大骨转角=${fmt(maxDelta, 3)} rad ${maxDelta > 0.05 ? 'OK' : '✗ 没动'}`,
      );
    }
  } else {
    poseRows.push('  拿不到 claude 的骨骼快照，动作驱动无法验证');
  }
  }
  say('动作驱动:');
  for (const row of poseRows) say(row);
  // 同步轨迹：每一跳都记着"收到了什么、当时 3D 层在不在"，跨层丢参数一眼就能看出来。
  const syncRows = ((player as any).getSyncLog?.() ?? []) as Array<{
    at: number;
    actor: string;
    action: string;
    stage3d: boolean;
    note: string;
  }>;
  say(`同步轨迹（最近 ${syncRows.length} 条）:`);
  for (const row of syncRows.slice(-14)) {
    say(`  t=${row.at} ${row.actor} → ${row.action}  3D=${row.stage3d ? '有' : '无'}  ${row.note}`);
  }

  // relayout 轨迹：查"角色左右闪"的直接证据。
  // 判据：同一段稳定状态下 vw / side 不该反复变；变了就是重排被错误地反复触发。
  const rl = ((player as any).getRelayoutLog?.() ?? []) as Array<{
    at: number;
    n: number;
    side: string;
    lefts: number[];
    renderSize: number;
    vw: number;
  }>;
  say(`relayout 轨迹（最近 ${rl.length} 次）:`);
  const vwSet = new Set(rl.map((r) => r.vw));
  const sideSet = new Set(rl.map((r) => r.side));
  for (const row of rl.slice(-12)) {
    say(`  t=${row.at} n=${row.n} vw=${row.vw} side=${row.side} size=${row.renderSize} lefts=[${row.lefts.join(',')}]`);
  }
  say(`  ⇒ 出现过的 vw=${[...vwSet].join('/')}  side=${[...sideSet].join('/')}`);
  if (vwSet.size > 1 || sideSet.size > 1) {
    say('  ⚠️ vw/side 在变 —— 这就是"角色左右闪"的机理，要去查谁在反复触发 relayout');
  } else {
    say('  ✅ vw/side 稳定 —— 站位不会闪');
  }

  // 气泡几何：用剧本刚播时抓到的那份（那时气泡一定还在）。
  for (const row of bubbleGeometry) say(row);
  for (const row of handPresence) say(row);

  // 给外部脚本一个稳定的完成标记（截图工具按它等）。
  (window as any).__SELFCHECK_DONE__ = true;
  document.title = '3D 自检完成';

  // 把报告与画布回传给本地服务落盘。
  // 为什么不靠 --screenshot：那个只等 load 事件，3D 要等 glb + 首帧，截早了就是空图。
  // 这里是"页面自己说它看到了什么"，且能带上原始画布像素。
  try {
    await fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `selfcheck-n${COUNT}${FORCED_ACTION ? '-' + FORCED_ACTION : ''}`,
        text: lines.join('\n'),
        canvas: canvas?.toDataURL('image/png') ?? null,
      }),
    });
  } catch (err) {
    say(`回传失败: ${String(err)}`);
  }
}

void main().catch((err) => {
  say(`FATAL: ${err && (err.stack || err.message || err)}`);
  (window as any).__SELFCHECK_DONE__ = true;
});
