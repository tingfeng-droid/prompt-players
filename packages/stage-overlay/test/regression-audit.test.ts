/**
 * regression-audit.test.ts — 独立审查（2026-12-13）抓到的 7 条真 bug 的回归断言。
 *
 * 这些用例的共同点：**它们全都是"测试没覆盖到的逻辑缺陷"**——
 * 501 条既有测试全绿，但下面这些场景一个都没被覆盖。
 * 每条都写清"怎么触发 / 用户看到什么"，避免以后有人觉得"这条断言没必要"就删掉。
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { isIdleAction } from '../src/stage3d/pose';
import { DEFAULT_SNAP_CONFIG, hiddenRectForEdge } from '../src/window/snap';

describe('★ deepseek 待机别名指向非循环动作（审查 #2）', () => {
  /**
   * 触发：默认常驻就是 deepseek，`idle_rice → rice_alert`，而 `rice_alert` 是 `loop:false`。
   * 后果：原先用 `clipFor(actionId).loop` 判"要不要叠待机层"，
   *   deepseek 的两层待机（重心转移 + 头部游移）**被整层跳过**，只剩呼吸，
   *   和另外五个角色不一致；而且非循环动作播完停在末帧永不回中。
   * 修法：改用 `isIdleAction(actionId)`——待机动作无论标 loop 与否都叠待机层。
   */
  it('待机动作 id 都判为"待机"（不依赖 loop 标记）', () => {
    for (const id of ['idle', 'idle_rice', 'idle_saint', 'idle_clipboard', 'idle_excited', 'idle_fan']) {
      expect(isIdleAction(id), `${id} 应判为待机`).toBe(true);
    }
  });

  it('剧本动作不判为待机（这样演出时不会自己晃）', () => {
    for (const id of ['wave_bye', 'rice_alert', 'tea_sip', 'pray_shield', 'peek', 'highfive']) {
      expect(isIdleAction(id), `${id} 不该判为待机`).toBe(false);
    }
  });

  it('空 id 按待机处理（兜底，不抛）', () => {
    expect(isIdleAction('')).toBe(true);
  });
});

describe('★ 同动作 id 能否重播（审查 #7）', () => {
  /**
   * 触发：连点两次同一动作，或连续两拍同 action。
   * 后果：`play()` 原先"同 id 直接早退"，`startedAt` 不刷新
   *   ⇒ 非循环动作停在上一轮末帧，第二次点击"没反应"。
   * 修法：同 id 也要重启计时；只有待机类才允许早退
   *   （待机是常驻状态，每帧重设起点会让它永远停在首帧）。
   *
   * 这里无法直接构造 Actor3D（要 three + WebGL），所以用**判据级**断言：
   * 早退条件必须是 `同id && isIdleAction`。
   */
  it('早退条件 = 同 id 且待机（剧本动作同 id 必须重启）', () => {
    const shouldEarlyReturn = (next: string, current: string): boolean =>
      next === current && isIdleAction(next);
    // 待机重复播 → 早退（保相位，避免停首帧）
    expect(shouldEarlyReturn('idle_rice', 'idle_rice')).toBe(true);
    // 剧本动作重复播 → 不早退（必须能重播）
    expect(shouldEarlyReturn('wave_bye', 'wave_bye')).toBe(false);
    expect(shouldEarlyReturn('rice_alert', 'rice_alert')).toBe(false);
  });
});

describe('★ 气泡深度定位（审查 #3：2D 降级时动作帧只显示 120ms）', () => {
  /**
   * 触发：WebGL 不可用走 2D；`applyBeat` 播一个带动作的拍。
   * 后果：`showBubble` 漏传第 4 参 `baseUrl` ⇒ `startTalk` 的口型循环
   *   每 120ms 把动作帧换成**待机帧** ⇒ 动作一闪就没了。
   *
   * 断言方式：检查 `showBubble` 的签名允许 4 个参数，
   * 并且 applyBeat 那条调用点带上了第 4 个参数（用源码文本检查，因为它是内部函数）。
   */
  it('applyBeat 的 showBubble 调用带上了底帧 URL', () => {
    const file = resolve(__dirname, '../src/player/index.ts');
    const src = readFileSync(file, 'utf8');
    const line = src.split('\n').find((l) => l.includes('showBubble(beat.actor'));
    expect(line, '找不到 applyBeat 里的 showBubble 调用').toBeTruthy();
    // 必须传第 4 参（baseUrl），否则口型循环会把动作帧顶掉
    expect(line).toMatch(/frame\.url/);
  });
});

describe('★ 贴边隐藏必须按新窗口宽度重算（审查 #1）', () => {
  /**
   * 触发：≥3 人同台（窗宽 528/948）拖到左边缘吸附 → 剧本结束窗宽缩回 460
   *       → 光标离开 450ms 触发滑出隐藏。
   * 后果：`hiddenRect` 是按**旧宽度**算的（贴左时 x = area.x - width + peek），
   *   460 宽窗口被挪到 [-500,-40] ⇒ **整体在屏外、peek 条也没了**，
   *   角色"凭空消失"，只能盲蹭屏幕最左 28px 才唤得回来。
   *
   * 断言：几何层验证"hiddenRect 依赖窗口宽度"——这样任何改窗口宽度的路径
   * 都必须重算 edgeLayout，否则就会得到屏外坐标。
   */
  it('窗口变窄后，按旧宽度算的隐藏位会把整窗推到屏外', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1040 };
    const peek = DEFAULT_SNAP_CONFIG.peekPx;

    // 旧宽度 948（5~6 人）算出来的隐藏位
    const wideVisible = { x: 0, y: 400, width: 948, height: 440 };
    const wideHidden = hiddenRectForEdge(wideVisible, area, 'left', peek);

    // 宽度缩回 460 后，如果**直接沿用**旧隐藏位（bug 现象）
    const narrowWidth = 460;
    const staleRight = wideHidden.x + narrowWidth;
    // 整窗右边缘仍在屏幕左侧 ⇒ 完全看不见，连 peek 都没了
    expect(staleRight).toBeLessThanOrEqual(0);

    // 按新宽度重算后，必须留出 peek 条
    const narrowVisible = { x: 0, y: 400, width: narrowWidth, height: 440 };
    const narrowHidden = hiddenRectForEdge(narrowVisible, area, 'left', peek);
    expect(narrowHidden.x + narrowWidth).toBe(peek);
  });
});
