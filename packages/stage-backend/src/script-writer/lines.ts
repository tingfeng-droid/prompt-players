/**
 * 六角色人设台词（契约 5.4 + 方案 3.2 / 5.2）。
 *
 * 真假滤镜：
 * - gpt / gemini / claude / deepseek / qwen：100% 真话，只引用 FactView 里的真实字段；
 * - grok：bluffAllowed=true 时允许夸张造谣（isBluff 由 timeline 层打标），
 *   但假话必须挂钩真实模块/软件（anchor），没有真实名称时只对「事件本身」夸张，不虚构名字；
 * - bluffAllowed=false（critical 禁演红线）时 grok 也只说真话，且不会出现 isBluff 拍子。
 *
 * 所有数字/文件名都来自 fields；缺字段走中性措辞，模板内不写死任何业务数据。
 */

import type { ActorId, FactEvent, FactKind, StageMode } from '@dsh-stage/protocol';
import {
  attemptPhrase,
  charPhrase,
  filePhrase,
  filesChangedPhrase,
  linePhrase,
  sceneLabel,
  testPhrase,
  unreadPhrase,
  type FactView,
} from './fields';

export interface LineContext {
  fact: FactEvent;
  view: FactView;
  kind: FactKind;
  mode: StageMode;
  /** false = 高危禁演红线，grok 不得造谣。 */
  bluffAllowed: boolean;
}

function joinParts(parts: Array<string | null | undefined>): string {
  return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join('，');
}

// ───────────────────────── gpt：条理化真话锚点 ─────────────────────────

/** 只从真实字段组装「第一/第二」要点；没有任何可核实数据时返回空数组。 */
function gptPoints(v: FactView, kind: FactKind): string[] {
  const points: string[] = [];

  const loc = [filePhrase(v), linePhrase(v)].filter(Boolean).join(' ');
  if (v.file || v.module || v.line !== null || v.errorType) {
    const detail = [loc, v.errorType ? `错误类型为 ${v.errorType}` : null].filter(Boolean).join('，');
    points.push(detail);
  }
  const test = testPhrase(v);
  if (test) points.push(test);
  const unread = unreadPhrase(v);
  if (unread) points.push(`${v.appName ? `${v.appName} ` : ''}${unread}`);
  const chars = charPhrase(v);
  if (chars) points.push(`剪贴板内容${chars}`);
  const changed = filesChangedPhrase(v);
  if (changed) points.push(changed);
  const attempt = attemptPhrase(v);
  if (attempt && (kind === 'RETRY_PIVOT' || v.attempt !== null)) points.push(attempt);
  if (v.dilemma) points.push(`纠结的两个选项是「${v.dilemma[0]}」与「${v.dilemma[1]}」`);
  if (v.newApproach) points.push(`新方案为 ${v.newApproach}`);
  if (v.agentName) points.push(`来自子代理 ${v.agentName}`);
  return points;
}

const CN_ORDINALS = ['第一', '第二', '第三', '第四', '第五', '第六', '第七', '第八', '第九', '第十'];
const CN_CARDINALS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function gptLine(ctx: LineContext): string {
  const { view: v, kind } = ctx;
  const points = gptPoints(v, kind);
  if (points.length === 0) {
    return '综上所述，目前没有可核实的具体数据，我只播报能确认的事实，不替谁猜。';
  }
  if (points.length === 1) {
    return `综上所述，真实情况只有一点：${points[0]}。`;
  }
  const enumerated = points
    .map((p, i) => `${CN_ORDINALS[i] ?? `第${i + 1}`}，${p}`)
    .join('；');
  const countWord = CN_CARDINALS[points.length] ?? String(points.length);
  return `综上所述，真实情况有${countWord}点：${enumerated}。`;
}

// ───────────────────────── 各角色台词 ─────────────────────────

function deepseekLine(ctx: LineContext): string {
  const { view: v, kind } = ctx;
  switch (kind) {
    case 'CLUE_OR_ERROR':
    case 'CLIPBOARD_ERROR_STACK': {
      const loc = [filePhrase(v), linePhrase(v)].filter(Boolean).join(' ');
      const err = v.errorType ? `（${v.errorType}）` : '';
      return `呜哇！刚扒了两口米饭，就听到${loc}那边响警报了${err}！`;
    }
    case 'APP_UNREAD_CHANGED': {
      const unread = unreadPhrase(v);
      return `呜哇，${v.appName ?? '那个软件'}好像又有新动静了${unread ? `，${unread}` : ''}，先让我扒口米饭压压惊……`;
    }
    case 'CLIPBOARD_LONG_CONTENT':
      return `这么长一段文字，先让我扒口米饭慢慢看，别噎着……`;
    case 'TASK_COMPLETED': {
      const extra = [testPhrase(v), filesChangedPhrase(v)].filter(Boolean).join('，');
      return `呼——米饭还没扒完，任务就完工啦${extra ? `，${extra}` : ''}！`;
    }
    case 'TASK_STARTED':
      return `收到新活儿，我先扒口米饭垫垫肚子，这就开工！`;
    case 'RETRY_PIVOT': {
      const attempt = attemptPhrase(v);
      return `第一次没过去？没事，我再扒口米饭${attempt ? `，${attempt}` : ''}，换个法子试试！`;
    }
    case 'WINDOW_SCENE_CHANGED':
      return `嗯？切到${sceneLabel(v.scene)}了，我继续守着我的米饭碗。`;
    case 'LATE_NIGHT_ACTIVE':
      return `都这个点了还在忙，米饭都凉啦，先歇会儿吧呜……`;
    case 'USER_INTERACTION':
      if (v.droppedText !== null) return `收到！我这就张嘴把它吞下去，交给 dsh 归档！`;
      return `呜？你点我啦？我在呢，米饭给你留一口！`;
    default:
      return `我在呢，先让我扒口米饭想想……`;
  }
}

