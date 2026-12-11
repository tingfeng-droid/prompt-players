/**
 * player/styles.ts — 播放器自带样式（一次性注入 <style>，不依赖外部 CSS 文件）。
 *
 * 视觉口径：
 * - 舞台全透明，只有角色立绘、气泡、快捷按钮可命中；
 * - 角色固定 110px（DEFAULT_RENDER_SIZE_PX），底部对齐，六个槽位按宽度均分；
 * - 气泡在角色正上方，Grok 造谣台词（isBluff）加红色描边 + 恶魔角；
 * - 快捷按钮条固定在顶部居中，避免压住角色与气泡。
 */

export const STYLE_ID = 'dsh-stage-player-style';

export const PLAYER_CSS = `
.dsh-layer{position:absolute;inset:0;pointer-events:none;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif;-webkit-font-smoothing:antialiased;}
.dsh-slot{position:absolute;bottom:0;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;justify-content:flex-end;pointer-events:none;opacity:0;transition:opacity .22s ease;}
.dsh-slot[data-visible="true"]{opacity:1;}
.dsh-actor{width:110px;height:110px;display:block;pointer-events:auto;cursor:pointer;user-select:none;-webkit-user-drag:none;transition:transform .16s ease,filter .16s ease;filter:drop-shadow(0 6px 10px rgba(0,0,0,.35));}
.dsh-actor:hover{transform:translateY(-2px) scale(1.03);filter:drop-shadow(0 10px 16px rgba(0,0,0,.45));}
.dsh-actor[data-speaking="true"]{animation:dsh-bounce .5s ease;}
@keyframes dsh-bounce{0%{transform:none}30%{transform:translateY(-6px)}60%{transform:translateY(0)}80%{transform:translateY(-2px)}100%{transform:none}}
.dsh-bubble{position:absolute;bottom:118px;left:50%;transform:translateX(-50%) translateY(4px);max-width:230px;min-width:48px;padding:7px 11px;border-radius:12px;background:rgba(20,20,30,.92);color:#f2f4f8;font-size:12.5px;line-height:1.5;text-align:center;white-space:pre-wrap;word-break:break-word;pointer-events:auto;cursor:pointer;border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 22px rgba(0,0,0,.45);opacity:0;visibility:hidden;transition:opacity .18s ease,transform .18s ease;}
.dsh-bubble[data-show="true"]{opacity:1;visibility:visible;transform:translateX(-50%) translateY(0);}
.dsh-bubble::after{content:"";position:absolute;bottom:-6px;left:50%;margin-left:-6px;width:11px;height:11px;background:rgba(20,20,30,.92);border-right:1px solid rgba(255,255,255,.14);border-bottom:1px solid rgba(255,255,255,.14);transform:rotate(45deg);}
.dsh-bubble[data-bluff="true"]{border-color:rgba(255,86,86,.85);box-shadow:0 0 0 2px rgba(255,86,86,.22),0 8px 24px rgba(0,0,0,.5);}
.dsh-bubble[data-bluff="true"]::before{content:"\\1F608";position:absolute;top:-16px;left:-6px;font-size:15px;line-height:1;}
.dsh-quickbar{position:absolute;top:6px;left:50%;transform:translateX(-50%);display:none;gap:8px;pointer-events:auto;}
.dsh-quickbar[data-show="true"]{display:flex;}
.dsh-quick{padding:6px 12px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(28,28,40,.92);color:#eef1f6;font-size:12.5px;line-height:1.2;cursor:pointer;pointer-events:auto;box-shadow:0 6px 16px rgba(0,0,0,.35);transition:background .15s ease,transform .15s ease;}
.dsh-quick:hover{background:rgba(52,54,76,.96);transform:translateY(-1px);}
.dsh-quick[data-style="primary"]{border-color:rgba(96,168,255,.75);background:rgba(30,72,132,.92);}
.dsh-quick[data-style="danger"]{border-color:rgba(255,110,110,.75);background:rgba(120,32,32,.92);}
`;
