# SPEC.md — 落地规格与方案对应关系

> 本文件说明本仓库（`<仓库根>`）与原始方案《桌面多 Agent 剧场系统 完整技术方案 V2》的对应关系、相对方案 7.1 的协议偏离清单，以及各后端模块的职责边界。
> 所有代码事实核对日期：2026-12-11。

---

## 1. 定位与原文核对说明

- 本仓库是方案中「**后端独立进程 + 共享协议 + dsh 极薄转发插件**」这一层的落地仓库；前端 Tauri 舞台与美术资源不在本仓库（见 `README.md`「本期未做」）。
- **原始方案文档不在本仓库内**（仓库 `docs/` 下只有 `BACKEND-CONTRACT.md` 与 `DSH-PLUGIN.md`）。下表的章节号、章节标题与小节主题**已对照方案原文核对**（原文为用户桌面上的《桌面多 Agent 剧场系统（Desktop Multi-Agent Stage）完整技术方案 V2 (1).docx》，2026-12-11 读取）；方案原文本身不随仓库分发。
- 与原方案的一处**结构性偏离**（用户已定）：方案 10.1 把后端放在 `packages/dsh-plugin-stage`（dsh 内的 Cordis 插件）。本次按用户要求改为**独立进程** `packages/stage-backend`（自带本地 WebSocket、传感器、导演引擎、剧本模板），dsh 侧只保留极薄转发插件 `packages/dsh-plugin-stage`。理由：dsh 为 nightly 通道，内部接口随时会变；dsh 没运行时后端必须能独立工作。

---

## 2. 方案章节 → 本仓库落地范围对应表

| 方案章节（已对照原文） | 方案原文内容 | 本仓库落地位置 | 落地状态 |
|---|---|---|---|
| **第 5 章 核心玩法：真实情报底座 +「真假话人设滤镜」** | 5.1 后台里程碑真实采样（过滤零碎读写，只抽 TASK_STARTED / CLUE_OR_ERROR / RETRY_PIVOT / TASK_COMPLETED 四类事实）；5.2 六角色真假情报滤镜（gpt 100% 真话锚点、grok 夸张造谣、gemini 元气放大、claude 圣女风控、deepseek 干饭巡逻、qwen 国风接梗）；5.3 典型真假博弈剧本示例（0–6 秒六拍）；5.4 安全与体验红线（高危真事件禁演、bluff_smirk 微表情破绽、严格事实边界） | `packages/stage-backend/src/director.ts`、`cooldown.ts`、`script-writer/{index,timeline,lines,fields,types}.ts`；`packages/protocol/src/{types,actions,facts}.ts`；测试 `director.test.ts`、`script-writer.test.ts`、`cooldown.test.ts`、`e2e-fake-events.test.ts` | 5.1/5.2/5.3 模板版已落地；5.4 的**高危禁演红线已实现并有测试**，但 **bluff_smirk 微表情差分按用户要求删除**（只保留 `isBluff` 字段）；LLM 剧本未做 |
| **第 6 章 多维桌面与外部软件感知器（sensors/ 规范）** | 6.1 剪贴板哨兵（800ms 轮询哈希、>15 字符、报错堆栈/长文/纠结句式三类）；6.2 窗口与作息感知（场景分类驱动换班；**原方案含「凌晨 01:00 后静默触发 dsh 工作区自动快照备份」**）；6.3 外部软件与微信任务栏/Dock 哨兵 | `packages/stage-backend/src/sensors/{clipboard,window-activity,app-watcher,ps-child,index}.ts` | 6.1/6.2 已落地并实测；**6.2 的自动快照备份按用户要求删除，未实现**（深夜守护只产出事实）；6.3 本期不实现，仅保留接口与注册方式 |
| **第 7 章 前后端 WebSocket 通信协议规范（Protocol v1）** | 7.1 共享数据结构（`ActorId` / `StageMode` / `TimelineBeat` / `QuickAction` / `PlayScriptMessage` / `StageSettings` / `StageEventMessage`） | `packages/protocol/src/{types,additions,actions,facts,guards,index}.ts` + `schema/protocol.v1.schema.json`；前端对接文档 `docs/PROTOCOL.md` | 已落地；相对 7.1 有三项纯增量偏离（见第 3 节） |
| **第 8.2 节 防打扰四条死规矩** | 局部鼠标穿透、不抢键盘焦点、注意力预算与冷却阀门（圆桌 90 分钟 1 次、单人试探全局 20 分钟/同类 45 分钟、用户主动交互不受限）、一键清场免打扰（60 分钟） | `packages/stage-backend/src/cooldown.ts`（`DEFAULT_COOLDOWN.groupDebateMs` / `probeGlobalMs` / `probeSameKindMs` / `dndMs`） | 冷却与免打扰数值照方案实现；`chatterLevel` 倍率（quiet ×2 / balanced ×1 / lively ×0.5）**方案原文没有规定**，是本仓库补充定义；鼠标穿透/不抢焦点属前端层，未实现 |
| **第 10 章 工程目录结构与分阶段开发路线** | 10.1 Monorepo 结构（`packages/protocol`、`packages/dsh-plugin-stage`、`packages/stage-overlay` + `SPEC.md`）；10.2 四阶段里程碑（Phase 1 MVP 舞台与贴边隐藏、Phase 2 情境换班与传感器、Phase 3 dsh 真实战况与真假剧场、Phase 4 美术资源与开源发布） | 本仓库 = `packages/protocol` + `packages/stage-backend`（独立进程）+ `packages/dsh-plugin-stage`（极薄转发）+ `packages/stage-overlay`（Tauri/Three.js 舞台）+ `docs/` + `SPEC.md` | Phase 1–3 主体已落地；0.2.0 已补 MIT LICENSE、非官方二创/商标/素材声明和 Release 非商用素材包方案。尚未提交/推送/发布，2D 历史素材清理、真实 dsh 新事实自动演出补证仍按交接清单跟进 |

