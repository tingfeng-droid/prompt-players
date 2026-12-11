# dsh-desktop-stage — 桌面多 Agent 剧场系统（后端 + 协议 + dsh 薄插件 + 前端骨架/待机帧）

一句话定位：一个跑在本机的「多 AI 角色剧场」后端——独立 Node 进程通过 `ws://127.0.0.1:17890` 向舞台前端推送剧本，用剪贴板/前台窗口传感器和 dsh 里程碑事实驱动六个 AI 角色演出。**本仓库交付后端、共享协议、dsh 薄插件源码，以及 `packages/stage-overlay` 前端骨架与角色 PNG 素材（含 6 张定稿 256×256 透明底待机帧，来源与许可见 [`docs/ASSETS.md`](docs/ASSETS.md)）；完整 Tauri 舞台（窗口/托盘/热键/气泡播放）与音效仍未交付。**

- 前端对接文档：[`docs/PROTOCOL.md`](docs/PROTOCOL.md)（字段表、消息时序、异常降级、清场快捷键）
- 后端内部冻结契约：[`docs/BACKEND-CONTRACT.md`](docs/BACKEND-CONTRACT.md)
- dsh 薄插件说明与安装手册：[`docs/DSH-PLUGIN.md`](docs/DSH-PLUGIN.md)
- 落地规格与方案章节对应：[`SPEC.md`](SPEC.md)

---

## 架构与交付范围

```
┌──────────────────────────────┐        ┌────────────────────────────────────────────┐
│  dsh（DeepSeek Harness）      │        │  stage-backend（本仓库，独立 Node 进程）     │
│  ┌────────────────────────┐  │        │  sensors  → bus → director → script-writer │
│  │ dsh-plugin-stage       │  │ BRIDGE │  cooldown / DND / 红线 / 去重              │
│  │ （极薄转发插件，源码）   │──┼────────┼─▶ server（WebSocket，127.0.0.1:17890）      │
│  └────────────────────────┘  │ HELLO / │  settings（%APPDATA% 下 JSON 持久化）       │
└──────────────────────────────┘ FACT_   └───────────────────┬────────────────────────┘
                                EVENT                       │ ws://127.0.0.1:17890
                                                            ▼
                              ┌──────────────────────────────────────────────┐
                              │  stage-overlay 前端骨架（本仓库已含）           │
                              │  6 张定稿待机帧（256×256 透明底）+ 动作帧/加载器 │
                              │  完整 Tauri 舞台（窗口/托盘/热键/气泡播放）待开发 │
                              └──────────────────────────────────────────────┘
        packages/protocol：三方共享的类型、常量、运行时守卫与 JSON Schema
```

**本次交付范围（仓库内实际存在的东西）：**

- ✅ `packages/protocol`：协议真相（类型 / 词表 / 守卫 / JSON Schema，含第二轮能力位、`preempt`/`interruptible`、桥接 seq/回填）
- ✅ `packages/stage-backend`：独立后端进程（传感器、导演、模板剧本、WS 服务、设置持久化、桥接去重/回填、事实日志、`--demo`）
- ✅ `packages/dsh-plugin-stage`：dsh 内极薄转发插件的**源码**（可编译、有 mock 冒烟；**尚未安装进 dsh**）
- ✅ `packages/stage-overlay`：前端骨架（角色加载器、素材清单生成器）与角色 PNG 素材——其中 **6 张定稿 256×256 透明底待机帧**（`claude/idle_saint`、`deepseek/idle_rice`、`gemini/idle_excited`、`gpt/idle_clipboard`、`grok/bluff_axe`、`qwen/idle_fan`）已在 [`docs/ASSETS.md`](docs/ASSETS.md) §3 建台账；素材来源与许可也见该文档。
- ✅ 单元/集成/E2E 测试：后端包 10 个测试文件、136 个用例（2026-12-11 19:24 复跑；全仓 `npx vitest run` 同期 25 文件 310 用例，含并行开发中的插件/overlay 包）
- ⚠️ 完整 Tauri 舞台（窗口/托盘/全局热键/气泡与时间轴播放）与音效资源：**尚未交付**；仓库已含的是前端骨架与角色素材（6 张定稿待机帧 + 并行开发新增的动作帧），不是完整前端。
- ℹ️ 素材数量以 `packages/stage-overlay/src/actors.manifest.json` 与 [`docs/ASSETS.md`](docs/ASSETS.md) 为准：2026-12-11 19:30 已重跑生成器，manifest 覆盖盘上全部 **23 张** PNG（6 张定稿待机帧 + 17 张 19:11–19:12 新增动作帧，`unknownActors`/`unknownActions` 均为空），ASSETS.md §3 已刷新为同口径快照。该目录仍在持续增加动作帧，**新增或替换帧后请重跑 `npm run gen:actors --prefix packages/stage-overlay`**，否则 manifest 会落后于盘上文件。
- ❌ 不代安装 dsh 插件、不注册计划任务/服务、不做开机自启

