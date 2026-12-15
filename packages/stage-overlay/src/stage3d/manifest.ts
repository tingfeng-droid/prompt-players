/**
 * stage3d/manifest.ts — 3D 角色资产清单（纯数据 + 纯解析，不 import three）。
 *
 * 为什么单独一个文件、而不是去改 `src/actors.manifest.json`：
 * 那个 manifest 是**2D 帧图**的台账，由 `scripts/gen-actors-manifest.mjs` 按
 * `src/actors/**` 目录扫描生成 —— 我往里加 glb 条目，下次任何人跑一次
 * `npm run gen:actors` 就会被覆盖掉。所以 3D 资产单独一份台账，两边互不踩。
 *
 * 归属：`public/models/*.glb` 是资产提供方的交付物，本模块只读取清单，不写模型文件。
 * 本文件里的路径与骨名应与随资产提供的 `ASSET_SPEC_<actor>.md` 对得上；
 * 对不上时应核对原始资产说明，不要靠猜测骨名糊过去。
 */

import type { ActorId } from '@dsh-stage/protocol';

/** 挂在手骨上的道具（战斧 / 团扇）。 */
export interface Prop3DAsset {
  /** glb 文件名（相对 `public\models\`）。 */
  file: string;
  /** 挂点骨名。 */
  hand: string;
  /** 相对手骨的旋转（度）。 */
  rotationDeg: readonly [number, number, number];
  /** 相对手骨的位移（米）。 */
  position: readonly [number, number, number];
  /** 缩放。 */
  scale: number;
}

/** 一个角色的 3D 资产描述。 */
export interface Actor3DAsset {
  /** actor 名，取 `actors.manifest.json` 的 key / 协议 ActorId。 */
  actor: ActorId;
  /** glb 文件名（相对 vite 的 public 根，也就是 `public\models\`）。 */
  file: string;
  /** 头骨节点名。这套混元骨架统一是 `Head`，但写在这里便于换资产时改一处。 */
  headBone: string;
  /** 实测身高（米），用于把六个人按同一视线高度摆平。 */
  heightM: number;
  /**
   * 该角色可用的动作 id。**未知动作一律回落到待机**，所以这里宁少不多：
   * 没在这份清单里的动作不去播，避免播错姿态把角色拧成麻花。
   */
  actions: readonly string[];
  /** 待机动作 id。 */
  idle: string;
  /** 手骨道具（可选）。 */
  props?: readonly Prop3DAsset[];
  /**
   * 手掌朝向矫正（可选）：骨名 → 绕"前臂自身轴"扭转的角度（度）。
   *
   * 本套混元骨架的手几何全权重在 ForeArm（Hand 骨是空的），
   * 所以"掌心朝前"只能靠扭前臂本身来改。见 `actor.ts` 里的 twists。
   */
  limbTwistDeg?: Readonly<Record<string, number>>;
  /** 这个角色的资产是否已经到位（没到位就画占位，不许静默消失）。 */
  ready: boolean;
}

/**
 * 当前真实的资产状态（口径：**以用户告知为准，不以磁盘上出现同名文件为准**）。
 *
 * - **claude** 已交付并封板：`claude.glb` = v3，SHA256 8F44B0B3…E8805C，
 *   实测 22,730 顶点 / 23,898 三角 / 28 骨 / 1 primitive / 无动画、无 morph target。
 * - **deepseek** 已交付（2026-12-12 21:3x，用户告知 + 能力清单齐备）：
 *   `deepseek.glb` SHA256 `738C8F70…1199C76`，5,064,296 字节，
 *   实测 22,319 顶点 / 23,435 三角 / 28 骨（骨名与 claude **逐字相同**）/
 *   材质 `deepseek_body` / doubleSided / 无动画、无 morph target。
 *   ⚠️ 与 claude **骨骼节点高度不同**：Neck 在 0.580、Head 在 0.655
 *   （claude 是 0.720 / 0.775）。所以**不能把绝对高度当常量**，
 *   一切按 glb 实测包围盒与骨骼走（`actor.ts` 就是这么做的）。
 *   ASSET_SPEC_deepseek.md §3 特意写了这一条：上一版把 Neck 放到 0.72 导致
 *   "整个下巴挂在脖子上"、脸是歪的。
 * - **四角色 + grok + qwen 全部已交付**（截至 2026-12-13）。
 *
 * ⚠️ 判断"交付了没有"的硬口径（`资产与产品分工.md` §三）：**模型 + 能力清单
 * `ASSET_SPEC_<actor>.md` + `check_asset.py` 结论** 三样齐全才算交付，缺一不算。
 * **不要**因为 `public\models\` 里出现了同名文件就改这里的 ready——
 * 那可能只是美术方在迭代中间版本（同目录里还躺着 `deepseek_v4/v11/v13/wide_v21`）。
 */
