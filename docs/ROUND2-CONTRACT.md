# 第二轮增量契约（ROUND2-CONTRACT）

> 2026-12-11，用户已批准按 `docs/OSS-COMPARISON.md` 的建议执行。**本文件是本轮的冻结契约**，
> 四个并行子代理各自实现一块，不得改本文件、不得改 `packages/protocol/**`、不得改别人的文件。
> 协议改动已由 Organizer 做完并通过 `tsc -b packages/protocol`（退出 0），**任何一方都不许再动协议**。

## 0. 现状与硬边界（所有子代理共同遵守）

- 仓库：`C:\zgl\2agent\dsh-desktop-stage`；Windows + PowerShell 7.6.4；Node v22.23.2；**Bash 不可用**。
- **本机没有 rustc / cargo**（已实查）。Tauri 窗口层只能写代码，**不能编译、不能运行验证**——必须如实报告。
- `packages/stage-overlay/src/actors/**` 是**美术定稿目录**：**不许修改、不许删除、不许往里加文件**（包括 manifest）。
  用户还在继续加动作差分帧，任何清单都必须**按目录扫描生成**，不能写成封闭清单。
- 前端默认渲染尺寸仍是 **110px**，用户未拍板，**不要改**。
- **时间轴播放器（按 beat 播放动作帧）由 MainAgent 实现，本轮不做**；但角色/播放逻辑必须与窗口层分开放。
- 不许做：`git init`、加 LICENSE、把插件装进 dsh、改 dsh 配置、往任何远端推送。
- 不许碰 dsh 进程与安装目录；不许注册/修改/删除计划任务；不许读写 DoubaoWork 目录。
- 用户经常不在电脑前：**不许做任何需要 GUI 点击或 UAC 弹窗的步骤**；需要的话给无人值守方案，给不了就在报告里写明。
- 不新增运行时依赖（`ws`、`@tauri-apps/api`、`@dsh-stage/protocol` 已在 workspace 里）。

## 1. 协议增量（已完成，禁止再改）

`packages/protocol` 相对上一版新增（`tsc -b packages/protocol` 退出 0，`guards.ts` 与 `schema/protocol.v1.schema.json` 已同步）：

| 位置 | 新增 | 语义 |
|---|---|---|
| `actions.ts` | `IDLE_ACTION_OF: Record<ActorId, string>` | 每个角色的**待机帧**动作 id（deepseek `idle_rice`、claude `idle_saint`、gpt `idle_clipboard`、gemini `idle_excited`、qwen `idle_fan`、grok `bluff_axe`）。前端读不到动作 PNG 时**必须回退到它，不能崩** |
| `types.ts` | `TimelineBeat.interruptible?: boolean` | 缺省视为 `true`。`false` = 这一拍必须播完才能被新剧本切走 |
| `types.ts` | `PlayScriptMessage.preempt?: 'replace' \| 'queue'` | 缺省 `replace`。`queue` = 排队等当前剧本播完（被动编排用）。**后端不做队列**，队列长度与溢出由前端决定（建议最多 3 条，超出丢最旧） |
| `additions.ts` | `HelloMessage.capabilities: BackendCapabilities`（**必填**） | 能力位：`stageModes` / `actors` / `quickActionIds` / `actions` / `features.{eventBackfill, interruptibleBeats, factLog}` |
| `additions.ts` | `BridgeHelloMessage.bridgeSessionId`、`lastSeq`（**必填**） | 插件每次启动新生成 session id；`lastSeq` = 已发出的最大 seq |
| `additions.ts` | `FactEventMessage.seq`、`bridgeSessionId`（**必填**） | 插件内单调递增序号，从 1 开始，进程内不清零 |
| `additions.ts` | `BridgeResumeMessage`（后端 → 插件） | `{ type:'BRIDGE_RESUME', bridgeSessionId, fromSeq }`，插件重放 `seq > fromSeq` 的事实 |

**已知后果**：`packages/stage-backend` 现在编译不过（`server/index.ts` 的 HELLO 缺 `capabilities`），现有 100 个测试会红。这是预期的，由「后端」子代理修。

## 2. 任务一：素材 manifest + 许可分离（子代理 A）

**拥有文件**：`packages/stage-overlay/scripts/**`、`packages/stage-overlay/src/actors.manifest.json`（**生成物**）、
`packages/stage-overlay/src/stage/**`、`packages/stage-overlay/test/actor-*.test.ts`、`docs/ASSETS.md`。

要求：
1. 生成器 `scripts/gen-actors-manifest.mjs`：**扫描** `src/actors/<actorId>/*.png`，输出 `src/actors.manifest.json`
   （文件写在 actors 目录**之外**）。新增动作帧后**重跑脚本即可**，不得出现「新增文件导致清单失效」。
2. manifest 至少含：`generatedAt`、`actors: { <actorId>: { idleAction, actions: { <actionId>: { file, bytes, sha256, width, height } } } }`、
   `unknownActors`（目录里出现协议词表之外的角色 id 时列出，**不删不报错**）、`unknownActions`（协议词表之外的动作 id，同样只列出）。
