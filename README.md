# Prompt Players · 桌面多 Agent 剧场

> 内部仓库名 / npm scope / 应用数据目录仍保留 `dsh-desktop-stage`，避免破坏既有安装、计划任务和 dsh 插件链接；对外品牌名为 **Prompt Players**。

一句话定位：一个跑在本机的「多 AI 角色剧场」——独立 Node 后端通过 `ws://127.0.0.1:17890` 向 Tauri/Three.js 舞台推送剧本，用剪贴板、前台窗口传感器和 Agent 里程碑事实驱动六个角色演出。代码按 MIT 开源；角色模型、立绘、名称和商标属于非官方二创素材，不随代码按 MIT 授权，详见 [`docs/ASSETS-LICENSE.md`](docs/ASSETS-LICENSE.md)。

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
                              │  stage-overlay：Tauri + Three.js 透明舞台       │
                              │  3D/2D 角色加载、气泡、点击/拖拽/右键互动         │
                              │  角色素材按非商用素材包单独提供（见 ASSETS 文档）  │
                              └──────────────────────────────────────────────┘
        packages/protocol：三方共享的类型、常量、运行时守卫与 JSON Schema
```

**0.2.0 仓库内的主要模块：**

- ✅ `packages/protocol`：共享协议真相（类型 / 词表 / 守卫 / JSON Schema、能力位、`preempt`/`interruptible`、桥接 seq/回填）。
- ✅ `packages/stage-backend`：独立后端进程（传感器、导演、模板/LLM 剧本、WS 服务、设置持久化、桥接去重/回填、事实日志、`--demo`）。
- ✅ `packages/dsh-plugin-stage`：dsh 内极薄转发插件源码与测试；安装方式见 [`docs/DSH-PLUGIN.md`](docs/DSH-PLUGIN.md)。
- ✅ `packages/stage-overlay`：Tauri + Three.js 舞台、3D/2D 角色加载、气泡时间轴、点击/连点/拖拽/右键互动和素材清单生成器。
- ✅ 2026-12-15 修复后全量 `npm test`：**45 个测试文件、562 条测试全部通过**；根包与 overlay TypeScript 类型检查通过。
- ⚠️ 角色 GLB/PNG 等素材与代码许可分离：3D 模型和当前 2D PNG 均不进入新版本 Git 跟踪，计划通过 Release 非商用素材包分发；本地 PNG 保留，早期 Git 历史中的旧文件仍需在公开推送前评估清理。详见[素材声明](docs/ASSETS-LICENSE.md)。
- ℹ️ 2D 素材清单以 `packages/stage-overlay/src/actors.manifest.json` 为准；新增或替换 PNG 后运行 `npm run gen:actors --prefix packages/stage-overlay`。
- ℹ️ 应用自身不主动注册系统计划任务；`scripts/` 只提供可选的 Windows 静默启动脚本，是否注册由使用者决定。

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
7. 默认网络通信仅在本机回环 `127.0.0.1`：WS 服务、dsh 网关发现与 dsh 插件连接都走 loopback，后端不主动访问外网。**唯一例外**是 LLM `custom` 模式下由用户显式配置的 OpenAI 兼容端点（`--llm-base-url` / `DSH_STAGE_LLM_BASE_URL` / `llm.baseUrl`），该端点可能在局域网或公网，请求体会带空闲剧本提示词（角色设定与最近台词，**不含剪贴板/窗口原文**）；`auto` 模式只发现本机 dsh 网关，`off` 与模板兜底不发任何网络请求。
8. 后端进程自身**不注册全局快捷键、不写注册表、不注册计划任务**；全局热键与托盘 UI 属于前端职责。仓库额外提供的 `scripts/` 启动脚本是否挂到计划任务，由使用者自行配置。

---

## 快速开始

环境：Windows 10/11（传感器依赖 PowerShell 与 Win32 API；WS 服务本身跨平台）、Node.js `>=20`（根 `package.json` 的 `engines` 声明）、npm 10+。已在 `v22.23.2`/npm `10.9.8` 与 `v24.21.0`/npm `11.19.0` 上跑过。

> 下文及 `docs/**` 里的 **`<仓库根>` 指你 clone 到本机的那个目录的绝对路径**，不同机器各不相同，
> 照抄命令前先换成你自己的真实路径。

```powershell
cd <仓库根>

npm install
npm run build      # 构建 packages/protocol 与 packages/stage-backend（不含 dsh 插件）
npm start          # 启动后端，监听 ws://127.0.0.1:17890
npm start:demo     # 启动并注入 8 条固定假事实，演示完整演出链路
```

### 素材准备

代码仓库不保证包含可直接运行的全部角色素材。0.2.0 的 8 个运行时 GLB 和 2D 降级帧计划通过 Release 素材包 `prompt-players-assets-v0.2.0.zip` 单独分发，授权限制见 [`docs/ASSETS-LICENSE.md`](docs/ASSETS-LICENSE.md)，3D 哈希见 [`docs/ASSETS-3D.md`](docs/ASSETS-3D.md)。

从素材包解压后，2D PNG 位于 `packages/stage-overlay/src/actors/`，3D GLB 位于 `packages/stage-overlay/public/models/`。这些 PNG 已停止 Git 跟踪，但本地开发和测试仍可使用。

拿到素材包后，在**仓库根目录**解压，使文件落到：

```text
packages/stage-overlay/public/models/*.glb
packages/stage-overlay/src/actors/**/*.png
```

本地维护者可运行 `scripts/pack-assets.ps1` 从当前工作区重新生成素材包和 `SHA256SUMS.txt`；该脚本只写 `dist-assets/`，不会上传 Release。

### 开机自启（Windows 计划任务，无人值守）

仓库带两个**不弹控制台**的启动脚本，配合计划任务在登录后静默拉起。脚本都在 `scripts/`：

- `scripts/start-backend.ps1`：先探测 `17890` 端口，**已在跑就直接退出**（避免开机自启 + 手动启动双开）；没跑就用系统 `node` 在后台起 `dist/index.js`。默认日志写到仓库同级 `_setup_logs/boot-<时间戳>.{out,err}.log`，也可用 `-LogDir <目录>` 或环境变量 `DSH_STAGE_BOOT_LOG_DIR` 覆盖。
- `scripts/start-backend.vbs`：用 `wscript` 以隐藏方式转调上面的 ps1，因此不会有黑框闪一下。**该文件必须是 ASCII + CRLF**——VBScript 遇到 LF-only 会把整份脚本读成一行，实测报「缺少对象: 'sh'」。

计划任务动作（把 `<仓库根>` 换成本机路径；Windows 自带 `schtasks` 引号很容易被 shell 吃掉，建议用 PowerShell 的计划任务模块注册）：

```powershell
$action  = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"<仓库根>\scripts\start-backend.vbs"'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = 'PT30S'
Register-ScheduledTask -TaskName 'DSH-Stage-Backend-Autostart' -Action $action -Trigger $trigger -Force

