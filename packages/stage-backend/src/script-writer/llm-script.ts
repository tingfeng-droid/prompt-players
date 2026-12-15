/**
 * 空闲自演的 LLM 剧本生成器（第三轮新增）。
 *
 * 同步管线不被污染：本模块是 async 的，由 idle-stage 调度器在空闲计时器触发时调用，
 * 产出的剧本放进待播队列，再由同步 tick 取出经 bus 播出（见 idle-stage.ts）。
 *
 * 容错口径（硬约束）：
 * - 模型输出必须是严格 JSON；解析/结构/内容不合格 → 重试一次；仍不合格 → 回退模板；
 * - 超时/网络/HTTP 异常 → 不重试（避免把超时翻倍），直接回退模板；
 * - 模型产出必须过 @dsh-stage/protocol 的 isPlayScriptMessage 守卫，不合格丢弃；
 * - 任何异常都不许抛到主循环（本模块内部全部吞掉并回退模板，模板也失败才返回 null）。
 *
 * 模型只负责「谁说什么」；动作/站位/时长/结构由 buildCustomIdleScript 确定性生成。
 */

import {
  ACTOR_IDS,
  isActorId,
  isPlayScriptMessage,
  type ActorId,
  type FactEvent,
  type PlayScriptMessage,
  type StageSettings,
} from '@dsh-stage/protocol';
import type { Logger } from '../logger';
import type { ChatMessage, LlmRouter } from '../llm-client';
import { buildCustomIdleScript, type CustomIdleLine } from './timeline';
import type { ScriptWriter } from './types';

/** 单句台词上限（硬约束 ≤40 字，按码点计数，避免 emoji/代理对被截坏）。 */
export const MAX_LINE_CHARS = 40;
/**
 * 一个剧本最多多少句。
 *
 * 原来是 3 —— 那等于把一场戏永远压在 3 句以内，六个人永远上不全。
 * 现在按"全员上场每人一句 + 允许主角多接一句"放开到 8 句；
 * 单场实际句数由 `planIdleCast()` 按上场人数算（2 人 4 句 / 3 人 6 句 / 4 人 8 句 / 6 人 8 句）。
 */
export const MAX_LINES = 8;

/**
 * 小剧场随机上场人数档位：2 人 / 3 人 / 4 人 / 全员 6 人。
 * 权重按"人越多越吵"的经验给：2 人最常见，全员属于稀罕的大场面。
 */
export const CAST_SIZE_WEIGHTS: readonly { size: number; weight: number }[] = [
  { size: 2, weight: 0.35 },
  { size: 3, weight: 0.3 },
  { size: 4, weight: 0.2 },
  { size: 6, weight: 0.15 },
];

/** 一场空闲小剧场的人员安排。 */
export interface IdlePlan {
  /** 上场人数（distinct actor 数）。 */
  size: number;
  /** 上场角色，resident 固定在内。 */
  cast: ActorId[];
  /** 本场允许的最大句数。 */
  maxLines: number;
}

/** 洗牌（Fisher-Yates，就地打乱副本）。 */
function shuffled<T>(items: readonly T[], rnd: () => number): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * 抽本场上场人数与角色。
 *
 * resident（屏幕上的常驻角色）**一定在内**，否则会出现"台上没主角、气泡从空气里冒出来"；
 * 其余名额从另外五个里随机取，不重复。
 */
export function planIdleCast(resident: ActorId, rnd: () => number = Math.random): IdlePlan {
  const roll = rnd();
  let acc = 0;
  let size = CAST_SIZE_WEIGHTS[CAST_SIZE_WEIGHTS.length - 1].size;
  for (const entry of CAST_SIZE_WEIGHTS) {
    acc += entry.weight;
    if (roll < acc) {
      size = entry.size;
      break;
    }
  }
  const others = shuffled(ACTOR_IDS.filter((a) => a !== resident), rnd);
  const cast = [resident, ...others.slice(0, Math.max(0, size - 1))];
  // 每人至少一句，再给一点"接话"的余量；总句数受 MAX_LINES 硬压。
  const maxLines = Math.min(MAX_LINES, Math.max(size, size * 2));
  return { size: cast.length, cast, maxLines };
}

export interface LlmGenerateContext {
  now: number;
  resident: ActorId;
  settings: StageSettings;
  /** 最近说过的台词（去重喂回提示词，避免复读）。 */
  history: readonly string[];
}

export interface LlmScriptGenerator {
  generate(ctx: LlmGenerateContext): Promise<PlayScriptMessage | null>;
}

