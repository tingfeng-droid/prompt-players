/**
 * stage3d-calibrate.ts — **骨架轴向标定页**（不是产品入口，是量测工具）。
 *
 * 为什么需要它：混元导出的骨架里，每根骨的局部坐标系朝向不一定与世界轴对齐，
 * "绕 X 转 = 抬手"这种直觉在这套资产上是否成立**必须实测**。
 * 我此前凭直觉把手臂写成绕 Z 轴，结果双手被横着甩到了耳侧——
 * 这种错光读代码看不出来，只能靠量：转一下，读手骨的世界坐标，看它往哪跑。
 *
 * 输出是一张表：每根骨 × 每个轴 × 正负，转 0.5 rad 之后手到了哪。
 * 判据很直接——我们想要"手往下"（y 减小）或"手往身体侧收"（|x| 减小）。
 */

import { DEFAULT_SLOT_OF } from '@dsh-stage/protocol';
import type { ActorId, PlayScriptMessage } from '@dsh-stage/protocol';

import { createStagePlayer } from './src/player/index';
import { webglAvailable } from './src/stage3d/stage';

const reportEl = document.getElementById('report') as HTMLPreElement;
const stageEl = document.getElementById('stage') as HTMLDivElement;

const lines: string[] = [];
function say(text: string): void {
  lines.push(text);
  reportEl.textContent = lines.join('\n');
}

const ACTOR: ActorId = 'claude';
/**
 * 标定用的探针骨：先看手臂链，再看腿。
 *
 * ⚠️ 2026-12-12 补进 `LeftShoulder`：我此前凭直觉给待机写了
 * `LeftShoulder z ±2.2°`（"耸肩"），而标定表里根本没这根骨——
 * 它的局部轴向未知，可能把整条手臂带偏。没标定过的骨一律不写，要写先标定。
 */
const PROBE_BONES = [
  'LeftArm',
  'LeftForeArm',
  'LeftHand',
  'LeftShoulder',
  'LeftUpLeg',
  'LeftLeg',
  'Spine1',
  'Head',
];
const AXES: Array<'x' | 'y' | 'z'> = ['x', 'y', 'z'];
/** 标定角度：0.5 rad ≈ 28.6°，够看出方向，又不至于把模型扯变形。 */
const ANGLE = 0.5;
/**
 * 大角度复验：小角度的位移很容易被噪声淹没（0.5 rad 时手只动了 4~9 个归一单位），
 * 用 1.2 rad（≈69°）再看一遍，方向才不会被噪声带偏。
 */
const ANGLE_BIG = 1.2;
/**
 * 小角度专项：给待机加"手臂小幅摆动"前必须先量这个。
 *
 * 为什么单独一档：待机摆动只能用很小的角度（±6°~15°），
 * 而 0.5 rad 的标定结果不能线性外推——实测 0.5 rad 时 LeftArm 绕 X 只动 Δy +2.58，
 * 1.2 rad 时却是 +11.9，比例对不上（1.2/0.5 = 2.4 倍角度，位移却是 4.6 倍）。
 * 小角度下到底哪个轴有效、动多少，必须直接量。
 *
 * 判据口径：手臂长约 0.168 m、角色 1.157 m 高显示成 140px（1 m ≈ 121px），
 * 所以 6° (0.105 rad) 的摆动只让手移动约 0.168×0.105 = 1.8 cm ≈ 2.1 px —— 肉眼基本看不出。
 * 要看得见（≥4px）得约 12°。这个换算是选角度的依据。
 */
const ANGLES_SMALL = [0.105, 0.21, 0.26];

function fmt(v: number): string {
  return (v >= 0 ? '+' : '') + v.toFixed(3);
}

function buildScript(action: string): PlayScriptMessage {
  return {
    type: 'PLAY_SCRIPT',
    scriptId: 'calibrate',
    mode: 'solo_idle',
    priority: 'high',
    autoDismissMs: 600_000,
    cast: [ACTOR],
    preempt: 'replace',
    timeline: [
      {
        atMs: 0,
        actor: ACTOR,
        slot: DEFAULT_SLOT_OF[ACTOR],
        action,
        bubble: '',
        durationMs: 60_000,
        interruptible: true,
      },
    ],
  };
}