---

## 隐私与行为声明（请先读）

> 以下行为是**设计如此**，不是 bug；开源发布前请逐条确认。

1. **会读取系统剪贴板与前台窗口标题/进程名，正常读取，不做敏感信息过滤。**
   - 剪贴板：每 800ms 由常驻 PowerShell 子进程执行 `Get-Clipboard -Raw`，SHA-256 哈希去重，文本超过 15 字符才进入分类；默认开启（`StageSettings.clipboardWatch = true`）。
   - 前台窗口：每 2 秒读取前台窗口进程名、标题、是否全屏、空闲毫秒数。
   - 剪贴板可在前端托盘通过 `SETTINGS_CHANGED` 关闭（后端立即停采并终止读取子进程）；窗口传感器只能在启动时用 `--no-window` 关闭。
2. **不做任何自动备份。** 业务写盘只有两处：设置文件 `%APPDATA%\dsh-desktop-stage\settings.json`（临时文件 + 原子 rename）与下文第 3 条的桥接事实日志；传感器不复制、不备份、不落盘任何剪贴板/窗口内容。
3. **桥接事实日志默认开启，只存事实、不存对话。** 后端会把 dsh 插件经桥接发来、通过校验并去重的 `FactEvent`（文件名、行号、错误类型、摘要、测试数等采集端白名单字段，**不含对话内容、提示词、工具参数原文或凭据**）以 append-only JSONL 写入 `%APPDATA%\dsh-desktop-stage\facts.jsonl`，每条附带 `seq` / `bridgeSessionId`，保留最近 500 条，用于后端重启后给重连插件补发（`BRIDGE_RESUME`）。可用 `--fact-log=<path>` 改路径，或用 **`--no-fact-log`**（环境变量 `STAGE_NO_FACT_LOG=1`）完全关闭；关闭后不创建/不读写该文件，`HELLO.capabilities.features.factLog=false`。写盘失败只记日志、不影响主流程。
4. **不注入、不 Hook 任何第三方客户端**（包括 dsh、微信）的内存或数据库。微信未读哨兵本期不实现（`app-watcher.ts` 仅占位）。
5. **grok 角色会说假话、夸大、吓唬人**（消息中以 `isBluff: true` 标记，前端可画恶魔角边框）。这是设计意图，**后端不做任何防骗/打假机制**，也没有 `bluff_smirk` 微表情差分；其他 5 个角色不造谣。
6. **全屏退让只承诺「检测到全屏窗口即产出会议/全屏场景事实」**（Win32 全屏判定或会议类进程名/标题），真正的窗口隐藏由前端完成；**不承诺检测共享屏幕**（代码中没有任何 screen-share 检测）。
7. 全部网络通信仅在本机回环 `127.0.0.1`，后端不主动访问外网；dsh 插件也只连接本地 `ws://127.0.0.1:17890`。
8. 后端是独立进程，**不注册任何全局快捷键、不写注册表、不注册计划任务**；全局热键与托盘 UI 属于前端职责。

---

## 快速开始

环境：Windows 10/11（传感器依赖 PowerShell 与 Win32 API；WS 服务本身跨平台）、Node.js `>=20`（根 `package.json` 的 `engines` 声明；本机实测 `v22.23.2`）、npm 10。

```powershell
cd C:\zgl\2agent\dsh-desktop-stage

npm install
npm run build      # 构建 packages/protocol 与 packages/stage-backend（不含 dsh 插件）
npm start          # 启动后端，监听 ws://127.0.0.1:17890
npm start:demo     # 启动并注入 8 条固定假事实，演示完整演出链路
```

启动后用任意 WebSocket 客户端连 `ws://127.0.0.1:17890`，会立刻收到 `HELLO` 与 `SETTINGS(reason=snapshot)`。前端对接细节见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)。

### 命令行开关（与 `packages/stage-backend/src/config.ts` 一致）