$app = New-ScheduledTaskAction -Execute '<仓库根>\packages\stage-overlay\src-tauri\target\release\dsh-stage-overlay.exe'
$t2  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$t2.Delay = 'PT20S'
Register-ScheduledTask -TaskName 'DSH-Stage-App-Autostart' -Action $app -Trigger $t2 -Force
```

版本不匹配时的现象：应用先起、后端 10 秒后才起 —— 前端会重连，属于正常；**dsh 没开也能用**，只是监听与 LLM 没了，空闲自演退回模板。

### 交互口径（点击 / 拖拽，2026-12-14 定版）

- **点角色**：完全本地反应——从该角色 50 句池里随机抽一句，且**相邻两次不会重复**（`pickLine` 用 WeakMap 记上次下标）。单击点上半身算"摸头"、连点 2 次 / 4 次各有专属反应（每档 12 句）。**空闲点击不再上报后端**：后端回的那句会把本地台词顶掉，用户实测就是"点来点去永远是同一句"。
- **什么时候才上报**：只有"无声 peek 剧本"（只有一拍 `peek`、没有台词，用于剪贴板/未读类事实）等展开时才发 `ACTOR_CLICKED`，后端据此给完整气泡。小剧场演到一半点击也不上报——后端会拿 `solo_probe` 把正在演的那场顶掉。
- **拖拽与贴边**：`AUTO_ROAM_ENABLED=false`，空闲不再自己横移（3D 资产没有走路帧，整窗平移看起来就是"舞台突然漂走"）。贴边自动隐藏**关闭**时，拖到屏幕边上只保证留 40px 在屏内，不再把整窗夹回工作区——否则一松手就"瞬移到最侧边"。
- **演一小段**（右键）：45% 概率演一段写好的对手戏（30 段，2~4 人，有人接话、有翻车点）；否则随机抽 2/3/4/6 人，2~3 人时每人说两轮、4~6 人时每人一句。台词全部来自各角色 50 句池，按人设分池。

### 台词库与人设（2026-12-14 二轮扩库）

- **本地池** `player/lines.ts`：随机搭话 50 句/人、摸头/连点 2 次/连点 4 次各 12 句/人、对手戏 30 段、假事件 7 个。
- **后端模板** `stage-backend/src/script-writer/lines.ts`：点击/空闲闲聊各角色 7~8 个变体（gpt 以前没有闲聊分支，会一直说"目前没有可核实的数据"，已补）；带事实字段的句子仍严格由 `fields.ts` 拼，不写死业务数据。
- **LLM 提示** `llm-script.ts` 的 `ACTOR_PERSONA`：补了口癖、道具、性格玩笑边界（例如 claude 先致意再提醒风险、deepseek 护碗、gpt"第一/第二"、gemini"极其极其"、qwen"依我看呐"、grok 爱吹牛但会自拆台），并要求短句口语、互相称呼角色 id。

### 换一台机器（clone 之后要做什么）

代码本身 clone 下来就能构建、能跑测试，但要真正演出还差两步**与机器绑定的**操作：

1. **Tauri 窗口需要 Rust 工具链**（`rustc` + `cargo` + MSVC Build Tools）。
   `src-tauri/target` 和 `*.exe` 都不会进仓库，所以窗口得在本机重新编译：
   ```powershell
   cd <仓库根>
   npm run overlay:build      # 走 tauri build，产物在 packages/stage-overlay/src-tauri/target/release/
   ```
   `Cargo.lock` 已入库，依赖版本锁定，换机器解析结果一致。
2. **dsh 插件要在本机重装一次**。插件是以**目录链接**方式装进 dsh profile 的，
   安装时会把绝对路径写死在 profile 里；仓库换位置后那条 link 就指向旧路径了。
   处置见 [`docs/DSH-PLUGIN.md`](docs/DSH-PLUGIN.md) §5——**在新机器上重装**，
   不要手工编辑 profile 文件。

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
| `--llm-mode=<auto\|custom\|off>` | 空闲自演 LLM 模式：`auto`（默认，先发现 dsh 网关）/ `custom`（只用显式端点，不碰 dsh）/ `off`（纯模板） | `auto` |
| `--llm-base-url=<u>` | 显式 OpenAI 兼容端点，如 `http://127.0.0.1:18099/v1`（custom 模式必需） | 空 |
| `--llm-model=<id>` | 显式模型名；留空时 auto 才读 dsh 配置块 / `/v1/models` | 空 |
| `--llm-api-key=<k>` | 显式密钥（不推荐命令行明文传，优先 `--llm-api-key-file`） | 空 |
| `--llm-api-key-file=<p>` | 从只读文件读取密钥（与 dsh 网关同一做法） | 空 |
| `--llm-timeout-ms=<n>` | 单次补全超时（毫秒） | `20000` |
| `--llm-max-tokens=<n>` | 单次补全上限（硬上限 200，超出压到 200） | `200` |
| `--help` / `-h` | 打印帮助并退出 | — |

