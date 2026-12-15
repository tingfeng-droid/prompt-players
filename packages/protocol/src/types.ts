/**
 * Protocol v1 — 前后端共享数据结构。
 *
 * 本文件严格对应《桌面多 Agent 剧场系统 完整技术方案 V2》第 7.1 节，
 * 唯一有意新增的字段是 StageSettings.clipboardWatch（用户已确认）。
 * 任何其它字段或语义偏离都必须先说明再改。
 */

export type ActorId = 'deepseek' | 'claude' | 'gpt' | 'gemini' | 'qwen' | 'grok';

export type StageMode =
  | 'solo_idle'       // 单人日常驻场
  | 'solo_probe'      // 单人边缘探头试探
  | 'duo_silent'      // 双人同台无声互动（递热茶/看写字板）
  | 'subagent_huddle' // 子代理围观主代理汇报
  | 'group_debate';   // 全员圆桌讨论/真假博弈吵架

export interface TimelineBeat {
  atMs: number;               // 相对剧本开始的毫秒时间戳
  actor: ActorId;             // 发言或动作角色
  slot: 1 | 2 | 3 | 4 | 5 | 6;// 屏幕底部站位槽位（1最左，6最右）
  action: string;             // 差分动作标识，如 'rice_alert' | 'axe_smirk' | 'pray_shield' | 'fan_giggle'
  bubble?: string;            // 可选气泡文案（双人无声模式下为空）
  isBluff?: boolean;          // 是否为 Grok 造谣台词（前端渲染坏笑虎牙与恶魔角边框）
  durationMs: number;         // 本拍持续时长
  /**
   * 新增（第二轮）：该拍是否允许被新剧本打断。缺省视为 true。
   * false = 必须播完这一拍（最长 durationMs）才能切走；高危红线剧本的每一拍都是 false。
   */
  interruptible?: boolean;
}

export interface QuickAction {
  id: string;
  label: string;
  style?: 'primary' | 'default' | 'danger';
}

// 后端至前端：核心演出指令
export interface PlayScriptMessage {
  type: 'PLAY_SCRIPT';
  scriptId: string;
  mode: StageMode;
  priority: 'low' | 'normal' | 'high';
  autoDismissMs: number;      // 无交互自动退场超时（默认 5500ms）
  cast: ActorId[];
  timeline: TimelineBeat[];
  quickActions?: QuickAction[];
  contextRef?: string;        // 关联的后台事件快照 ID
  /**
   * 窗口自动换班剧本专用：本场结束后前端应采用的新常驻角色。
   * 缺省表示剧本演员只是客串，不得改写当前常驻角色。
   */
  nextResident?: ActorId;
  /**
   * 新增（第二轮）：新剧本到来时如何处理当前剧本。缺省视为 'replace'。
   * - 'replace'：顶掉当前剧本（未播的拍子丢弃；当前拍若 interruptible=false 则等它播完）。
   * - 'queue'：排队，等当前剧本播完再播（被动编排用，避免抢戏）。
   * 后端不做队列，队列长度与溢出策略由前端决定（建议最多 3 条，超出丢最旧）。
   */
  preempt?: 'replace' | 'queue';
}

// 前后端双向：托盘设置状态同步。
// 注意（第三轮跨包约定）：StageSettings 是 stage-overlay / 后端 / 插件共享的跨包契约，
// 只能有下面 5 个字段，不要把后端私有的 llm 配置加进来；llm 段由 stage-backend 自己
// 在 settings.json 顶层单独读写（见 packages/stage-backend/src/llm-settings.ts）。
export interface StageSettings {
  alwaysOnTop: boolean;       // 默认 true：是否始终置顶
  edgeAutoHide: boolean;      // 默认 true：闲置或拖至边缘是否自动贴边隐藏
  silentMotionOnly: boolean;  // 默认 false：纯动作静音模式（不弹气泡）
  chatterLevel: 'quiet' | 'balanced' | 'lively'; // 主动搭话频率
  /** 新增（用户已确认）：是否读取系统剪贴板。默认 true，托盘可关。 */
  clipboardWatch: boolean;
}

// 前端至后端：用户交互回调
export interface StageEventMessage {
  type: 'STAGE_EVENT';
  event:
    | 'ACTOR_CLICKED'
    | 'ACTION_CLICKED'
    | 'TEXT_DROPPED'
    | 'SCRIPT_DISMISSED'
    | 'PANIC_CLEAR'
    | 'SETTINGS_CHANGED'
    /**
     * 前端当前常驻角色同步/切换。
     *
     * 连接建立或后端重启后会先同步一次；用户在菜单里手动切换时带 locked=true，
     * 后端据此避免窗口场景自动换班覆盖用户选择。
     */
    | 'RESIDENT_CHANGED'
    /**
     * 诊断上报（2026-12-13 新增）。
     *
     * 存在的理由：Tauri 窗口是**透明无边框**的 WebView2 窗口，
     * 在受限桌面会话里 `CopyFromScreen` 截到的是纯白、`PrintWindow` 直接返回 false
     * ——真机上的显示缺陷没法靠截图取证，只能让前端自己把运行时状态报回来。
     *
     * 只在 `settings.debugDiagnostics` 为真时上报，平时不发（不占带宽、不写日志）。
     */
    | 'STAGE_DIAG';
  scriptId?: string;
  actor?: ActorId;
  actionId?: string;
  payload?: {
    droppedText?: string;
    userPrompt?: string;
    settings?: StageSettings;
    /**
     * SCRIPT_DISMISSED 专用：退场原因。
     * - timeout：播完 autoDismissMs 自动退场；
     * - user：用户点了气泡/关闭；
     * - replaced：被新剧本顶掉；
     * - panic：清场带走的。
     * 不区分原因时后端没法判断"用户真的不想看"还是"只是超时"，二者冷却策略不同。
     */
    reason?: 'timeout' | 'user' | 'replaced' | 'panic';
    /** STAGE_DIAG 专用：诊断快照（自由结构，后端只落日志不解释）。 */
    diag?: Record<string, unknown>;
    /** RESIDENT_CHANGED 专用：是否为用户手动锁定的常驻角色。 */
    locked?: boolean;
  };
}

export const ACTOR_IDS: readonly ActorId[] = ['deepseek', 'claude', 'gpt', 'gemini', 'qwen', 'grok'] as const;

export const STAGE_MODES: readonly StageMode[] = [
  'solo_idle',
  'solo_probe',
  'duo_silent',
  'subagent_huddle',
  'group_debate',
] as const;

export const STAGE_EVENTS = [
  'ACTOR_CLICKED',
  'ACTION_CLICKED',
  'TEXT_DROPPED',
  'SCRIPT_DISMISSED',
  'PANIC_CLEAR',
  'SETTINGS_CHANGED',
  'RESIDENT_CHANGED',
  'STAGE_DIAG',
] as const;

export type StageEventName = (typeof STAGE_EVENTS)[number];

/** 协议版本号：任何破坏性改动都必须递增。 */
export const PROTOCOL_VERSION = 1 as const;

/** 默认无交互自动退场超时（毫秒）。 */
export const DEFAULT_AUTO_DISMISS_MS = 5500 as const;

/** 默认设置（方案 7.1 + clipboardWatch）。 */
export const DEFAULT_STAGE_SETTINGS: Readonly<StageSettings> = Object.freeze({
  alwaysOnTop: true,
  edgeAutoHide: true,
  silentMotionOnly: false,
  chatterLevel: 'balanced',
  clipboardWatch: true,
});