3. 人工维护的来源信息走**旁路文件** `packages/stage-overlay/src/actors.sources.json`（可缺省）：记录每个动作帧的来源/生成方式/上游版本；
   生成器把它合并进 manifest 的 `source` 字段。**不要把来源写死在脚本里**。
4. 角色加载器 `src/stage/actor-loader.ts`（**纯 TS，不得 import `@tauri-apps/api`**）：
   - 输入 `(actorId, actionId)`，输出素材条目或回退结果；
   - **回退链**：精确动作 → 该角色 `IDLE_ACTION_OF[actor]` → 该角色 manifest 里第一个可用动作 → `null`（调用方显示占位，**不崩**）；
   - 缺失/损坏的 manifest、未知 actor、未知 action 都必须**返回可用结果或 null，绝不抛异常**；
   - 暴露常量 `DEFAULT_RENDER_SIZE_PX = 110`（**不要改**）；
   - 暴露 `resolveActorSlot(actorId)`，**必须用协议 `DEFAULT_SLOT_OF`**，前端按 `beat.slot` 定位角色。
5. `docs/ASSETS.md`：写清代码许可（MIT）与素材许可**分开**、每个角色素材的来源与生成方式、生成器用法、
   以及「仓库里没有 LICENSE 文件（用户未批准添加）」这一现状。
6. 测试：`test/actor-loader.test.ts` 覆盖回退链、未知 actor/action、manifest 缺失/损坏、slot 映射、生成器对新增文件的扫描（用临时目录，**不许往 `src/actors/` 写测试文件**）。

## 3. 任务二 + 三：插件契约最小化 + 事件序号与断线回填（子代理 B1：插件侧）

**拥有文件**：`packages/dsh-plugin-stage/**`、`docs/DSH-PLUGIN.md`。

要求：
1. **字段白名单**：插件转发出去的 `FactEvent.fields` 只能来自白名单（协议 `FactFields` 里已定义的字段）。
   **明确不转发**：对话内容、提示词、工具参数原文、命令原文、登录凭据、API Key、上游原始错误全文。
   `summary` 只允许由**真实读到的字段**拼装（如「文件 X 第 N 行，错误类型 Y」），不得夹带原文片段。
2. **序号与会话**：`bridgeSessionId` 每次插件启动新生成（uuid）；`seq` 从 1 单调递增，进程内不清零。
3. **回填缓冲**：内存环形缓冲保留最近 **200** 条已发出的事实（含 seq）；连上后先发
   `BRIDGE_HELLO{bridgeSessionId,lastSeq}`，收到后端 `BRIDGE_RESUME{fromSeq}` 后**按 seq 升序重放** `seq > fromSeq` 的事实；
   收到 `BRIDGE_RESUME` 前**不要**主动重放；重放不消耗新 seq。
4. **韧性不变**：后端没起/断线 → 指数退避重连（500ms 起步、上限 15s、±20% 抖动）；事件名不存在 → 静默跳过；
   所有 handler try/catch，**绝不把异常抛回 dsh**；不调 LLM。
5. 缓冲溢出策略：超过 200 条丢最旧，并在重放时**跳过已被丢弃的 seq**（后端允许跳号，只记 warn）。
6. `docs/DSH-PLUGIN.md` 补一节：白名单清单、seq/session/回填协议、缓冲上限、隐私承诺（不转发对话内容/凭据/原始错误）。

## 4. 任务三（后端侧）+ 任务四：能力位与打断语义（子代理 B2：后端侧）

**拥有文件**：`packages/stage-backend/src/server/**`、`src/bridge/**`、`src/config.ts`、`src/fact-log.ts`（新增）、
`src/director.ts`、`src/script-writer/**`、`packages/stage-backend/test/**`、`docs/PROTOCOL.md`、`README.md`。

要求：
1. **HELLO 能力位**：`capabilities` 必须如实填充——`stageModes` / `actors` / `quickActionIds` / `actions` 用协议常量
   （`STAGE_MODES` / `ACTOR_IDS` / `QUICK_ACTION_IDS` / `KNOWN_ACTIONS`）；`features.eventBackfill`、
   `features.interruptibleBeats` 恒为 `true`；`features.factLog` 反映事实日志是否开启。
2. **事实日志**（新文件 `src/fact-log.ts`）：append-only JSONL，保留最近 **500** 条，路径
   `%APPDATA%/dsh-desktop-stage/facts.jsonl`（可用 `--fact-log=<path>` 覆盖，`--no-fact-log` 关闭）。
   写入内容**只有** `FactEvent`（含 seq / bridgeSessionId），**不含任何对话内容**；写失败只记日志不崩。
3. **去重与回填**：
   - 后端按 `(bridgeSessionId, seq)` 去重：已收到的 seq 直接丢弃并记 debug；
   - 收到 `BRIDGE_HELLO` 后，后端向该连接发 `BRIDGE_RESUME{bridgeSessionId, fromSeq}`：
     `fromSeq` = 该 session 已收到的最大 seq（后端重启后从事实日志恢复；`bridgeSessionId` 不匹配历史记录时 `fromSeq = 0`）；
   - 允许跳号（`seq > lastSeq + 1`）——接受并把 `lastSeq` 更新为最大值，只记 warn；
   - 桥接消息**绝不**转发给前端（保持现有隔离）。