| 开关 | 说明 | 默认 |
|---|---|---|
| `--port=<n>`（也支持 `--port <n>`） | WebSocket 端口；非法值回退默认；端口占用时直接退出、不自动换端口 | `17890` |
| `--no-clipboard` | 不启动剪贴板传感器 | 启动 |
| `--no-window` | 不启动前台窗口/作息传感器 | 启动 |
| `--demo` | 注入 8 条固定假事实（首条延迟 400ms，间隔 1200ms） | 关 |
| `--log-level=<debug\|info\|warn\|error>` | 日志级别 | `info` |
| `--settings=<path>` | 设置文件路径 | `%APPDATA%\dsh-desktop-stage\settings.json`（非 Windows 兜底 `~/.dsh-desktop-stage/settings.json`） |
| `--fact-log=<path>`（也支持空格形式） | 桥接事实日志路径；显式给路径即开启 | `%APPDATA%\dsh-desktop-stage\facts.jsonl`（非 Windows 兜底 `~/.dsh-desktop-stage/facts.jsonl`） |
| `--no-fact-log` | 关闭桥接事实日志落盘（不写文件，能力位 `factLog=false`） | 事实日志默认开启 |
| `--help` / `-h` | 打印帮助并退出 | — |

环境变量（优先级低于命令行参数）：`STAGE_PORT`、`STAGE_NO_CLIPBOARD=1`、`STAGE_NO_WINDOW=1`、`STAGE_DEMO=1`、`STAGE_LOG_LEVEL`、`STAGE_SETTINGS_FILE`、`STAGE_FACT_LOG=<path>`、`STAGE_NO_FACT_LOG=1`（CLI `--fact-log` 可覆盖后者）。

dsh 薄插件单独构建：`npx tsc -b packages/dsh-plugin-stage`（或 `npm run build -w @dsh-stage/dsh-plugin-stage`）。插件安装步骤见 [`docs/DSH-PLUGIN.md`](docs/DSH-PLUGIN.md)。

---

## 目录结构