环境变量（优先级低于命令行参数）：`STAGE_PORT`、`STAGE_NO_CLIPBOARD=1`、`STAGE_NO_WINDOW=1`、`STAGE_DEMO=1`、`STAGE_LOG_LEVEL`、`STAGE_SETTINGS_FILE`、`STAGE_FACT_LOG=<path>`、`STAGE_NO_FACT_LOG=1`（CLI `--fact-log` 可覆盖后者）。

LLM 相关环境变量（详见下节）：`DSH_STAGE_LLM_MODE` / `_BASE_URL` / `_API_KEY` / `_API_KEY_FILE` / `_MODEL` / `_TIMEOUT_MS` / `_MAX_TOKENS`，空闲节奏 `DSH_STAGE_IDLE_ENABLED` / `_MIN_MS` / `_MAX_MS` / `_MIN_GAP_MS` / `_DAILY_LIMIT` / `_TICK_MS`，网关端口覆盖 `DSH_STAGE_GATEWAY_PORTS`（逗号分隔，空串=强制空集合）。

dsh 薄插件单独构建：`npx tsc -b packages/dsh-plugin-stage`（或 `npm run build -w @dsh-stage/dsh-plugin-stage`）。插件安装步骤见 [`docs/DSH-PLUGIN.md`](docs/DSH-PLUGIN.md)。