async function main(): Promise<void> {
  const container = document.createElement('div');
  container.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
  stageEl.appendChild(container);

  const player = createStagePlayer({ verbose: true, renderSize: 140 });
  player.mount(container as any, {
    send: () => {},
    getScriptId: () => 'calibrate',
  });
  player.playScript(buildScript('idle_saint'));

  // 等 3D 就绪（判据：claude 报 loaded=true，与自检页同口径）。
  const deadline = Date.now() + 25_000;
  let ready = false;
  let lastDiag = '[]';
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 60));
    const diag = ((player as any).get3DStatus?.() ?? []) as Array<{ actor: string; loaded: boolean }>;
    lastDiag = JSON.stringify(diag);
    if (diag.find((d) => d.actor === 'claude' && d.loaded)) {
      ready = true;
      break;
    }
  }
  say(`3D 就绪: ${ready ? '是' : '否（超时）'}`);
  if (!ready) {
    // ⚠️ 报出真实状态：之前只写"超时"，看不出是 WebGL 没有、glb 没加载、
    // 还是 status 接口没转发 —— 排查时等于没信息。
    say(`  WebGL: ${webglAvailable() ? '可用' : '不可用'}`);
    say(`  get3DStatus: ${lastDiag}`);
    say(`  画布数: ${document.querySelectorAll('canvas').length}`);
    // 直接 fetch 一次 glb，把状态码与长度打出来（区分"没找到"与"加载中"）。
    try {
      const probe = await fetch('./models/claude.glb', { method: 'GET' });
      const buf = await probe.arrayBuffer();
      say(`  fetch models/claude.glb → HTTP ${probe.status} 字节=${buf.byteLength}`);
    } catch (err) {
      say(`  fetch models/claude.glb 失败: ${String(err)}`);
    }
    finish();
    return;
  }

  // 先冻结成 rest，拿到"什么都不转"的基线坐标。
  (player as any).freezeRest3D?.(true);
  await new Promise((r) => setTimeout(r, 300));
  const baseProbe = (player as any).probeBone3D?.(ACTOR, 'Spine1', 'x', 0) ?? null;
  // 实测缩放：小角度专项换算像素要用（1 归一单位 = scale px，见下面说明）。
  const m0 = (player as any).get3DMetrics?.(ACTOR) ?? null;
  say('基线（rest，不转任何角度），坐标按模型高度归一：');
  if (baseProbe) {
    for (const k of ['Head', 'LeftHand', 'RightHand']) {
      const p = baseProbe[k];
      if (p) say(`  ${k.padEnd(11)} x=${fmt(p[0])} y=${fmt(p[1])} z=${fmt(p[2])}`);
    }
  }
  if (m0) {
    say(
      `  实测缩放 scale=${fmt(Number(m0.scale ?? 0))}  模型高=${fmt(Number(m0.modelHeightM ?? 0))}m` +
        `（1 归一单位 = 模型高 px）`,
    );
  }
  say('');

  // 逐骨逐轴标定。
  say(`标定（转 ${ANGLE} rad，看**左手**往哪跑；Δy<0 = 手往下，Δ|x|<0 = 手往身体收）：`);
  say(`  ${'骨'.padEnd(13)}${'轴'.padEnd(4)}${'左手 x'.padEnd(10)}${'左手 y'.padEnd(10)}${'Δy'.padEnd(10)}${'判定'}`);
  const baseY = baseProbe?.LeftHand?.[1] ?? 0;
  const baseX = baseProbe?.LeftHand?.[0] ?? 0;
  for (const bone of PROBE_BONES) {
    for (const axis of AXES) {
      // 正负各试一次，方向才完整。
      for (const sign of [1, -1]) {
        const probe = (player as any).probeBone3D?.(ACTOR, bone, axis, ANGLE * sign);
        if (!probe) continue;
        const hand = probe.LeftHand;
        if (!hand) continue;
        const dy = hand[1] - baseY;
        const dx = hand[0] - baseX;
        // 判定：把"手往下/往内收"认作自然下垂的方向。
        const verdict =
          Math.abs(dy) < 0.01 && Math.abs(dx) < 0.01
            ? '几乎不动'
            : dy < -0.05
              ? '↓手往下（好）'
              : dy > 0.05
                ? '↑手抬起'
                : dx < -0.05
                  ? '←手内收（好）'
                  : dx > 0.05
                    ? '→手外张'
                    : '小幅变化';
        const label = `${bone}${sign > 0 ? '+' : '-'}${axis}`;
        say(
          `  ${label.padEnd(15)}${axis.padEnd(4)}${fmt(hand[0]).padEnd(10)}${fmt(hand[1]).padEnd(10)}` +
            `${fmt(dy).padEnd(10)}${verdict}`,
        );
      }
    }
  }

  // 大角度复验：只看手臂链，确认"哪个轴真的能抬手"。
  say('');
  say(`大角度复验（转 ${ANGLE_BIG} rad ≈ ${Math.round((ANGLE_BIG * 180) / Math.PI)}°）：`);
  say(`  ${'骨+轴'.padEnd(16)}${'左手 y'.padEnd(11)}${'Δy'.padEnd(11)}${'左手 x'.padEnd(11)}${'Δx'.padEnd(11)}判定`);
  for (const bone of ['LeftArm', 'LeftForeArm']) {
    for (const axis of AXES) {
      for (const sign of [1, -1]) {
        const probe = (player as any).probeBone3D?.(ACTOR, bone, axis, ANGLE_BIG * sign);
        const hand = probe?.LeftHand;
        if (!hand) continue;
        const dy = hand[1] - baseY;
        const dx = hand[0] - baseX;
        const label = `${bone}${sign > 0 ? '+' : '-'}${axis}`;
        const verdict =
          dy < -0.10 ? '↓↓ 手明显放下'
          : dy > 0.10 ? '↑↑ 手明显抬起'
          : dx < -0.10 ? '←← 手明显内收'
          : dx > 0.10 ? '→→ 手明显外张'
          : '变化小';
        say(
          `  ${label.padEnd(17)}${fmt(hand[1]).padEnd(11)}${fmt(dy).padEnd(11)}` +
            `${fmt(hand[0]).padEnd(11)}${fmt(dx).padEnd(11)}${verdict}`,
        );
      }
    }
  }

  // ── Head 专项：视线跟随要靠它 ──────────────────────────────
  //
  // 做"头部跟随光标"（调研项 1）之前必须知道：转 Head 的哪个轴，
  // 头会往**水平**方向转（yaw）还是往**上下**转（pitch）。
  // 混元骨架的骨轴朝向不一定与世界轴对齐（手臂那次就踩过），
  // 所以这里量的是**头骨自己的世界坐标变化**，不是猜轴。
  say('');
  say(`Head 专项（转 ${ANGLE_BIG} rad，看头骨世界坐标往哪跑）：`);
  say(`  ${'骨+轴'.padEnd(16)}${'头 x'.padEnd(11)}${'Δx'.padEnd(11)}${'头 y'.padEnd(11)}${'Δy'.padEnd(11)}${'头 z'.padEnd(11)}${'Δz'.padEnd(11)}判定`);
  const baseHead = (player as any).probeBone3D?.(ACTOR, 'Head', 'x', 0)?.Head ?? null;
  const hx = baseHead?.[0] ?? 0;
  const hy = baseHead?.[1] ?? 0;
  const hz = baseHead?.[2] ?? 0;
  for (const axis of AXES) {
    for (const sign of [1, -1]) {
      const probe = (player as any).probeBone3D?.(ACTOR, 'Head', axis, ANGLE_BIG * sign);
      const head = probe?.Head;
      if (!head) continue;
      const dx = head[0] - hx;
      const dy = head[1] - hy;
      const dz = head[2] - hz;
      // 判定：横向变化最大 ⇒ 那是 yaw（左右转头）；纵向变化最大 ⇒ pitch（抬头低头）。
      const mag = { x: Math.abs(dx), y: Math.abs(dy), z: Math.abs(dz) };
      const axisOf = mag.x >= mag.y && mag.x >= mag.z ? 'x' : mag.y >= mag.z ? 'y' : 'z';
      const verdict =
        axisOf === 'x' ? '←→ 水平转头（yaw）'
        : axisOf === 'y' ? '↑↓ 抬头低头（pitch）'
        : '↕↔ 前后倾（roll）';
      const label = `Head${sign > 0 ? '+' : '-'}${axis}`;
      say(
        `  ${label.padEnd(17)}${fmt(head[0]).padEnd(11)}${fmt(dx).padEnd(11)}${fmt(head[1]).padEnd(11)}` +
          `${fmt(dy).padEnd(11)}${fmt(head[2]).padEnd(11)}${fmt(dz).padEnd(11)}${verdict}`,
      );
    }
  }

  // 小角度专项：给待机加"手臂小幅摆动"前必须先量这个。
  //
  // ⚠️ 像素换算我错了三次，这里写清正确口径（用实测反推验证过）：
  // `probeBone` 返回 `世界坐标(px) / modelHeightM`，而正交相机 1 世界单位 = 1 px。
  // ⇒ **1 归一单位 = modelHeightM px ≈ 1.157 px**，所以 `px = Δ × modelHeightM`。
  // 我先按 140 算（6° 报 254.9px），又按 scale=111.3 算（报 202.7px），都不对。
  // 反推验证：stageHeight=908 时 baseY=-451.2，腕 0.5m ⇒ world=-395.55 ⇒ norm=-341.905，
  // 与实测基线 -341.882 吻合。
  //
  // 📌 结论对"要不要给待机加手臂摆动"很关键：
  // 6° 只让手移动约 2.1px、12° 约 4.2px、15° 约 5.2px。
  // 而手臂一旦转动，deepseek 的手就会进到头发里（实测过，见 rice_alert 的教训）。
  // ⇒ 待机**不值得**为 2~5px 的位移冒手臂风险；把幅度放在躯干和头部更划算。
  say('');
  say('小角度专项（给待机"手臂小幅摆动"选轴与角度用）：');
  const hM = Number(m0?.modelHeightM ?? 0) > 0 ? Number(m0.modelHeightM) : 1.1569;
  say(`  换算：1 归一单位 = modelHeightM = ${hM.toFixed(4)} px（正交相机 1 世界单位 = 1px）`);
  say(`  ${'骨+轴'.padEnd(16)}${'角度'.padEnd(8)}${'Δy'.padEnd(10)}${'Δx'.padEnd(10)}${'Δz'.padEnd(10)}手移动`);
  for (const bone of ['LeftArm', 'LeftForeArm', 'LeftShoulder']) {
    for (const axis of AXES) {
      for (const sign of [1, -1]) {
        for (const ang of ANGLES_SMALL) {
          const probe = (player as any).probeBone3D?.(ACTOR, bone, axis, ang * sign);
          const hand = probe?.LeftHand;
          if (!hand) continue;
          const dy = hand[1] - baseY;
          const dx = hand[0] - baseX;
          const dz = hand[2] - (baseProbe?.LeftHand?.[2] ?? 0);
          const px = Math.hypot(dx, dy, dz) * hM;
          const deg = Math.round((ang * 180) / Math.PI);
          const label = `${bone}${sign > 0 ? '+' : '-'}${axis}`;
          say(
            `  ${label.padEnd(16)}${String(deg).padEnd(8)}${fmt(dy).padEnd(10)}${fmt(dx).padEnd(10)}` +
              `${fmt(dz).padEnd(10)}${px.toFixed(1)}px${px < 4 ? '  ← 肉眼难辨' : ''}`,
          );
        }
      }
    }
  }

  finish();

  function finish(): void {
    (window as any).__CALIBRATE_DONE__ = true;
    document.title = '轴向标定完成';
    void fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'calibrate', text: lines.join('\n') }),
    }).catch(() => {});
  }
}

void main().catch((err) => {
  say(`FATAL: ${err && (err.stack || err.message || err)}`);
  (window as any).__CALIBRATE_DONE__ = true;
});