```
dsh-desktop-stage/
├─ package.json                 # npm workspaces 根；scripts: build/start/start:demo/test/typecheck
├─ package-lock.json
├─ tsconfig.base.json           # 公共 TS 配置（CommonJS / ES2022 / strict）
├─ vitest.config.ts             # 测试配置，@dsh-stage/protocol 别名直连源码
├─ .gitignore
├─ README.md                    # 本文件
├─ SPEC.md                      # 方案章节对应、协议偏离清单、模块职责
├─ docs/
│  ├─ PROTOCOL.md               # 前端对接协议（字段表/时序/异常降级/清场）
│  ├─ BACKEND-CONTRACT.md       # 后端内部冻结契约（历史交付文档）
│  ├─ DSH-PLUGIN.md             # dsh 薄插件说明与安装手册
│  └─ ASSETS.md                 # stage-overlay 素材台账、来源与许可现状
└─ packages/
   ├─ protocol/                 # @dsh-stage/protocol 共享协议
   │  ├─ package.json
   │  ├─ tsconfig.json
   │  ├─ schema/protocol.v1.schema.json
   │  └─ src/
   │     ├─ types.ts            # 消息/字段类型（PLAY_SCRIPT、StageSettings、STAGE_EVENT…）
   │     ├─ additions.ts        # HELLO / SETTINGS / BRIDGE_HELLO / FACT_EVENT
   │     ├─ actions.ts          # ACTOR_ACTIONS / DEFAULT_SLOT_OF / QUICK_ACTION_*
   │     ├─ facts.ts            # FactEvent / FactKind / FactFields
   │     ├─ guards.ts           # 运行时校验
   │     └─ index.ts
   ├─ stage-backend/            # @dsh-stage/stage-backend 独立后端进程
   │  ├─ package.json
   │  ├─ tsconfig.json
   │  ├─ src/
   │  │  ├─ index.ts            # 进程入口：装配总线/传感器/导演/服务，优雅退出
   │  │  ├─ config.ts           # CLI 开关、环境变量、默认值
   │  │  ├─ server/index.ts     # WS 服务：127.0.0.1:17890、HELLO/SETTINGS、心跳、广播隔离
   │  │  ├─ bus.ts              # 进程内事件总线
   │  │  ├─ director.ts         # 导演引擎：选角/冷却/DND/红线/交互分派
   │  │  ├─ cooldown.ts          # 主动冷却与 60 分钟免打扰的纯状态判定
   │  │  ├─ settings.ts          # StageSettings 读写（原子写、损坏降级默认）
   │  │  ├─ fact-log.ts         # 桥接事实 JSONL（最近 500 条、重启恢复、--no-fact-log）
   │  │  ├─ logger.ts
   │  │  ├─ util.ts
   │  │  ├─ bridge/index.ts     # dsh 桥接连接、(session,seq) 去重/跳号/fromSeq 恢复
   │  │  ├─ demo/inject.ts      # --demo 固定 8 条假事实序列
   │  │  ├─ script-writer/     # 模板版确定性剧本
   │  │  │  ├─ index.ts         # 剧本生成入口（LLM 版调用即抛错）
   │  │  │  ├─ types.ts
   │  │  │  ├─ timeline.ts      # 五模式时间轴、站位、快捷按钮、autoDismissMs
   │  │  │  ├─ lines.ts         # 角色台词模板
   │  │  │  └─ fields.ts        # FactFields → 剧本视图
   │  │  └─ sensors/
   │  │     ├─ index.ts         # 传感器装配与统一 FactEvent 出口
   │  │     ├─ clipboard.ts     # 剪贴板哨兵（800ms，PowerShell 子进程）
   │  │     ├─ window-activity.ts # 前台窗口/全屏/深夜守护（2s）
   │  │     ├─ app-watcher.ts  # 外部软件哨兵占位（本期不实现）
   │  │     └─ ps-child.ts      # PowerShell 常驻子进程封装
   │  └─ test/                  # 10 个测试文件 + fixtures/（后端包 136 用例）
   ├─ dsh-plugin-stage/         # @dsh-stage/dsh-plugin-stage dsh 内极薄插件（源码，未安装）
   │  ├─ package.json
   │  ├─ tsconfig.json
   │  ├─ cordis.patch.yml       # dsh Cordis 插件清单补丁
   │  ├─ locale/zh.json、en.json
   │  └─ src/
   │     ├─ index.ts            # 插件入口（Cordis 注册、WS 连接）
   │     ├─ observer.ts         # dsh 事件订阅 → 四类里程碑 FactKind 映射
   │     ├─ bridge.ts           # 本地 WS 客户端（500ms→15s 退避重连、seq/回填缓冲）
   │     ├─ backfill.ts         # 序号分配、环形缓冲、退避计算
   │     ├─ whitelist.ts        # FactEvent 字段白名单（隐私）
   │     └─ util.ts
   └─ stage-overlay/            # @dsh-stage/stage-overlay 前端骨架（第二轮）
      ├─ src/actors/<actor>/*.png  # 角色 PNG：6 张定稿待机帧 + 动作帧（许可见 docs/ASSETS.md）
      ├─ src/actors.manifest.json  # 素材清单（扫描生成，含 SHA-256/尺寸；新增帧需重跑）
      ├─ src/stage/actor-loader.ts # 纯 TS 角色加载器（回退链、坏输入不抛）
      ├─ src/window/              # Tauri 窗口层骨架（并行开发中）
      └─ scripts/gen-actors-manifest.mjs
```

---

## 测试与类型检查

```powershell
# 后端包：10 个测试文件、136 个用例全部通过（2026-12-11 第二轮本机复跑）
npx vitest run packages/stage-backend
# 分布：cooldown 8 / settings 8 / script-writer 24 / director 23 / sensors 21 /
#       server 11 / e2e-fake-events 7 / fact-log 13 / bridge-resume 11 / interrupt-semantics 10

# 全仓（含 dsh-plugin-stage、stage-overlay 包）：2026-12-11 19:24 复跑为 25 个文件、310 个用例全绿（并行包仍在变动，以实跑为准）
npx vitest run

# 类型检查 + 构建（根 npm run build 等价于下面前两个包）
npx tsc -b packages/protocol packages/stage-backend
# 含 dsh 插件的三包构建（本机实测退出码 0）
npx tsc -b packages/protocol packages/stage-backend packages/dsh-plugin-stage
```

