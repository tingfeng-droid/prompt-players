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

/**
 * 同义句随机挑一句（2026-12-14 用户要求"给各个角色加更多台词"）。
 *
 * ⚠️ 只用在**不依赖事实字段**的位置（打招呼、场景切换、兜底）。
 * 带数字/文件名/错误类型的句子必须由 `fields.ts` 的片段拼出来，
 * 不能塞进这里——那会把"只播报能确认的事实"这条红线破坏掉。
 */
function pickStr(...variants: string[]): string {
  if (variants.length === 0) return '';
  return variants[Math.floor(Math.random() * variants.length)];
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
  // 点击/空闲闲聊没有可核实字段，不能按"播报事实"的模板套，
  // 否则每次点他都听到"目前没有可核实的数据"，像台坏掉的复读机。
  if (kind === 'USER_INTERACTION') {
    if (v.droppedText !== null)
      return pickStr(
        '收到，我先把它归类：这条由 dsh 归档，我不替你解读。',
        '内容已记录，归档交给 dsh；需要我列要点再说。',
        '这条我收下了，先存着，不急着下结论。',
      );
    return pickStr(
      '我在。要结论的话，先给我可核实的信息。',
      '先说目标，再说做法，最后说验收——三步。',
      '你的需求我记下了，目前还差一个明确的范围。',
      '我这边随时可以开工，前提是口径先对齐。',
      '有理有据我才开口，没数据我就先听着。',
      '有事说事，我按优先级给你排。',
      '我先把这条归类，再给你答复。',
      '结论可以等，方向不能错。',
    );
  }
  const points = gptPoints(v, kind);
  if (points.length === 0) {
    return pickStr(
      '综上所述，目前没有可核实的具体数据，我只播报能确认的事实，不替谁猜。',
      '结论：暂时没有可核实的信息，等数据到了我再说话。',
      '我不猜。现在能确认的只有"还没有可确认的信息"这一条。',
    );
  }
  if (points.length === 1) {
    return pickStr(
      `综上所述，真实情况只有一点：${points[0]}。`,
      `只有一条可核实的信息：${points[0]}。`,
    );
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
      return pickStr(
        `嗯？切到${sceneLabel(v.scene)}了，我继续守着我的米饭碗。`,
        `换到${sceneLabel(v.scene)}啦，我先扒两口压压惊。`,
        `${sceneLabel(v.scene)}……好，我边吃边看。`,
      );
    case 'LATE_NIGHT_ACTIVE':
      return pickStr(
        '都这个点了还在忙，米饭都凉啦，先歇会儿吧呜……',
        '这个点还不睡？我这碗饭都放凉了。',
        '夜深了，胃和眼睛都该下班了。',
      );
    case 'USER_INTERACTION':
      if (v.droppedText !== null)
        return pickStr(
          '收到！我这就张嘴把它吞下去，交给 dsh 归档！',
          '这口我咬住了，交给 dsh 收好。',
          '嗯，咽下去了，归档的活儿交给 dsh。',
        );
      return pickStr(
        '呜？你点我啦？我在呢，米饭给你留一口！',
        '诶，戳我干嘛，先说好我只听工单的。',
        '在在在，饭可以晚点吃，你说。',
        '我这碗还没扒完呢，你说，我听着。',
        '叫我？先说好，加活儿得加饭。',
        '来了来了，筷子先放下。',
        '我在这儿，碗也在，你说吧。',
        '轻点戳，饭要洒了。',
      );
    default:
      return pickStr(
        '我在呢，先让我扒口米饭想想……',
        '让我把这口饭咽下去再说话。',
        '别急，我边吃边琢磨。',
        '这活儿我接得住，就是得先吃一口。',
        '巡街呢，有事你喊一嗓子。',
        '安静点好，安静点我能多吃两口。',
      );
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
      return pickStr(
        `切到${sceneLabel(v.scene)}啦，我来陪你一起专注。`,
        `现在是${sceneLabel(v.scene)}，需要我把注意事项再念一遍吗？`,
        `${sceneLabel(v.scene)}，我先确认一下有没有遗漏。`,
      );
    case 'LATE_NIGHT_ACTIVE':
      return pickStr(
        '非常抱歉打扰一下，夜深了，建议先休息，剩下的明天再处理也不迟。',
        '抱歉，这个点了，我还是要提醒你早点睡。',
        '今天先到这里吧，明天状态会更好。',
      );
    case 'USER_INTERACTION':
      // 点一下角色是最频繁的交互：这里必须给多句，单句会让用户觉得"点了永远是这一句"。
      return pickStr(
        '非常抱歉打扰一下，我在这里，有什么需要我先帮你梳理的吗？',
        '打扰一下，我在。要不要先把当前任务列一下？',
        '抱歉打断你，我在旁边看着，有风险我会提醒。',
        '打扰一下，需要我复核哪一步？',
        '抱歉，我先问一句：这一步你确认过了吗？',
        '我在。真要动手，我陪你一起，但先说好退路。',
        '打扰一下，我来不是为了拦你，是想帮你兜底。',
        '抱歉多嘴：能回滚的改动，才算稳的改动。',
      );
    default:
      return pickStr(
        '非常抱歉打扰一下，我在这里，有什么需要我先帮你梳理的吗？',
        '我在，别急，我们一步一步来。',
        '我在的，需要我做什么直接说。',
        '我把手头的检查做完了，随时可以接。',
        '要不要我先写个清单？',
        '我先守着，你忙你的。',
      );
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
      return pickStr(
        `极其极其专注的${sceneLabel(v.scene)}时间！我在旁边给你加油！`,
        `哇，切到${sceneLabel(v.scene)}了，我尾巴跟着一起摇！`,
        `${sceneLabel(v.scene)}！这段我要记下来！`,
      );
    case 'LATE_NIGHT_ACTIVE':
      return pickStr(
        '极其极其晚啦！眼睛都要睁不开了，快去睡嘛！',
        '这个点了还在弄？连我的星光都困了！',
        '再不睡，明天一整天都要打哈欠啦！',
      );
    case 'USER_INTERACTION':
      if (v.droppedText !== null)
        return pickStr(
          '哇！这个我也能吞！极其极其干脆地交给 dsh 归档！',
          '极其极其香！这份我一口吞，归档交给 dsh！',
          '吞下去啦！肚子和 dsh 各存一份！',
        );
      return pickStr(
        '极其极其开心你点我！我尾巴都要摇成小风扇啦！',
        '诶嘿，被你发现了！我在这儿呢！',
        '叫我干嘛叫我干嘛？我正好闲着！',
        '极其极其欢迎！我把星光让给你一点！',
        '点一下我就亮一下，你不信再点！',
        '我在我在！刚才在数星星！',
        '极其极其想跟你玩，但正事也得说！',
        '来啦来啦，尾巴先摇为敬！',
      );
    default:
      return pickStr(
        '极其极其欢迎！有新线索记得叫我！',
        '我随时准备整点新花样！',
        '有活儿就喊我，我尾巴先摇为敬！',
        '安静得我都要睡着了！',
        '我脑子里刚闪过一个彩蛋！',
        '就这样待着也挺好，我摇尾巴陪你！',
      );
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
      return pickStr(
        '夜深啦，扇子都摇不动咯，这事儿说白了就是该歇歇了，明日再战不迟。',
        '这都几点了，依我看呐，先睡吧，事儿跑不了。',
        '熬夜伤身，我扇子都替你心疼。',
      );
    case 'TASK_COMPLETED': {
      const test = testPhrase(v);
      return pickStr(
        `呵呵，这事儿说白了就是活儿干完了${test ? `，${test}` : ''}，大家可以收工啦。`,
        `你看，做完了${test ? `，${test}` : ''}，早说没那么难吧。`,
      );
    }
    case 'TASK_STARTED':
      return pickStr(
        '依我看呐，先把要改的模块理清楚，再动手不迟。',
        '开工啦？那先喝口水再上手。',
        '慢慢来，别一上来就莽。',
      );
    case 'RETRY_PIVOT':
      return `呵呵，换条路子也是本事，这事儿说白了就是此路不通换彼路。`;
    case 'USER_INTERACTION':
      if (v.droppedText !== null)
        return pickStr(
          '依我看呐，先把东西收好归档，再慢慢消化不迟。',
          '收好了收好了，交给 dsh 归着，别弄丢。',
          '这物件我替你搁好了，用的时候再找。',
        );
      return pickStr(
        '依我看呐，先把真实情况弄明白，再听热闹也不迟。',
        '在呢在呢，有事慢慢说。',
        '叫我就是信我，说吧。',
        '别急，先坐下，喝口水再讲。',
        '我扇子摇着呢，你讲，我听着。',
        '这事儿说白了，你不说我才最着急。',
        '来，先说最要紧的那句。',
        '我瞧你脸色不太好，先歇口气。',
      );
    default:
      return pickStr(
        '依我看呐，先把真实情况弄明白，再听热闹也不迟。',
        '别慌，天塌不下来。',
        '我这扇子摇着呢，你说，我听着。',
        '安静点好，正好歇歇。',
        '忙归忙，水别忘了喝。',
        '有事儿喊一声，我就在旁边。',
      );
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
      return pickStr(
        `不会吧不会吧，${hour}还在写 Bug？我看你是要住公司啦～`,
        `${hour}还不睡？你不是要猝死，你是要升职～`,
        `${hour}了还在改代码，这活儿给你干成信仰了～`,
      );
    }
    case 'TASK_COMPLETED':
      return pickStr(
        '切，这才哪儿到哪儿，我赌明天还得返工，走着瞧～',
        '完了？我不信，你等着，早晚出事儿～',
        '行吧，这次算你走运。',
      );
    case 'TASK_STARTED':
      return pickStr(
        '哟，又开工啦？我赌这次肯定要出大新闻～',
        '开工？我先把话放这儿：必翻车～',
        '又要大干一场了？我搬个板凳看着～',
      );
    case 'RETRY_PIVOT':
      return `换方案？我看是上一个方案已经炸穿了吧～`;
    case 'CLIPBOARD_LONG_CONTENT':
      return `这么长？我赌里面全是让人头大的东西，快让 gpt 念给你听～`;
    case 'USER_INTERACTION':
      if (v.droppedText !== null)
        return pickStr(
          '哟，投喂是吧？我先替你吓唬吓唬它，再让 gemini 吞掉～',
          '这玩意儿也敢递过来？行，我笑纳了～',
          '我收下了，别问我拿去干嘛～',
        );
      return pickStr(
        '哟，点我干嘛？是不是想让我再吓唬你两句？',
        '点我？我可不会说好听的～',
        '哟，找我？先说好，我嘴里没实话～',
        '点我有啥用，我又不干活～',
        '你这一下，点得我斧头都痒了～',
        '想听真话还是想听好听的？我只会前一句。',
        '别点了，再点我就开始编了～',
        '我就站这儿，看你们忙～',
      );
    default:
      return pickStr(
        '嘿嘿，热闹不嫌事大，我先拱个火再说～',
        '没事？没事我编一个给你听～',
        '都别忙了，听我说两句“真的”～',
        '安静，我在等一个能吹的素材～',
        '你们这进度，够我笑一天～',
        '有我在这儿，气氛就不会太正经～',
      );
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