function claudeLine(ctx: LineContext): string {
  const { view: v, kind, bluffAllowed } = ctx;
  if (!bluffAllowed) {
    // 高危红线：先致意，再祈祷，只陈述真实字段，不编造处置结果。
    const loc = [filePhrase(v), linePhrase(v)].filter(Boolean).join(' ');
    return `非常抱歉打扰一下，眼下是需要认真对待的高危情况，我先双手合十祈祷这不是不可逆的操作${loc ? `，涉及${loc}` : ''}；请以 gpt 播报的真实信息为准，谨慎确认。`;
  }
  switch (kind) {
    case 'CLUE_OR_ERROR':
    case 'CLIPBOARD_ERROR_STACK': {
      const loc = [filePhrase(v), linePhrase(v)].filter(Boolean).join(' ');
      return `非常抱歉打扰一下，不过从架构稳健性的角度来看，${loc}的问题建议尽快确认处理。`;
    }
    case 'TASK_STARTED':
      return `非常抱歉打扰一下，我已准备好接手${v.module ? `模块 ${v.module}` : '当前任务'}，会先理清边界再动手。`;
    case 'RETRY_PIVOT':
      return `非常抱歉打扰一下，换方案前我会先确认上一次尝试的边界，避免重复踩坑。`;
    case 'TASK_COMPLETED': {
      const test = testPhrase(v);
      return `非常抱歉打扰一下，任务已完工${test ? `，${test}` : ''}，建议再做一次回归确认。`;
    }
    case 'WINDOW_SCENE_CHANGED':
      return `切到${sceneLabel(v.scene)}啦，我来陪你一起专注。`;
    case 'LATE_NIGHT_ACTIVE':
      return `非常抱歉打扰一下，夜深了，建议先休息，剩下的明天再处理也不迟。`;
    case 'USER_INTERACTION':
      return `非常抱歉打扰一下，我在这里，有什么需要我先帮你梳理的吗？`;
    default:
      return `非常抱歉打扰一下，我在这里，有什么需要我先帮你梳理的吗？`;
  }
}

function geminiLine(ctx: LineContext): string {
  const { view: v, kind } = ctx;
  switch (kind) {
    case 'CLUE_OR_ERROR':
    case 'CLIPBOARD_ERROR_STACK': {
      const loc = [filePhrase(v), linePhrase(v)].filter(Boolean).join(' ');
      return `极其极其关键的线索！${loc}被我抓到啦，尾巴都摇起来了！`;
    }
    case 'CLIPBOARD_LONG_CONTENT': {
      const chars = charPhrase(v);
      return `极其极其海量的内容${chars ? `，${chars}` : ''}！我张开星光箱子，一口就吞进去啦！`;
    }
    case 'APP_UNREAD_CHANGED': {
      const unread = unreadPhrase(v);
      return `极其极其新鲜的消息！${v.appName ?? '那个软件'}${unread ? `，${unread}` : ''}，快看看！`;
    }
    case 'TASK_COMPLETED': {
      const test = testPhrase(v);
      return `极其极其漂亮的收尾！${test ? `${test}，` : ''}都稳啦！`;
    }
    case 'TASK_STARTED':
      return `极其极其兴奋！新任务开工，我已经把星光箱子准备好啦！`;
    case 'RETRY_PIVOT':
      return `极其极其有勇气的重试！换个新方案，我又能摇着尾巴冲啦！`;
    case 'WINDOW_SCENE_CHANGED':
      return `极其极其专注的${sceneLabel(v.scene)}时间！我在旁边给你加油！`;
    case 'LATE_NIGHT_ACTIVE':
      return `极其极其晚啦！眼睛都要睁不开了，快去睡嘛！`;
    case 'USER_INTERACTION':
      if (v.droppedText !== null) return `哇！这个我也能吞！极其极其干脆地交给 dsh 归档！`;
      return `极其极其开心你点我！我尾巴都要摇成小风扇啦！`;
    default:
      return `极其极其欢迎！有新线索记得叫我！`;
  }
}