- 测试通过 `vitest.config.ts` 的别名直接引用 `packages/protocol/src` 源码，**无需先构建**。
- 事实日志/回填相关测试一律用 `os.tmpdir()` 临时目录或注入路径，**不写真实 `%APPDATA%`**；假时钟用于导演/冷却用例。
- 真实产物冒烟（第一轮记录，2026-12-11）：`dist/` 后端在 `127.0.0.1:17890` 启动后，真实 `ws` 客户端先收 `HELLO`（`dshBridge=absent`、`sensors=["clipboard","window-activity"]`）再收 `SETTINGS(reason=snapshot)`，`SETTINGS_CHANGED` 往返收到 `SETTINGS(reason=changed)` 并原子落盘；停止后无残留 node/PowerShell 子进程，端口仅剩 `TimeWait`。
- 第二轮真实 dist 冒烟（2026-12-11 19:19–19:24，临时 `--settings`/`--fact-log` 均在 `%TEMP%`，未写真实 `%APPDATA%`）：① `HELLO.capabilities` 与协议常量逐项一致、`features` 三开关正确；② `BRIDGE_HELLO` 后收 `BRIDGE_RESUME{fromSeq:0}`，前端收到重发的 `dshBridge=connected` HELLO；③ critical 事实端到端产出 `PLAY_SCRIPT`（含 `interruptible:false`、`preempt:"replace"`），`facts.jsonl` 扁平落盘，重复 `(session,seq)` 去重、跳号 seq 容忍；④ 重启后同会话 `fromSeq=3`、异会话 `fromSeq=0`；⑤ `--no-fact-log` 时 `features.factLog=false` 且不创建 `%APPDATA%\dsh-desktop-stage`；⑥ 每个实例 `taskkill /PID <pid> /T /F` 树杀后按 `ParentProcessId` 核查无残留 node/powershell、端口释放。**限制（如实说明）**：无人值守无交互控制台时，跨进程 `process.kill/child.kill('SIGINT')` 经探针实证不会触发后端 JS 优雅退出处理器（进程被终止但无「收到 SIGINT」日志），故本轮用树杀回收进程树；`SIGINT/SIGTERM → cleanup()` 的进程级接线未做真实信号端到端验证，详见 `docs/PROTOCOL.md` §12 第 7 条。
- 高危剧本形状（2026-12-11 本机用 `dist/` 直接驱动 `director` 复现；Organizer 此前亦在真实 WS 冒烟中注入 `hazard=critical` 假事实验证过同一链路）：`priority=high`、全片无 `isBluff`、`claude` 出 `pray_shield`、`gpt` 出 `clipboard_calm`，且 `mode="solo_probe"` 但 `cast` 为 6 人（详见 `docs/PROTOCOL.md` §6.1、§12）。

---

## 本期未做（不要误以为已完成）

- **微信未读哨兵**：`app-watcher.ts` 仅占位，不读取微信数据库/内存，不产出 `APP_UNREAD_CHANGED` 事实（协议枚举已预留）。
- **LLM 剧本生成**：`script-writer` 本期只有模板版；`createLlmScriptWriter` 被调用时直接抛错。
- **完整前端 Tauri 舞台与音效**：本仓库已含 `packages/stage-overlay` 前端骨架（角色加载器、素材清单生成器、窗口层骨架）与角色 PNG 素材（`src/actors/<actor>/`，含 6 张定稿 256×256 透明底待机帧；素材来源、SHA-256 与许可现状见 [`docs/ASSETS.md`](docs/ASSETS.md)，数量以 `actors.manifest.json` 为准），但**完整 Tauri 舞台（窗口/托盘/全局热键/气泡与时间轴播放）与音效仍未交付**；舞台播放层按 `docs/PROTOCOL.md` 对接。代码许可与素材许可分离：5 个 `package.json` 均声明 `MIT`，但仓库目前**没有 LICENSE 全文文件**（2026-12-11 递归实查，用户尚未批准添加，勿自行创建）；全部 PNG 在用户拍板素材许可前按「仅内部使用、不随公开仓库分发」对待。
- **dsh 薄插件安装进 dsh**：按约束未执行安装，agent 战况真实链路未实机验证（详见 `docs/DSH-PLUGIN.md` §6 与 `docs/PROTOCOL.md` §10.6）。
- **全局热键 / 托盘 UI / 窗口置顶、贴边、全屏隐藏的实际窗口行为**：属前端职责，后端只存设置、发事实。
- **后端开机自启、守护进程、计划任务**：本仓库不注册任何系统级持久化。

---

## 许可证

- **代码**：根 `package.json` 与 4 个子包（`protocol` / `stage-backend` / `dsh-plugin-stage` / `stage-overlay`）的 `package.json` 均声明 `license: "MIT"`。但截至 2026-12-11，仓库内**没有 LICENSE / LICENSE.md 全文文件**（已递归实查，排除 `node_modules`）；`package.json` 的 SPDX 声明不等于已附许可证全文，是否补 LICENSE 待用户批准，本轮不自行添加。
- **素材**：`packages/stage-overlay/src/actors/**/*.png` 与代码许可分离，目前没有独立许可声明，在用户拍板前按「仅内部使用、不随公开仓库分发、不对外授权」对待；来源、SHA-256 与许可现状见 [`docs/ASSETS.md`](docs/ASSETS.md)。