4. **打断语义**（`director.ts` / `script-writer/**`）：
   - `priority: 'high'`（高危红线）→ `preempt: 'replace'`，且**每一拍 `interruptible: false`**；
   - `priority: 'normal'` → `preempt: 'replace'`，拍子默认 `interruptible` 缺省（视为 true）；
   - `priority: 'low'`（`duo_silent` / `solo_idle` 等被动编排）→ `preempt: 'queue'`；
   - 不得改变既有剧本内容、台词、站位、冷却与禁演口径。
5. **文档**：`docs/PROTOCOL.md` 补能力位、preempt/interruptible 语义、桥接 seq/回填（备查）、事实日志的隐私说明；
   `README.md` 隐私段补「后端会把 FactEvent（文件名、行号、错误类型等，**不含对话内容**）写入 `%APPDATA%/dsh-desktop-stage/facts.jsonl`，可用 `--no-fact-log` 关闭」。
6. **测试**：现有 100 个用例必须恢复全绿（协议加字段导致的失败要修），并新增：能力位内容、preempt/interruptible 规则、
   seq 去重、跳号容忍、`BRIDGE_RESUME` 回填（插件重连后补发）、事实日志写入/裁剪/关闭、`--no-fact-log`。
   测试用假时钟与临时目录，**不许写真实 `%APPDATA%`**（用 `--fact-log=<temp>` 或注入路径）。

## 5. 任务五：Tauri 窗口层（子代理 D）

**拥有文件**：`packages/stage-overlay/src/window/**`、`packages/stage-overlay/src/main.ts`、
`packages/stage-overlay/src-tauri/**`、`packages/stage-overlay/test/window-*.test.ts`、`docs/FRONTEND.md`。
（`package.json` / `tsconfig.json` 已由 Organizer 建好，**不要改依赖**；`src/stage/**` 归子代理 A。）

要求：
1. **只做窗口层**：透明置顶、点击穿透、托盘、多屏/缩放处理、清场热键 `Ctrl+Alt+Shift+P`。
   **不做时间轴播放器**；预留 `src/player/` 目录与一份接口说明（MainAgent 接着写）。
2. **分层硬要求**：
   - `src/window/**` 里**纯逻辑**模块（命中矩形判定、光标坐标换算、贴边吸附、置顶守卫状态机、托盘菜单模型、热键常量）
     **不得 import `@tauri-apps/api`**，必须能单测；
   - 只有薄薄的 glue 文件（`main.ts`、`src/window/tauri-*.ts`）可以 import Tauri API。
3. **点击穿透**：忽略鼠标事件后 webview 收不到 mousemove，必须**轮询** `cursorPosition()` 减 `innerPosition()` 再除 `scaleFactor()`，
   得到 CSS 坐标后 `document.elementFromPoint()` 判定是否命中角色/气泡；`core:window:allow-set-ignore-cursor-events` **不在** `core:default` 里，必须显式授权。
   **不要反复 Hide/Show**（改透明度 0 + 穿透）。
4. **多屏/缩放**：所有坐标换算必须显式处理 `scaleFactor()` 与多显示器；置顶被系统降级后要有定时补置顶的守卫。
5. **托盘**：菜单项对应 `StageSettings`（`alwaysOnTop` / `edgeAutoHide` / `silentMotionOnly` / `chatterLevel` / `clipboardWatch`）
   与「休息一小时」；改动通过 `STAGE_EVENT{event:'SETTINGS_CHANGED', payload:{settings}}` 回传后端。
6. **清场热键**：`Ctrl+Alt+Shift+P`（**禁止 Alt+Esc**），触发后本地清场 + 发 `STAGE_EVENT{event:'PANIC_CLEAR'}`；
   注册失败要降级为窗口内按钮并提示。
7. **角色定位**：必须用 `beat.slot`（协议 `DEFAULT_SLOT_OF`：1 Claude、2 DeepSeek、3 GPT、4 Gemini、5 Qwen、6 Grok），不要自己排位。
8. **无人值守**：不许注册计划任务、不许做需要 UAC/点击的验证；热键与托盘无法在本机验证就**如实写「未验证」**。
9. `docs/FRONTEND.md` 必须写清：**前端入口是哪个文件、窗口层与角色/播放层的边界、角色加载约定（用 `src/stage/actor-loader.ts`，
   缺失动作回退到 `IDLE_ACTION_OF`）、`beat.slot` 定位约定、播放器该实现什么接口**。

## 6. 交付要求（每个子代理）

- 只改自己名下文件；自己跑类型检查与自己的测试。
- 报告必须写清：**改了哪些文件**、**哪些用工具实跑验证过**（命令 + 输出）、**哪些没验证/没把握**、**需要用户拍板什么**。
- 数字与路径以实查为准；不许把「没跑过」写成「已验证」。