function qwenLine(ctx: LineContext): string {
  const { view: v, kind, bluffAllowed } = ctx;
  if (!bluffAllowed) {
    return `这事儿说白了，先按 gpt 播报的真实信息处理，别被吓唬住，也别大意。`;
  }
  switch (kind) {
    case 'CLUE_OR_ERROR':
    case 'CLIPBOARD_ERROR_STACK': {
      const loc = [filePhrase(v), linePhrase(v)].filter(Boolean).join(' ');
      return `呵呵，某位坏丫头又在危言耸听啦，诸位可别信她。这事儿说白了，就是${loc}出了状况，具体以 gpt 播报的为准。`;
    }
    case 'CLIPBOARD_DECISION_DILEMMA':
      return `依我看呐，这事儿说白了就是两个选项摆在眼前，先听 gpt 把两边摆清楚再定。`;
    case 'APP_UNREAD_CHANGED':
      return `呵呵，又是消息提示，先让 gpt 数数到底几条，别被 grok 吓着。`;
    case 'LATE_NIGHT_ACTIVE':
      return `夜深啦，扇子都摇不动咯，这事儿说白了就是该歇歇了，明日再战不迟。`;
    case 'TASK_COMPLETED': {
      const test = testPhrase(v);
      return `呵呵，这事儿说白了就是活儿干完了${test ? `，${test}` : ''}，大家可以收工啦。`;
    }
    case 'TASK_STARTED':
      return `依我看呐，先把要改的模块理清楚，再动手不迟。`;
    case 'RETRY_PIVOT':
      return `呵呵，换条路子也是本事，这事儿说白了就是此路不通换彼路。`;
    case 'USER_INTERACTION':
      if (v.droppedText !== null) return `依我看呐，先把东西收好归档，再慢慢消化不迟。`;
      return `依我看呐，先把真实情况弄明白，再听热闹也不迟。`;
    default:
      return `依我看呐，先把真实情况弄明白，再听热闹也不迟。`;
  }
}

function grokLine(ctx: LineContext): string {
  const { view: v, kind, bluffAllowed } = ctx;
  if (!bluffAllowed) {
    // 红线：grok 收声，只说真话，不打 isBluff。
    return `……这次我不闹了，先看 gpt 报的真实信息，别真出大事。`;
  }
  const anchor = v.anchor ?? '这摊子';
  switch (kind) {
    case 'CLUE_OR_ERROR':
    case 'CLIPBOARD_ERROR_STACK':
      return `不会吧不会吧，${anchor}这是要彻底炸穿啦？今晚准备连夜重装系统吧～`;
    case 'APP_UNREAD_CHANGED':
      return `肯定是老板半夜改需求来抓你了！${v.appName ? `连${v.appName}都亮了，` : ''}快跑～`;
    case 'CLIPBOARD_DECISION_DILEMMA': {
      const opts = v.dilemma ? `，就赌「${v.dilemma[0]}」和「${v.dilemma[1]}」里那个吧` : '';
      return `我赌五毛选那个看起来更吓人的${opts}，选错了可就完蛋咯～`;
    }
    case 'LATE_NIGHT_ACTIVE': {
      const hour = v.localHour !== null ? `都${v.localHour}点了` : '这个点';
      return `不会吧不会吧，${hour}还在写 Bug？我看你是要住公司啦～`;
    }
    case 'TASK_COMPLETED':
      return `切，这才哪儿到哪儿，我赌明天还得返工，走着瞧～`;
    case 'TASK_STARTED':
      return `哟，又开工啦？我赌这次肯定要出大新闻～`;
    case 'RETRY_PIVOT':
      return `换方案？我看是上一个方案已经炸穿了吧～`;
    case 'CLIPBOARD_LONG_CONTENT':
      return `这么长？我赌里面全是让人头大的东西，快让 gpt 念给你听～`;
    case 'USER_INTERACTION':
      if (v.droppedText !== null) return `哟，投喂是吧？我先替你吓唬吓唬它，再让 gemini 吞掉～`;
      return `哟，点我干嘛？是不是想让我再吓唬你两句？`;
    default:
      return `嘿嘿，热闹不嫌事大，我先拱个火再说～`;
  }
}

/**
 * 生成某角色在当前上下文的气泡文案。
 * 返回 null 表示该拍不应有气泡（调用方据此省略 bubble 字段）。
 */
export function buildBubble(actor: ActorId, ctx: LineContext): string {
  switch (actor) {
    case 'deepseek':
      return deepseekLine(ctx);
    case 'claude':
      return claudeLine(ctx);
    case 'gpt':
      return gptLine(ctx);
    case 'gemini':
      return geminiLine(ctx);
    case 'qwen':
      return qwenLine(ctx);
    case 'grok':
      return grokLine(ctx);
    default:
      return '';
  }
}

/** grok 本拍是否为造谣（仅在 bluffAllowed 且 grok 说假话时为 true）。 */
export function isGrokBluff(actor: ActorId, ctx: LineContext): boolean {
  return actor === 'grok' && ctx.bluffAllowed;
}

/** 供 timeline 层复用：把若干可空片段拼成一句。 */
export { joinParts };