补充说明：

- 方案**第 4 章「五种动态舞台编排模式（Playbooks）」**定义的模式 A–E（单人驻场换班、双人无声伴随、子代理围观汇报、全员圆桌真假博弈、边缘试探与拖拽投喂），由 `director.ts` + `script-writer/timeline.ts` 落地为 `solo_idle` / `duo_silent` / `subagent_huddle` / `group_debate` / `solo_probe` 五种 `StageMode`；其中模式 B 的触发条件（连续专注 45 分钟后的间隙）方案未给事实字段，本仓库用 `fields.idleMinutes >= 45` 作为启发式。
- 方案中「前端 Tauri 舞台、美术资源、托盘与全局热键」属于**前端层**，本仓库按任务约束不实现，只在 `docs/PROTOCOL.md` 中给出对接约定与降级建议。
- 方案中「dsh 薄插件」以源码交付（`packages/dsh-plugin-stage`），**已于 2026-12-11 装进本机 dsh profile 并验证 active**，真实 agent 战况链路已走通（见 `docs/PROTOCOL.md` §10.6）。

---

## 3. 协议偏离清单（相对方案 7.1，仅三项，均为纯增量）

> 以下三项是本仓库相对方案 7.1 消息结构的**全部偏离**（与 `docs/BACKEND-CONTRACT.md` §2 一致）。三项都是**新增**，没有删除或修改既有字段语义，`protocolVersion` 仍为 `1`；旧前端遇到新消息类型按「未知 type 忽略」即可兼容。

1. **新增 `StageSettings.clipboardWatch: boolean`（默认 `true`）**
   - 位置：`packages/protocol/src/types.ts` 的 `StageSettings` 与 `DEFAULT_STAGE_SETTINGS`（默认值定义处）；`packages/stage-backend/src/settings.ts` 引用该常量做持久化。
   - 背景：用户已确认剪贴板正常读取、不做敏感过滤，但需要托盘可关闭的总开关；关闭后后端停止剪贴板轮询并终止读取子进程。
2. **新增两条后端 → 前端消息：`HELLO` 与 `SETTINGS`**
   - 位置：`packages/protocol/src/additions.ts`。
   - `HELLO`：连接握手（`protocolVersion` / `backendVersion` / `serverTime` / `dshBridge` / `sensors`），连接后立即发送，dsh 桥接状态变化时重发。
   - `SETTINGS`：设置快照（`reason="snapshot"`，连接后紧随 `HELLO` 发送）与变更广播（`reason="changed"`，`SETTINGS_CHANGED` 落盘后广播给所有前端）。
3. **新增两条 dsh 插件 → 后端的桥接消息：`BRIDGE_HELLO` 与 `FACT_EVENT`**
   - 位置：`packages/protocol/src/additions.ts`、`packages/protocol/src/facts.ts`。
   - 仅用于 dsh 薄插件与后端之间；后端通过连接集合隔离，**绝不转发给前端**（`server/index.ts` 广播时跳过桥接连接）。

除以上三项外，`PLAY_SCRIPT` / `TimelineBeat` / `QuickAction` / `STAGE_EVENT` 的字段与枚举均按方案 7.1 落地（字段逐字表见 `docs/PROTOCOL.md` §4）。

---

## 4. 模块职责一句话表