export const ACTOR3D_ASSETS: Readonly<Record<ActorId, Actor3DAsset>> = Object.freeze({
  claude: {
    actor: 'claude',
    /**
     * 2026-12-14 重生成一代：`claude11_v1.glb`。
     * 动机：旧 v4s 的手是"张开五指 + 几毫米厚"的扇形，130px 下读成鳍/鸟嘴；
     * 局部网格整形（加厚/收指/缩小）两次都撕袖口，判定为网格先天问题，故整只重出。
     * 参考图 `cl_ref_v2.png` = 旧 A-pose 参考只把手改成松握拳（脸/发/服/姿势/画风不动）。
     * 链路：生成 45 + 减面 10 + 重烘 20 积分；fit_bones 按新身材量（身高 1.1521），
     * build_rig_p 重建 28 骨蒙皮（骨名与旧版逐字相同）。单 primitive、材质 `body`。
     * 旧资产 `claude2_v4s.glb` 原样保留，一行回滚。
     */
    file: 'models/claude11_v2.glb',
    headBone: 'Head',
    heightM: 1.1521,
    idle: 'idle_saint',
    actions: ['idle_saint', 'pray_shield', 'tea_sip', 'highfive', 'wave_bye', 'peek', 'retreat'],
    // 2026-12-14 实测：新模型的手是**实心握拳**，不需要靠扭前臂来摆掌心朝向；
    // 而且沿用旧版 +48° 会把拳头顶成一根细尖（真机图 cl11_live1_hands.png 左侧），
    // 判定为「前臂扭转时手部顶点权重混到 Arm 侧 → 剪切拉尖」，故新模型不扭（0°）。
    limbTwistDeg: { LeftForeArm: 0, RightForeArm: 0 },
    ready: true,
  },
  deepseek: {
    actor: 'deepseek',
    // 2026-12-14 03:0x：**重生成一代 `ds_v8.glb`**（用户拍板重出整只，参考图改版：
    // 刘海分开露出双眼、眼周褐色硬片/泪滴/斑点去掉）。生成 45 + 减面 10 + 重烘 20 积分。
    // 生成后我自己动了两处：① 删/抬眼区压眼刘海尖（ds10_m1.glb，压眼那撮抬高 0.79 以上）；
    // ② build_rig_p 重建 28 骨蒙皮（fit_bones 按新身材量，身高 1.1389）。
    // 原版 v6 仍留在盘上，改一行即可回滚。
    // 2026-12-14 04:0x：`ds_v10.glb` = ds10_rig4——在 v8 的基础上按**手臂轴向投影 t** 重刷了
    // 袖筒/手的权重（Spine2 → Arm → ForeArm → Hand 单调渐变 + 4 轮面内平滑，2,975 顶点）。
    // 结果：撕裂/手缩进袖 没了；但宽喇叭袖大臂一超过 20° 就把手臂露到袖外（+8° 实尺看不出，+46° 明显）。
    // 所以 pose.ts 里加了 `ARM_SWING_LIMIT = 10°` 硬限幅，臂链再也不会被写到 46°/54°。
    file: 'models/ds_v10.glb',
    headBone: 'Head',
    heightM: 1.1389,
    idle: 'idle_rice',
    actions: ['idle_rice', 'rice_alert', 'smoke_think', 'swallow_gulp', 'highfive', 'wave_bye', 'peek', 'retreat'],
    ready: true,
  },
  gpt: {
    actor: 'gpt',
    // 2026-12-13：v17 分件件（M_body 16,354 / M_hair 8,629 / M_tail 820），与原单件版同一几何。
    file: 'models/gpt.glb',
    headBone: 'Head',
    heightM: 1.157,
    idle: 'idle_clipboard',
    actions: ['idle_clipboard', 'clipboard_calm', 'clipboard_compare', 'sign_skip', 'wave_bye', 'peek', 'retreat'],
    ready: true,
  },
  gemini: {
    actor: 'gemini',
    /**
     * 2026-12-13 首版：`gemini.glb` = gem14u（重建绑定 + 手边误绑修正）。
     * 旧版 gem_rig10 手臂链几乎没权重（LeftForeArm 0），挥手时手抬不起来、
     * 尾巴被 LeftHand 权重撕成大片；重建后手臂恢复、尾/发归位。
     */
    file: 'models/gem4_v2.glb',
    /**
     * 2026-12-14 v4 重出（75 积分：生成 45 + 减面 10 + 重烘 20）：
     * 用户三点口径——3D 不该一直张嘴、头偏小、头发换风格；且担心头发遮挡。
     * 参考图 `gem_new_B4.png`（镜像侧马尾、发量收窄只留细鬓、
     * 头身比约 1:2.3、闭口、双手轻握拳）；链：gem4_raw(65.9MB) → gem4_tex
     * → fit_bones(身高 1.1593，腿部 x 按实测脚部两簇修正为 +0.043/-0.064)
     * → build_rig_p(gem4_params2.json) → split_parts → gem4_parts.glb(7,481,052)。
     * 回滚：把本行改回 `models/gemini_v3.glb`（更早可回 `models/gemini.glb`）。
     * 已知：重烘后眼周有一圈偏暗的眼影、嘴角有一小段偏红线；170px 下不明显。
     */
    /**
     * 2026-12-14 观感返修（不动几何、不花积分）：
     * 用户反馈 130px 下"整体很丑、深紫糊成一团"。实测三段证据——
     * ① 原生 gem3_raw(193 万三角) 与部署件(2.5 万三角) 缩到 130px 后几乎一模一样 ⇒ 减面不是元凶；
     * ② 唯一可见差别是裙摆下沿更毛（gem_hem3.png），130px 不可见；
     * ③ 真正丢的是颜色：全局 ACES + 平光把深紫洗成灰紫。
     * 所以只改贴图：把 H∈[150,216](紫~靛蓝)、S>55、V<205 的像素 S×1.45、V×1.02+2，
     * 其余像素原样（肤色/白裙不动）。纹理调整脚本 `gem_tex_tweak.py`，
     * 旧件 `gemini.glb` 原样保留，改这一行即可回滚。
     */
    headBone: 'Head',
    heightM: 1.1593,
    idle: 'idle_gem_soft',
    actions: ['idle_gem_soft', 'tail_wag_cheer', 'swallow_gulp', 'wave_bye', 'peek', 'retreat'],
    ready: true,
  },
  qwen: {
    actor: 'qwen',
    /**
     * 2026-12-13 首版：`qwen.glb` = qwen_rig30（重建绑定）。
     * 宽摆大袖与披肩/长发焊在同一壳上，抬手会撕；已用"钟形袖区定向规则 +
     * 贴图冷色回锁 + 外裙整岛规则"压到 wave 92.8mm / walk 38.4mm 缝隙，
     * 静止与小幅动作外观正常；大幅举臂会露出袖内手臂，生产动作已避开大角度。
     * 2026-12-13 团扇 prop 已接入（挂 Spine2 的左手位，避免长发遮挡）。
     */
    file: 'models/qwen.glb',
    headBone: 'Head',
    heightM: 1.1628,
    idle: 'idle_fan',
    actions: ['idle_fan', 'fan_giggle', 'fan_nag', 'wave_bye', 'peek', 'retreat'],
    props: [
      {
        file: 'models/fan_prop.glb',
        hand: 'Spine2',
        // 2026-12-13 微调：握点原来在 y=-0.29（比她左手低 8cm，看起来扇子吊在腰边），
        // 提到 -0.22 后扇柄落在左手掌高度；z 从 0.13 收到 0.09 贴近身体。
        rotationDeg: [0, 0, 0],
        position: [0.271, -0.22, 0.09],
        scale: 0.75,
      },
    ],
    ready: true,
  },
  grok: {
    actor: 'grok',
    /**
     * 2026-12-13 首版：`grok.glb` = grok_parts（M_body 18,265 / M_hair 4,473）。
     * 绑骨新增「躯干岛袖筒救援」：卫衣与躯干同岛，先于头/裙判据把袖筒收回臂链，
     * 修掉 wing_lock 误锁外袖、z<-0.10 误判头发、袖口被裙摆判据绑 Hips 三处撕裂。
     * 已知残留：抬臂 86° 以上腋下有细布条锯齿（焊死边，未切缝），300px 应用尺寸不可见。
     * 2026-12-13 战斧 prop 已接入 `axe_prop.glb`（握点归一化，挂 RightHand）。
     */
    file: 'models/grok_v3.glb',
    headBone: 'Head',
    heightM: 1.1794,
    idle: 'bluff_axe',
    actions: ['bluff_axe', 'axe_smirk', 'sign_mock', 'stick_tongue', 'wave_bye', 'peek', 'retreat'],
    props: [
      {
        file: 'models/axe_prop.glb',
        hand: 'RightHand',
        // 2026-12-13 第二次标定（grok_axe_a/b.png）：握点压到掌心、杆从拳缝里穿过，
        // 原来的 -0.04,-0.03,0.10 让斧柄从拳头上方横穿、掌心是空的（"压根没在手上"）。
        // ⚠️ 不要翻 180°：rest 下斧子 +Y 就是世界向上，翻过来反而刃朝下（gk_rest_flip.png 实证）。
        // 2026-12-14 第三次标定：手是"薄片撕裂"，且整只手被双马尾挡在 z≈0 处。
        // 这版把斧子整体推到头发前面（world z≈+0.07，头发前沿最高 0.019），
        // 握点从斧刃根部下移到斧柄上段（local y≈-0.13），柄从袖口前穿过，
        // 刃朝镜头、整体外倾 14°，避免压住脸。scale 0.62→0.55。
        rotationDeg: [0, -4, 25],
        position: [0.0063, -0.0172, 0.0411],
        scale: 0.62,
      },
    ],
    ready: true,
  },
});