### LLM 空闲自演（可插拔；没装 dsh 也能用）

后端在**连续 30~60 秒没有任何事件**（随机阈值）时，会异步自编一小段空闲互动剧本，经现有 WebSocket `PLAY_SCRIPT` 播出；一旦收到合法 `STAGE_EVENT` 就重置空闲计时。没有可用 LLM 时**纯模板离线跑通**，不报错、不阻塞主链路。

**人数随机（2026-12-14 起）**：每场小剧场按权重抽上场人数——2 人 35% / 3 人 30% / 4 人 20% / 全员 6 人 15%，`resident`（屏幕上的常驻角色）一定在场；每场句数 = 人数 ×2 封顶 8 句（`planIdleCast()` / `MAX_LINES`）。窗口宽度随人数变（460/528/668/948），**宽度变化锚定右边缘**，且常驻角色始终钉在它原来那一侧，人多时是别人凑过来、它不挪窝。模板兜底同样按人数出人，所以没装 dsh 也能看到多人场面。

**三种模式（`--llm-mode` / `DSH_STAGE_LLM_MODE` / `settings.json` 顶层 `llm.mode`）：**

- `auto`（默认）：先运行时发现本机 dsh 网关，网关不可用再退回显式端点，最后纯模板。
- `custom`：**只用显式 OpenAI 兼容端点**；完全不读 `~/.dsh`、不枚举 DeepSeek Harness 进程。**没装 dsh 的机器也能用**——任意 OpenAI 兼容服务（本地 Ollama/vLLM、内网网关、云端兼容接口）都行。
- `off`：关闭 LLM，空闲自演走内置模板。

**通道优先级（运行时决定，代码里不写死任何模型名）：**

1. `dsh-gateway`：枚举本机 DeepSeek Harness 进程的 loopback 监听端口（只认 `127.0.0.1`/`::1`，**代码不写死端口**；本机 2026-12-12 实测枚举到网关在 8326），读 `~/.dsh/openai-gateway/api-key` 与 `/v1/models`；候选端口可用 `DSH_STAGE_GATEWAY_PORTS` 覆盖（逗号分隔，空串=强制空集合）；
2. `env-provider` / `custom`：显式 OpenAI 兼容端点（CLI > 环境变量 > `settings.json` 的 `llm` 段；连接字段来自环境变量时启动行标 `env-provider`，来自 CLI/settings 时标 `custom`）；
3. `template`：内置模板兜底。

> 注意：`auto` 模式下即使配了显式端点，只要 dsh 网关发现成功就优先走网关；`custom` 模式才会跳过网关发现、只用显式端点。

**auto 模式的模型解析顺序（仅当显式 `model` 留空；显式值永远不被反向覆盖）：**

1. 显式 `--llm-model` / `DSH_STAGE_LLM_MODEL` / `llm.model`（给了就原样使用，不要求在 `/v1/models` 清单里）；
2. dsh 配置块 `agent-default-model`（`~/.dsh/profiles/<最新 mtime profile>/cordis.patch.yml`）里的 `provider` + `model`，拼成 `<provider>/<model>`，且必须在网关模型清单内、不是官方账号前缀；
3. 网关 `/v1/models` 返回清单里第一个合格模型（精确跳过 `deepseek-account/` 前缀的官方账号模型，避免把它当默认；该前缀不会误伤 `deepseek-account-vision/` 之类）；
4. 都没有 → `template`。

**配置优先级与跨包契约边界：** 命令行 > 环境变量（`DSH_STAGE_LLM_*`）> `settings.json` 顶层 `llm` 段 > 内置默认。`llm` 段是 **stage-backend 私有配置，不属于跨包契约 `StageSettings`**——协议里的 `StageSettings` 永远只有 `alwaysOnTop / edgeAutoHide / silentMotionOnly / chatterLevel / clipboardWatch` 这 5 个字段（`packages/protocol` 有测试锁死恰好 5 键）。`settings.json` 里可以同时存在顶层 `llm` 键：后端单独读、单独写，主设置落盘时「读回原 JSON → 合并 → 临时文件 + rename 原子写」，所以 `setClipboardWatch()` 等任何主设置写入都不会把 `llm` 键冲掉。协议守卫对未知顶层键宽容，多一个 `llm` 键不会让整份设置被判非法；后端读 `llm` 时用自己的 `isLlmSettings` 单独校验，坏段降级默认并记 `warn`，不牵连 5 字段主设置。