| 模块（路径） | 一句话职责 |
|---|---|
| `packages/protocol`（`src/types.ts` / `additions.ts` / `actions.ts` / `facts.ts` / `guards.ts` + `schema/`） | 三方共享的协议真相：类型、枚举、动作/站位/按钮词表、运行时守卫与严格 JSON Schema，不依赖 Node API。 |
| `sensors`（`stage-backend/src/sensors/`） | 本地采集层：剪贴板（800ms 轮询）与前台窗口/作息（2s 轮询）只往进程内总线发 `FactEvent`；`app-watcher` 为占位，传感器失败只降级、不拖垮进程。 |
| `bridge`（`stage-backend/src/bridge/index.ts`） | dsh 薄插件连接层：识别 `BRIDGE_HELLO`、校验并摄入 `FACT_EVENT`，维护 `dshBridge` 连接状态，状态变化时通知 server 重发 `HELLO`。 |
| `server`（`stage-backend/src/server/index.ts`） | WebSocket 服务层：固定监听 `127.0.0.1:17890`，负责 `HELLO`→`SETTINGS(snapshot)` 时序、消息校验分发、15s 心跳、前端/桥接连接隔离与广播。 |
| `director`（`stage-backend/src/director.ts`） | 导演引擎：把事实与用户交互映射为选角/模式/优先级，执行 DND、主动冷却、去重与高危红线判定，调用 writer 产出剧本；只返回剧本，不直接发总线。 |
| `cooldown`（`stage-backend/src/cooldown.ts`） | 纯状态判定：圆桌/单人主动冷却、60 分钟免打扰、`chatterLevel` 倍率；不碰总线、不碰时钟（时钟可注入，便于测试）。 |
| `script-writer`（`stage-backend/src/script-writer/`） | 模板版确定性剧本生成：五种模式时间轴、固定站位、台词、快捷按钮与 `autoDismissMs`；`silentMotionOnly` 时剥离气泡；LLM 版仅留接口，调用即抛错。 |
| `settings`（`stage-backend/src/settings.ts`） | `StageSettings` 持久化：读写 `%APPDATA%\dsh-desktop-stage\settings.json`，临时文件 + 原子 rename，文件损坏/字段非法时降级为默认设置。 |
| `demo`（`stage-backend/src/demo/inject.ts`） | `--demo` 假事实序列：启动后按 400ms 首延迟、1200ms 间隔向总线注入 8 条覆盖各模式的固定事实，用于无传感器/无 dsh 时演示。 |
| `packages/dsh-plugin-stage`（`src/index.ts` / `observer.ts` / `bridge.ts`） | dsh 内极薄 Cordis 插件：订阅 dsh 里程碑事件并映射为四类 `FactKind`，经本地 WS 转发给后端；自动重连、异常吞掉不影响 dsh、不调用模型。 |

---

## 5. 验证记录（2026-12-11 本机复跑，Windows + Node v22.23.2）

- `npx vitest run packages/stage-backend`：**10 个测试文件、136 个用例全部通过**（cooldown 8 / settings 8 / script-writer 24 / director 23 / sensors 21 / server 11 / e2e-fake-events 7 / fact-log 13 / bridge-resume 11 / interrupt-semantics 10）。全仓 `npx vitest run` 为 **25 个文件、310 个用例全绿**（2026-12-11 从 git 克隆后全量复跑）。
- `npx tsc -b packages/protocol packages/stage-backend packages/dsh-plugin-stage`：退出码 0。
- 真实 `dist/` 产物冒烟：`127.0.0.1:17890` 上 `HELLO`（`dshBridge=absent`、`sensors=["clipboard","window-activity"]`）→ `SETTINGS(snapshot)` → `SETTINGS(changed)` 往返并落盘；冒烟脚本结束（含进程树清理）后无残留 node/PowerShell 子进程，端口仅剩 `TimeWait`。
- 导演输出形状实测：高危 demo 事实为 `solo_probe` + 6 人 cast；peek 为单拍无声预览且可经 `scriptId` 展开；DND 拦截 critical 事实但不拦截用户主动点击；subagent 事实进 `subagent_huddle`（4 人）。详见 `docs/PROTOCOL.md` §12。

## 6. 未验证项

- dsh 真实安装环境下的插件加载与 event 投递：**已于 2026-12-11 实机验证**——插件装进本机 dsh profile 后 `fiberPhase=active`，真实 `subagent/start`、`subagent/end` 事件经桥接送达后端并产出 `PLAY_SCRIPT`（`facts.jsonl` 落 2 条、前端收到 `subagent_huddle` 剧本）。
- 前端 Tauri 舞台：**release 产物已能脱离 vite 独立运行**，窗口 2560×240 压屏幕底部、六角色按 `beat.slot` 渲染、气泡文本来自事实字段、清场热键 `Ctrl+Alt+Shift+P` 注册成功（`fallback=false`）。**仍未逐项实测**：托盘菜单点击、贴边自动隐藏手感、多屏与 DPI 切换、点击穿透的实际命中。
- 方案原文未随仓库分发；本文件第 2 节的章节标题与小节主题已于 2026-12-11 对照原文核对，但未逐字复制原文。
