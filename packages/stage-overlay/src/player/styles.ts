/**
 * player/styles.ts — 播放器自带样式（一次性注入 <style>，不依赖外部 CSS 文件）。
 *
 * 结构上的关键决定（上一版的两个真 bug 都出在这里）：
 * 1. **气泡不是角色元素的子节点**。上一版气泡挂在 110px 宽的槽位里，
 *    绝对定位 `left:50%` 之后可用宽度只剩 55px、减内边距只有 33px，
 *    一行只能放两三个汉字，还会顶到窗口上沿被裁掉。
 *    现在气泡是舞台层的直接子节点，用 `width:max-content` + `max-width` 撑开，
 *    再用 JS 把它的中心夹在视口内，所以既能自适应长短、也不会越界。
 * 2. **角色是绝对定位的自由坐标**，不再靠六个等分列。solo 贴右、group 均分，
 *    由 layout.ts 算 left，窗口跟着内容缩放。
 *
 * 动效：常驻角色持续做呼吸（scaleY 1↔1.016，4.4s），切帧走 180ms 交叉淡入，
 * 说话时叠一个轻微弹跳。素材仍然是一动作一张静态图，靠这层"微动"避免看起来是死图。
 */

export const STYLE_ID = 'dsh-stage-player-style';

export const PLAYER_CSS = `
.dsh-layer{position:absolute;inset:0;pointer-events:none;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif;-webkit-font-smoothing:antialiased;}

/* ── 角色 ───────────────────────────────────────────────── */
.dsh-actor{position:absolute;bottom:0;width:var(--dsh-actor-size,140px);height:var(--dsh-actor-size,140px);pointer-events:auto;cursor:grab;user-select:none;-webkit-user-drag:none;transition:opacity .24s ease;will-change:transform;}
.dsh-actor[data-visible="false"]{opacity:0;pointer-events:none;}
.dsh-actor[data-dragging="true"]{cursor:grabbing;}
/* 两层微动：外层 sway 慢慢晃，内层 breath 呼吸。
   两个人的呼吸同频、同一个相位，一眼就能看出是同一段动画在循环，
   所以每个角色的时长和相位都在 ensureActor 里随机（CSS 变量）。
   ⚠️ 3D 模式下这两层必须关掉（见 .dsh-layer[data-render="3d"]）：
   3D 角色的呼吸/摇摆是由骨骼驱动的，CSS 再叠一层等于**两套动画各摆各的**，
   肉眼看到的就是"人物来回晃"。 */
.dsh-sway{position:absolute;inset:0;transform-origin:50% 100%;animation:dsh-sway var(--dsh-sway-dur,7s) ease-in-out var(--dsh-sway-delay,0s) infinite;pointer-events:none;will-change:transform;}
/* 3D 模式下呼吸/摇摆/说话点头全部由骨骼驱动，CSS 这几层必须停掉，
   否则隐藏帧还在空转动画（浪费 CPU），且一旦降级回 2D 时相位也是乱的。
   data-render 由 player 的 apply3DVisibility 写入。 */
.dsh-layer[data-render="3d"] .dsh-sway,
.dsh-layer[data-render="3d"] .dsh-breath{animation:none;}
@keyframes dsh-sway{0%,100%{transform:rotate(-0.55deg) translateX(-0.8px)}50%{transform:rotate(0.55deg) translateX(0.8px)}}
.dsh-breath{position:absolute;inset:0;transform-origin:50% 100%;animation:dsh-breath var(--dsh-breath-dur,3.6s) ease-in-out var(--dsh-breath-delay,0s) infinite;pointer-events:none;will-change:transform;}
@keyframes dsh-breath{0%,100%{transform:scaleY(1) translateY(0)}45%{transform:scaleY(1.04) translateY(-1px)}68%{transform:scaleY(1.018) translateY(0)}}
/* 叹气：一次比平时明显的深呼吸，长吸气 → 停 → 慢放 */
.dsh-actor[data-sigh="true"] .dsh-breath{animation:dsh-sigh 3.3s ease-in-out;}
@keyframes dsh-sigh{0%{transform:scaleY(1)}26%{transform:scaleY(1.058) translateY(-1px)}52%{transform:scaleY(1.05) translateY(-1px)}100%{transform:scaleY(1)}}
/* 说话时持续小幅点头，而不是"弹一下就没了" */
.dsh-actor[data-speaking="true"] .dsh-breath{animation:dsh-talk .54s ease-in-out infinite;}
@keyframes dsh-talk{0%,100%{transform:translateY(0) rotate(0)}22%{transform:translateY(-2px) rotate(-0.9deg)}66%{transform:translateY(-1px) rotate(0.9deg)}}
/* 立绘外圈"双色描边"：内白外深。
   桌宠浮在任意桌面壁纸上，黑丝在深底、白丝在浅底都会整块糊掉，只剩剪影看不见。
   这里用两层 drop-shadow 顺着 alpha 勾边：贴边一圈亮白、外面一圈深灰，
   深底靠白边读轮廓、浅底靠深边读轮廓，不用重画素材就能让丝袜在任何底色上有个界。 */
.dsh-frame{position:absolute;inset:0;width:var(--dsh-actor-size,140px);height:var(--dsh-actor-size,140px);opacity:0;transition:none;pointer-events:none;-webkit-user-drag:none;user-select:none;
  filter:
    drop-shadow(0 6px 11px rgba(0,0,0,.42))
    drop-shadow(0 0 1.3px rgba(255,255,255,.95))
    drop-shadow(0 0 2.4px rgba(8,8,14,.62));}
.dsh-frame[data-on="true"]{opacity:1;animation:dsh-pop .22s ease;}
/* 口型切换必须"瞬切"：帧图的 opacity 是 180ms 淡入，
   而嘴型每 120~140ms 就要换一次，淡入还没完成就换图 = 两张各一半 = 重影。
   说话期间给帧打这个标记，直接取消过渡。 */
.dsh-frame[data-instant="true"]{transition:none !important;animation:none !important;}
/* 换动作时轻轻一顿，让"切图"看起来像做了个动作 */
@keyframes dsh-pop{0%{transform:scale(.986)}62%{transform:scale(1.012)}100%{transform:scale(1)}}
.dsh-actor[data-speaking="true"] .dsh-frame[data-on="true"]{animation:dsh-hop .42s ease;}
@keyframes dsh-hop{0%{transform:translateY(0)}35%{transform:translateY(-7px)}72%{transform:translateY(1px)}100%{transform:translateY(0)}}
/* 脚下接地阴影：没有它整个人是"飘"在壁纸上的 */
.dsh-actor::before{content:"";position:absolute;left:50%;bottom:-1px;width:62px;height:9px;transform:translateX(-50%);border-radius:50%;background:radial-gradient(ellipse at center,rgba(0,0,0,.40),rgba(0,0,0,0) 72%);pointer-events:none;}
/* 在桌面上走动时用合成 bob 代替走路帧（暂时没有 walk 素材） */
.dsh-actor[data-walking="true"] .dsh-breath{animation:dsh-walk .32s ease-in-out infinite;}
@keyframes dsh-walk{0%,100%{transform:translateY(0) rotate(-1.4deg)}50%{transform:translateY(-5px) rotate(1.4deg)}}
.dsh-actor:hover .dsh-frame[data-on="true"]{filter:
    drop-shadow(0 9px 16px rgba(0,0,0,.5))
    drop-shadow(0 0 1.6px rgba(255,255,255,1))
    drop-shadow(0 0 3px rgba(8,8,14,.72))
    brightness(1.04);}

/* ── 气泡：白底深字、软阴影、尾巴跟着角色走 ───────────────
   上一版是近黑底 + 硬边框，压在动漫立绘旁边很违和；而且长句会被窗口边缘裁断。
   现在改成浅色气泡，宽度按"角色中心到最近屏幕边"算，尾巴用 CSS 变量跟着角色平移。

   ⚠️ box-sizing:border-box **必须有**。
   气泡有 padding:9px 13px 与 border:1px，没设 border-box 时 width 只算内容区：
   JS 里写 width:300px，实际占位变成 300 + 26 + 2 = 328px，右边必然溢出被窗口裁。
   而且 positionBubble 是按"测量到的宽度"居中算的，量 300 却占 328，
   气泡中心就整体偏左 14px —— 看起来就是"气泡和角色没对齐"。
   这条最初漏了，表现是"气泡跟角色的位置有偏移 + 右边被裁"，两个症状同一个根因。

   ⚠️ 写本文件的注释时**不要用反引号**：这段 CSS 是 JS 模板字符串，
   注释里的反引号会把模板提前闭合，tsc 会报一堆 "',' expected"。
   我在这条注释里踩过一次，别再来。 */
.dsh-bubble{box-sizing:border-box;position:absolute;bottom:calc(var(--dsh-actor-size,140px) + 8px);left:0;transform:translateY(6px);width:max-content;max-width:300px;padding:9px 13px;border-radius:14px;background:rgba(255,255,255,.97);color:#2b2d36;font-size:13px;line-height:1.55;text-align:center;white-space:normal;word-break:break-word;pointer-events:auto;cursor:pointer;border:1px solid rgba(20,20,30,.07);box-shadow:0 10px 26px rgba(0,0,0,.28);opacity:0;visibility:hidden;transition:opacity .18s ease,transform .18s ease;
  display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:6;overflow:hidden;}
.dsh-bubble[data-show="true"]{opacity:1;visibility:visible;transform:translateY(0);}
.dsh-bubble::after{content:"";position:absolute;bottom:-6px;left:var(--dsh-tail-x,50%);margin-left:-6px;width:12px;height:12px;background:inherit;border-right:1px solid rgba(20,20,30,.07);border-bottom:1px solid rgba(20,20,30,.07);transform:rotate(45deg);}
.dsh-bubble[data-bluff="true"]{border-color:rgba(226,72,72,.55);box-shadow:0 0 0 2px rgba(226,72,72,.14),0 10px 26px rgba(0,0,0,.3);}
.dsh-bubble[data-bluff="true"]::before{content:"\\1F608";position:absolute;top:-16px;left:-7px;font-size:15px;line-height:1;}

/* ── 快捷按钮 ────────────────────────────────────────────── */
.dsh-quickbar{position:absolute;top:6px;left:50%;transform:translateX(-50%);display:none;gap:8px;pointer-events:auto;flex-wrap:nowrap;}
.dsh-quickbar[data-show="true"]{display:flex;}
.dsh-quick{padding:6px 12px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(28,28,40,.94);color:#eef1f6;font-size:12.5px;line-height:1.2;white-space:nowrap;cursor:pointer;pointer-events:auto;box-shadow:0 6px 16px rgba(0,0,0,.35);transition:background .15s ease,transform .15s ease;}
.dsh-quick:hover{background:rgba(52,54,76,.96);transform:translateY(-1px);}
.dsh-quick[data-style="primary"]{border-color:rgba(96,168,255,.75);background:rgba(30,72,132,.92);}
.dsh-quick[data-style="danger"]{border-color:rgba(255,110,110,.75);background:rgba(120,32,32,.92);}
`;