**启动行（后端就绪后打印到 stdout，可 `grep '^llm='`）：**

```
llm=mode=<auto|custom|off> impl=<dsh-gateway|env-provider|custom|template> port=<端口|-> model=<id>(name=<展示名>) source=<cli|env|settings|dsh-default|first-model|template> reason=<原因>
```

本机 2026-12-12 实测三例（原始证据在 `artifacts/`，均未触碰真实 `%APPDATA%` 设置文件，用的是临时 `--settings`）：

- 无网关且无端点（`DSH_STAGE_GATEWAY_PORTS=''` 强制空集合）：`impl=template source=template reason=no-gateway-port`，WS 约 8.3s 收到模板空闲剧本（`mode=solo_idle`）；
- `custom` + 本地假 OpenAI 端点（`127.0.0.1:18099`）：`impl=env-provider model=fake-model source=env reason=env-provider-ok`，WS 约 8.3s 逐字收到模型两句台词（cast `[claude,grok]`，grok 带 `isBluff`），假端点仅收到 1 次 POST；
- 真实 dsh 网关：曾在本机回环端口发现网关并完成一次 `chat/completions` 请求；具体 provider/model 名称属于本机配置，公开文档不展开，启动行格式仍为 `impl=dsh-gateway ... source=dsh-default reason=dsh-gateway-ok`。

**约束与安全：**

- 密钥只在内存使用，**不打印、不进日志、不进报告/测试 fixture**；优先用 `--llm-api-key-file` / `llm.apiKeyFile` 从只读文件读取，别用命令行明文 `--llm-api-key`。
- `maxTokens` 硬上限 200（默认 200），单次超时默认 20000ms（下限 1000ms）；模型输出必须是严格 JSON，解析失败会截首个 `{` 到末个 `}` 重试一次，仍失败、或超时/网络错误则回退模板；产出还要过协议 `isPlayScriptMessage` 守卫，不合格整条丢弃。
- 台词硬约束：单句 ≤40 个码点；空闲剧本按上场人数生成并封顶 `MAX_LINES=8` 句，且至少包含两个不同角色；六角色性格区分（grok 说假话是设计意图，标 `isBluff:true`）。
- 空闲节奏（`settings.json` 的 `llm.idle` 为底，环境变量覆盖，便于实跑加速）：

| 环境变量 | 含义 | 默认 |
|---|---|---|
| `DSH_STAGE_IDLE_ENABLED` | 空闲自演总开关（接受 `1/true/yes/on` 与 `0/false/no/off`） | 开 |
| `DSH_STAGE_IDLE_MIN_MS` / `DSH_STAGE_IDLE_MAX_MS` | 无事件阈值随机区间（毫秒，min>max 自动交换） | `30000` / `60000` |
| `DSH_STAGE_IDLE_MIN_GAP_MS` | 两次自演最小间隔（毫秒） | `180000` |
| `DSH_STAGE_IDLE_DAILY_LIMIT` | 每日自演上限 | `30` |
| `DSH_STAGE_IDLE_TICK_MS` | 调度轮询间隔（毫秒） | `1000` |