export interface LlmScriptGeneratorDeps {
  router: LlmRouter;
  writer: ScriptWriter;
  log: Logger;
  idGen?: (prefix: string) => string;
  clock?: () => number;
  /** 随机阵容/洗牌注入点；生产默认 Math.random，测试可固定阵容。 */
  rnd?: () => number;
}

const ACTOR_PERSONA: Readonly<Record<ActorId, string>> = {
  claude:
    '白裙圣女型风控官：温和、克制，先致意再提醒风险，口头禅“非常抱歉打扰一下”；爱祈祷、喝茶，怕越界，宁可慢一点。',
  deepseek: '干饭巡逻的软萌少女：嘴馋、护碗、实在，口头禅“扒口米饭”；饿了会直说，累了会喊饭，不装深沉。',
  gpt: '白龙学姐型分析者：条理清晰，爱说“综上所述”“第一、第二”，只讲可核实的话，手里总翻着写字板；不说空话。',
  gemini:
    '猫娘型元气担当：兴奋、爱用叠词“极其极其”，尾巴、星光箱子、彩蛋挂在嘴边；思维跳脱但没有恶意，可以跑题，不许编业务数据。',
  qwen:
    '国风折扇姐姐：温柔唠叨，爱说“依我看呐”“这事儿说白了”，最爱拆 grok 的台，关心别人喝水、休息；嘴上损人不刻薄。',
  grok: '战斧坏女孩：拱火、嘴欠、爱吹牛（说假话是设计意图），但假话要挂在真实事物上，偶尔自己拆穿“骗你的”；不攻击用户本人。',
};

/** 默认 id 生成器：尊重调用方传入的前缀（fact-idle / script 等），同毫秒靠 seq 去重。 */
function createDefaultIdGen(): (prefix: string) => string {
  let seq = 0;
  return (prefix: string) => `${prefix}_${Date.now().toString(36)}_${(seq += 1).toString(36)}`;
}

/** 构造一个中性的「空闲自演」事实，供模板兜底与 contextRef 使用（不来自真实事件）。 */
function makeIdleFact(now: number, idGen: (prefix: string) => string): FactEvent {
  return {
    id: idGen('fact-idle'),
    ts: now,
    source: 'user',
    kind: 'USER_INTERACTION',
    hazard: 'none',
    summary: '空闲自演（无外部事件）',
    fields: {},
  };
}