/** 取某个角色的 3D 资产描述；未知 actor 返回 null（永不抛）。 */
export function assetOf(actor: string): Actor3DAsset | null {
  return (ACTOR3D_ASSETS as Record<string, Actor3DAsset>)[actor] ?? null;
}

/** 当前真正有 glb 可加载的角色（用于启动预加载）。 */
export function readyAssets(): Actor3DAsset[] {
  return Object.values(ACTOR3D_ASSETS).filter((a) => a.ready);
}

/**
 * glb 的最终 URL。走 vite 的 `base: './'`，所以是相对路径——
 * 生产构建里页面在 `tauri.localhost` 下，绝对路径 `/models/x.glb` 会指到 webview 根而不是包根。
 */
export function modelUrlOf(asset: Actor3DAsset): string {
  const base = String((globalThis as any)?.__DSH_STAGE_BASE__ ?? './');
  return `${base.replace(/\/$/, '')}/${asset.file.replace(/^\//, '')}`;
}

/** 道具 glb 的最终 URL（与角色同一套相对路径口径）。 */
export function propUrlOf(file: string): string {
  const base = String((globalThis as any)?.__DSH_STAGE_BASE__ ?? './');
  return `${base.replace(/\/$/, '')}/${file.replace(/^\//, '')}`;
}