> 网关发现预算：总预算 3000ms、单端口 `/v1/models` 探测 3000ms、PowerShell 枚举进程端口 1500ms；任何一步失败都返回 `ok:false + reason`，绝不抛到主循环。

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
   │  │  ├─ settings.ts          # 5 字段 StageSettings 读写 + 顶层 llm 段单独读写（读回合并原子写、损坏降级）
   │  │  ├─ llm-settings.ts       # 后端私有 llm 段类型/默认/宽松校验/归一化（不进协议跨包契约）
   │  │  ├─ llm-client.ts        # 通道路由：dsh 网关运行时发现 / 显式 OpenAI 兼容端点 / 模板、模型解析、启动行
   │  │  ├─ idle-stage.ts        # 空闲 30~60s 调度器（预生成+队列+同步播出、minGap/日上限/DND/活动重置）
   │  │  ├─ fact-log.ts         # 桥接事实 JSONL（最近 500 条、重启恢复、--no-fact-log）
   │  │  ├─ logger.ts
   │  │  ├─ util.ts
   │  │  ├─ bridge/index.ts     # dsh 桥接连接、(session,seq) 去重/跳号/fromSeq 恢复
   │  │  ├─ demo/inject.ts      # --demo 固定 8 条假事实序列
   │  │  ├─ script-writer/     # 模板版确定性剧本
   │  │  │  ├─ index.ts         # 剧本生成入口（模板 writer + LLM 异步生成器 createLlmScriptWriter）
   │  │  │  ├─ llm-script.ts     # 空闲自演 LLM 生成器：严格 JSON/截断重试/守卫/模板兜底
   │  │  │  ├─ types.ts
   │  │  │  ├─ timeline.ts      # 五模式时间轴、站位、快捷按钮、autoDismissMs（含 buildCustomIdleScript）
   │  │  │  ├─ lines.ts         # 角色台词模板
   │  │  │  └─ fields.ts        # FactFields → 剧本视图
   │  │  └─ sensors/
   │  │     ├─ index.ts         # 传感器装配与统一 FactEvent 出口
   │  │     ├─ clipboard.ts     # 剪贴板哨兵（800ms，PowerShell 子进程）
   │  │     ├─ window-activity.ts # 前台窗口/全屏/深夜守护（2s）
   │  │     ├─ app-watcher.ts  # 外部软件哨兵占位（本期不实现）
   │  │     └─ ps-child.ts      # PowerShell 常驻子进程封装
   │  └─ test/                  # 14 个测试文件 + fixtures/（后端包 216 用例，含 llm-client/llm-script/idle-stage/settings-llm）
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

2026-12-15 在 Windows 本机修复过期测试与少量定时器清理问题后，全量验证结果为：

```text
Test Files  45 passed (45)
     Tests  562 passed (562)
```

常用命令：

```powershell
# 全量测试
npm test

# 根工作区类型检查（protocol + stage-backend）
npm run typecheck

# overlay 独立类型检查
npx tsc --noEmit -p packages/stage-overlay/tsconfig.json

# 构建后端与协议
npm run build

# 构建 Tauri 舞台（需要 Rust/MSVC 工具链，且先关闭正在运行的舞台 EXE）
npm run overlay:build
```

测试中的密钥、Token、JWT 和本机路径均为脱敏/伪造样本，用于验证白名单与日志脱敏；不包含真实凭据。

- 测试通过 `vitest.config.ts` 的别名直接引用 `packages/protocol/src` 源码，**无需先构建**。
- 事实日志/回填相关测试一律用 `os.tmpdir()` 临时目录或注入路径，**不写真实 `%APPDATA%`**；假时钟用于导演/冷却用例。
- 真实产物冒烟（第一轮记录，2026-12-11）：`dist/` 后端在 `127.0.0.1:17890` 启动后，真实 `ws` 客户端先收 `HELLO`（`dshBridge=absent`、`sensors=["clipboard","window-activity"]`）再收 `SETTINGS(reason=snapshot)`，`SETTINGS_CHANGED` 往返收到 `SETTINGS(reason=changed)` 并原子落盘；停止后无残留 node/PowerShell 子进程，端口仅剩 `TimeWait`。
- 第二轮真实 dist 冒烟（2026-12-11 19:19–19:24，临时 `--settings`/`--fact-log` 均在 `%TEMP%`，未写真实 `%APPDATA%`）：① `HELLO.capabilities` 与协议常量逐项一致、`features` 三开关正确；② `BRIDGE_HELLO` 后收 `BRIDGE_RESUME{fromSeq:0}`，前端收到重发的 `dshBridge=connected` HELLO；③ critical 事实端到端产出 `PLAY_SCRIPT`（含 `interruptible:false`、`preempt:"replace"`），`facts.jsonl` 扁平落盘，重复 `(session,seq)` 去重、跳号 seq 容忍；④ 重启后同会话 `fromSeq=3`、异会话 `fromSeq=0`；⑤ `--no-fact-log` 时 `features.factLog=false` 且不创建 `%APPDATA%\dsh-desktop-stage`；⑥ 每个实例 `taskkill /PID <pid> /T /F` 树杀后按 `ParentProcessId` 核查无残留 node/powershell、端口释放。**限制（如实说明）**：无人值守无交互控制台时，跨进程 `process.kill/child.kill('SIGINT')` 经探针实证不会触发后端 JS 优雅退出处理器（进程被终止但无「收到 SIGINT」日志），故本轮用树杀回收进程树；`SIGINT/SIGTERM → cleanup()` 的进程级接线未做真实信号端到端验证，详见 `docs/PROTOCOL.md` §12 第 7 条。
- 高危剧本形状（2026-12-11 本机用 `dist/` 直接驱动 `director` 复现；Organizer 此前亦在真实 WS 冒烟中注入 `hazard=critical` 假事实验证过同一链路）：`priority=high`、全片无 `isBluff`、`claude` 出 `pray_shield`、`gpt` 出 `clipboard_calm`，且 `mode="solo_probe"` 但 `cast` 为 6 人（详见 `docs/PROTOCOL.md` §6.1、§12）。