/** 组装发给模型的 system/user 消息（导出便于单测断言去重历史确实进了提示词）。 */
export function buildIdleMessages(ctx: LlmGenerateContext, plan: IdlePlan = planIdleCast(ctx.resident)): ChatMessage[] {
  const personaLines = ACTOR_IDS.map((a) => `- ${a}：${ACTOR_PERSONA[a]}`).join('\n');
  const history = ctx.history.length > 0 ? ctx.history.slice(-10).map((t) => `  · ${t}`).join('\n') : '  （暂无）';
  const system = [
    '你是「桌面多 Agent 剧场」的编剧，负责在没人操作时编一小段轻松的空闲互动。',
    '六个角色的性格：',
    personaLines,
    '台词风格（很重要）：',
    '· 像真人随口聊天：短句、口语，一般 8~20 个字，最长不超过 40 字；',
    '· 每个人有自己的口癖和关注点，别写成六个百科条目轮流念；',
    '· 互相称呼时直接用角色 id（claude / deepseek / gpt / gemini / qwen / grok），不要叫“AI”“助手”；',
    '· 可以怼、可以附和、可以拆台，但不要人身攻击、不要脏话；',
    '· 允许拿性格开玩笑（claude 太谨慎、deepseek 老在吃、gpt 爱总结、gemini 太疯、qwen 爱唠叨、grok 爱吹牛）。',
    '硬性规则：',
    '1. 只输出严格 JSON，不要 markdown 代码块、不要任何解释或前后缀；',
    '2. 格式必须是 {"lines":[{"actor":"<角色id>","text":"<台词>"}]}；',
    `3. 本场必须正好 ${plan.size} 个角色上场，且只能是：${plan.cast.join('/')}；每人至少说一句；`,
    `4. 共 ${plan.size}~${plan.maxLines} 句，每句不超过 ${MAX_LINE_CHARS} 个汉字；`,
    '5. 内容是空闲时的小互动，不要编造文件名、数字、未读条数等具体业务数据；',
    '6. 不要重复“最近说过的台词”，可以换个说法或换个角色接话；',
    '7. grok 可以夸张造谣，但其它角色要符合人设、不传播假信息；',
    '8. 句子之间要像真的在接话（怼、附和、拆台都行），不要各说各的。',
  ].join('\n');
  const user = [
    `当前常驻角色：${ctx.resident}（本场一定在场）。`,
    `本场上场角色：${plan.cast.join('、')}。`,
    '最近说过的台词（不要原样重复）：',
    history,
    `请编这一小段 ${plan.size} 到 ${plan.maxLines} 句的空闲互动台词，只输出 JSON。`,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** 严格 JSON 解析：先直接 parse，失败再截取首个 { 到末个 } 重试一次。 */
export function parseStrictJson(raw: string): unknown | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // 模型偶尔会包一层解释或代码块，截取最外层花括号再试。
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function codePointLength(s: string): number {
  return Array.from(s).length;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 校验并规范化一行台词；不合格返回 null。 */
function normalizeLine(v: unknown): CustomIdleLine | null {
  if (!isRecord(v)) return null;
  if (!isActorId(v.actor)) return null;
  if (typeof v.text !== 'string') return null;
  const text = v.text.trim();
  if (text.length === 0 || codePointLength(text) > MAX_LINE_CHARS) return null;
  return { actor: v.actor, text };
}

/**
 * 把模型 JSON 归一化成「台词行」：
 * - 形态 A：{"lines":[...]}（推荐的创意简写）；
 * - 形态 B：完整 PLAY_SCRIPT JSON（先过 isPlayScriptMessage 守卫，再从 timeline 抽台词）。
 * 任何不合格都返回 null（调用方据此重试/回退）。
 */
export function normalizeModelLines(parsed: unknown, maxLines: number = MAX_LINES): CustomIdleLine[] | null {
  if (!isRecord(parsed)) return null;

  // 形态 B：模型直接回了一个剧本消息 —— 必须先过协议守卫，不合格直接丢弃。
  if (parsed.type === 'PLAY_SCRIPT') {
    if (!isPlayScriptMessage(parsed)) return null;
    const extracted: CustomIdleLine[] = [];
    for (const beat of parsed.timeline) {
      if (typeof beat.bubble === 'string' && beat.bubble.trim().length > 0) {
        const line = normalizeLine({ actor: beat.actor, text: beat.bubble });
        if (line) extracted.push(line);
      }
    }
    if (extracted.length < 1 || extracted.length > maxLines) return null;
    return extracted;
  }

  // 形态 A：创意简写。
  if (Array.isArray(parsed.lines)) {
    if (parsed.lines.length < 1 || parsed.lines.length > maxLines) return null;
    const lines: CustomIdleLine[] = [];
    for (const item of parsed.lines) {
      const line = normalizeLine(item);
      if (!line) return null;
      lines.push(line);
    }
    return lines;
  }

  return null;
}

/**
 * 把台词收敛到本场安排的上场角色里，并按上场人数补缺口。
 *
 * 模型经常"多叫一个不在名单里的人"或"名单里有个人一句话没说"。处理口径：
 * - **名单外的角色直接删掉**（用户要看的是这 N 个人演戏，多出来的人会破坏"几个人的小场面"）；
 * - 一家独白（只剩 1 个 distinct actor）视为不合格 → 返回 null，让调用方重试/回退；
 * - 缺人名不硬造，能演就演（宁可 3 人里只开口 2 人，也不塞一句不像人设的话）。
 */
export function constrainToCast(
  lines: readonly CustomIdleLine[],
  cast: readonly ActorId[],
): CustomIdleLine[] | null {
  const allowed = new Set<ActorId>(cast);
  const kept = lines.filter((l) => allowed.has(l.actor));
  if (kept.length < 2) return null;
  const distinct = new Set(kept.map((l) => l.actor));
  if (distinct.size < 2) return null;
  return kept;
}

export function createLlmScriptGenerator(deps: LlmScriptGeneratorDeps): LlmScriptGenerator {
  const log = deps.log.child('llm-script');
  const idGen = deps.idGen ?? createDefaultIdGen();
  const clock = deps.clock ?? (() => Date.now());
  const rnd = deps.rnd ?? Math.random;

  /** 纯模板兜底：用中性空闲事实走既有同步编剧，保证离线可用。 */
  function templateFallback(
    ctx: LlmGenerateContext,
    reason: string,
    plan: IdlePlan = planIdleCast(ctx.resident),
  ): PlayScriptMessage | null {
    try {
      const now = ctx.now || clock();
      const fact = makeIdleFact(now, idGen);
      const script = deps.writer.write({
        fact,
        mode: 'solo_idle',
        // 兜底也按本场抽到的人数来：模板通道每人一句，
        // 这样即使 dsh 没开（没有 LLM），小剧场仍然有"2 人 / 3 人 / 全员"的随机感。
        cast: plan.cast,
        settings: ctx.settings,
        bluffAllowed: true,
        scriptId: idGen('script'),
        now,
      });
      if (!isPlayScriptMessage(script)) {
        log.error('模板兜底剧本未通过守卫（不应发生）', { reason });
        return null;
      }
      log.info('空闲自演回退模板', { reason });
      return script;
    } catch (err) {
      log.error('模板兜底也失败（已吞掉，不影响主循环）', { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /** 把合格台词组装成最终剧本并再过一次守卫。 */
  function assemble(lines: CustomIdleLine[], ctx: LlmGenerateContext): PlayScriptMessage | null {
    try {
      const fact = makeIdleFact(ctx.now || clock(), idGen);
      const script = buildCustomIdleScript({
        scriptId: idGen('script'),
        settings: ctx.settings,
        lines,
        contextRef: fact.id,
      });
      if (!isPlayScriptMessage(script)) {
        log.warn('LLM 组装剧本未通过最终守卫，丢弃', { lineCount: lines.length });
        return null;
      }
      return script;
    } catch (err) {
      log.warn('LLM 剧本组装异常，丢弃', { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /** 归一化 + 收敛到本场上场角色；任一步不合格返回 null（调用方重试/回退）。 */
  function constraining(parsed: unknown, plan: IdlePlan): CustomIdleLine[] | null {
    const normalized = normalizeModelLines(parsed, plan.maxLines);
    if (!normalized) return null;
    return constrainToCast(normalized, plan.cast);
  }

  async function generate(ctx: LlmGenerateContext): Promise<PlayScriptMessage | null> {
    // 本场人员安排先定死（纯本地计算，不会抛），catch 里的兜底也要用它。
    const plan = planIdleCast(ctx.resident, rnd);
    try {
      const client = await deps.router.ready;
      // 模板通道：零网络，直接走模板。
      if (client.kind === 'template') {
        return templateFallback(ctx, `llm-disabled:${client.source}`, plan);
      }

      const messages = buildIdleMessages(ctx, plan);
      const callOpts = { maxTokens: client.maxTokens, timeoutMs: client.timeoutMs };

      // 第一次尝试。
      let raw: string;
      try {
        raw = await deps.router.complete(messages, callOpts);
      } catch (err) {
        // 超时/网络/HTTP：不重试（避免超时翻倍），直接回退模板。
        log.warn('LLM 调用失败，直接回退模板', { error: err instanceof Error ? err.message : String(err) });
        return templateFallback(ctx, 'transport-error', plan);
      }

      let lines = constraining(parseStrictJson(raw), plan);
      if (!lines) {
        // 解析/守卫/内容不合格：重试一次。
        log.warn('LLM 首次输出不合格，重试一次', { planSize: plan.size, maxLines: plan.maxLines });
        try {
          raw = await deps.router.complete(messages, callOpts);
        } catch (err) {
          log.warn('LLM 重试调用失败，回退模板', { error: err instanceof Error ? err.message : String(err) });
          return templateFallback(ctx, 'retry-transport-error', plan);
        }
        lines = constraining(parseStrictJson(raw), plan);
        if (!lines) {
          log.warn('LLM 两次输出均不合格，回退模板');
          return templateFallback(ctx, 'invalid-output', plan);
        }
      }

      const script = assemble(lines, ctx);
      if (!script) return templateFallback(ctx, 'guard-rejected', plan);
      log.info('空闲自演采用 LLM 剧本', {
        impl: client.kind,
        model: client.model ?? '-',
        // 计划人数 vs 实际开口人数：随机人数是这轮的新需求，必须能在日志里核对，
        // 否则"随机了没有"只能靠肉眼数气泡。
        planSize: plan.size,
        cast: plan.cast,
        spokenActors: Array.from(new Set(lines.map((l) => l.actor))),
        lineCount: lines.length,
        // 台词正文也记下来：验证"LLM 出的台词像不像话"只能看它本身，
        // 光看 lineCount=2 说明"跑通了"，看不出"说得对不对"。
        lines: lines.map((l) => `${l.actor}: ${l.text}`),
      });
      return script;
    } catch (err) {
      // 最后一道保险：任何漏网异常都不许炸到调度器/主循环。
      log.error('空闲自演生成异常（已吞掉，回退模板）', { error: err instanceof Error ? err.message : String(err) });
      return templateFallback(ctx, 'unexpected-error', plan);
    }
  }

  return { generate };
}