---

## 本期未做（不要误以为已完成）

- **微信未读哨兵**：`app-watcher.ts` 仅占位，不读取微信数据库/内存，不产出 `APP_UNREAD_CHANGED` 事实（协议枚举已预留）。
- **LLM 空闲自演**：已落地可插拔 LLM（auto/custom/off 三模式 + dsh 网关运行时发现 + 显式 OpenAI 兼容端点 + 模板兜底），详见上文「LLM 空闲自演（可插拔；没装 dsh 也能用）」一节。**尚未端到端取证的一段**：真实 dsh 网关产出的 LLM 剧本经空闲调度 → WS `PLAY_SCRIPT` 播出的完整链路（已用隔离端口 17891 验证模板降级与本地假端点两条 WS 链路，并用真实网关只验证了「发现 + 单次 chat/completions」，见 `artifacts/runC-real-gateway.log`）；生产默认 17890 端口在真实 dsh 插件连入回放期间会重置空闲计时，空闲自演需等回放结束后 30~60s 无事件才触发。
- **素材授权与 Git 历史清理**：Tauri/Three.js 舞台、气泡时间轴和主要交互已在 `packages/stage-overlay` 中落地，但角色 GLB/PNG、名称和商标不按代码 MIT 授权；0.2.0 计划通过 Release 非商用素材包分发。当前工作区已停止跟踪 2D PNG 并保留本地文件，但早期 Git 提交历史仍包含旧 PNG；若仓库曾推送到公开远端，公开前还需评估并清理 Git 历史。详见 [`docs/ASSETS-LICENSE.md`](docs/ASSETS-LICENSE.md)。
- **dsh 薄插件安装进 dsh**：按约束未执行安装，agent 战况真实链路未实机验证（详见 `docs/DSH-PLUGIN.md` §6 与 `docs/PROTOCOL.md` §10.6）。
- **全局热键 / 托盘 UI / 窗口置顶、贴边、全屏隐藏的实际窗口行为**：属前端职责，后端只存设置、发事实。
- **系统自启注册**：应用代码本身不主动注册计划任务、服务或注册表项；`scripts/` 仅提供可选启动脚本，是否通过 Windows 计划任务实现登录自启由使用者自行配置。

---

## 许可证与免责声明

- **代码**：本项目源代码按 [MIT License](LICENSE) 授权；根包与 4 个子包的 `package.json` 均声明 `MIT`。
- **素材与名称**：角色模型、立绘、贴图、道具、角色名、产品名和商标不包含在代码 MIT 授权内。本项目是非官方爱好者二创项目，与相关厂商和开源项目无隶属、赞助或背书关系；商标归各自权利人所有。素材计划以“仅限个人学习/非商用、风险自担”的 Release 包提供，详见 [`docs/ASSETS-LICENSE.md`](docs/ASSETS-LICENSE.md)。
- **隐私**：本机会读取剪贴板、前台窗口标题/进程名等传感器数据；默认仅在本机回环通信，事实日志只记录白名单字段。详见上文「隐私与行为声明」。
- **风险自担**：使用者应自行评估剪贴板、窗口信息、LLM 端点、密钥文件和开机自启脚本的风险；因使用本项目产生的配置变更、数据暴露、服务调用费用或素材版权争议，由使用者自行承担。
