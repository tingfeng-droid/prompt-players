# PROTOCOL.md — 桌面多 Agent 剧场 前端对接协议（Protocol v1）

> 读者：完全不了解后端实现的前端开发者（MainAgent）。
> 本文所有字段名、枚举值、默认值、命令、端口均来自仓库真实代码，核对日期 2026-12-11。
> 真相来源（改动协议时必须同步改这里列出的文件）：
> - `packages/protocol/src/types.ts`（消息与字段类型，含 `preempt` / `interruptible`）
> - `packages/protocol/src/additions.ts`（`HELLO.capabilities` / `SETTINGS` / `BRIDGE_HELLO` / `FACT_EVENT` / `BRIDGE_RESUME`）
> - `packages/protocol/src/actions.ts`（动作词表、站位、快捷按钮词表）
> - `packages/protocol/src/facts.ts`（`FactEvent` / `FactKind` / `FactFields`，桥接侧使用）
> - `packages/protocol/src/guards.ts`（运行时校验）
> - `packages/protocol/schema/protocol.v1.schema.json`（严格 JSON Schema，`additionalProperties: false`）
> - `packages/stage-backend/src/server/index.ts`（连接、时序、心跳、广播隔离、能力位、`BRIDGE_RESUME` 下发）
> - `packages/stage-backend/src/config.ts`（端口、开关、环境变量、默认值，含 `--fact-log` / `--no-fact-log`）
> - `packages/stage-backend/src/settings.ts`（`StageSettings` 默认值与持久化）
> - `packages/stage-backend/src/fact-log.ts`（桥接事实 JSONL 落盘、500 条裁剪、重启恢复）
> - `packages/stage-backend/src/bridge/index.ts`（桥接会话、`(session,seq)` 去重、跳号容忍、`fromSeq` 计算）
> - `packages/stage-backend/src/director.ts`（交互处理、冷却/免打扰/红线判定）
> - `packages/stage-backend/src/cooldown.ts`（冷却与免打扰数值）
> - `packages/stage-backend/src/script-writer/timeline.ts`（剧本字段实际产出，含 `preempt` / 每拍 `interruptible`）
>
> 标注「实测」的结论是 2026-12-11 用仓库构建产物（`dist/`）在本机真实运行验证过的；标注「未验证」的是代码可推出但未实机跑通的部分。

---

## 1. 连接方式与启动

### 1.1 连接地址

- 地址：`ws://127.0.0.1:17890`（仅监听本机回环地址，`host` 固定 `127.0.0.1`，**没有命令行开关可以改 host**）。
- 后端是**独立 Node 进程**，不是前端的一部分，也不是 dsh 插件。前端（Tauri 舞台）通过 WebSocket 连它。
- 后端只处理 WebSocket upgrade，**没有 HTTP 健康检查接口**；WebSocket 连接本身就是存活探测。
- 连接 URL 的 path 不做校验（`server/index.ts` 中 `noServer` 模式下 upgrade 不检查 path），直接连 `ws://127.0.0.1:17890` 即可。

### 1.2 启动命令（仓库根目录 `<仓库根>`）

```powershell
npm install
npm run build          # 构建 packages/protocol 与 packages/stage-backend（不含 dsh 插件）
npm start              # 等价于 node packages/stage-backend/dist/index.js
npm start:demo         # 等价于 npm start -- --demo，注入 8 条固定假事实演示全链路
```

- 运行环境：Windows 10/11（传感器依赖 PowerShell 与 Win32 前台窗口 API；WS 服务本身跨平台，但传感器只在 Windows 实现）；Node.js `>=20`（根 `package.json` 的 `engines` 声明）。实测过的版本：`v22.23.2` + npm `10.9.8`、以及 `v24.21.0` + npm `11.19.0`（2026-12-11 从 git 克隆后全量复跑，310 用例全绿）。
- 全新克隆必须先 `npm run build`，否则 `npm start` 找不到 `dist/index.js`。
- dsh 薄插件是另一个包，单独构建：`npx tsc -b packages/dsh-plugin-stage`（或 `npm run build -w @dsh-stage/dsh-plugin-stage`）。**本仓库不负责把插件安装进 dsh**，安装说明见 `docs/DSH-PLUGIN.md`。

### 1.3 全部命令行开关（逐字核对 `src/config.ts`）

| 开关 | 含义 | 默认值 |
|---|---|---|
| `--port=<n>` 或 `--port <n>` | WebSocket 监听端口；非法值（非整数/越界）忽略并回退默认 | `17890` |
| `--no-clipboard` | 启动时不启动剪贴板传感器（硬开关；运行时还受 `clipboardWatch` 设置控制） | 关闭（即启动剪贴板传感器） |
| `--no-window` | 启动时不启动前台窗口/作息传感器（该传感器没有运行时开关，只能用此参数关闭） | 关闭（即启动窗口传感器） |
| `--demo` | 启动后由 `demo/inject.ts` 注入 8 条固定假事实（首条延迟 400ms，之后每 1200ms 一条） | `false` |
| `--log-level=<debug\|info\|warn\|error>` | 日志级别，非法值回退 `info` | `info` |
| `--settings=<path>` | 设置文件路径 | Windows：`%APPDATA%\dsh-desktop-stage\settings.json`；非 Windows 兜底 `~/.dsh-desktop-stage/settings.json` |
| `--fact-log=<path>`（也支持 `--fact-log <path>`） | 桥接事实日志文件路径；显式给路径即开启落盘 | Windows：`%APPDATA%\dsh-desktop-stage\facts.jsonl`；非 Windows 兜底 `~/.dsh-desktop-stage/facts.jsonl` |
| `--no-fact-log` | 关闭桥接事实日志落盘（不创建/不读写文件，`HELLO.capabilities.features.factLog=false`） | 事实日志默认**开启** |
| `--help` / `-h` | 打印帮助文本后退出（退出码 0） | — |

- 同一参数多次出现时以最后一次为准（例如先 `--fact-log=x` 再 `--no-fact-log` 则关闭）。
- 未知命令行参数**不会导致启动失败**，被忽略。
- 环境变量（优先级低于命令行参数，逐字核对 `config.ts`）：
  `STAGE_PORT`、`STAGE_NO_CLIPBOARD=1`、`STAGE_NO_WINDOW=1`、`STAGE_DEMO=1`、`STAGE_LOG_LEVEL`、`STAGE_SETTINGS_FILE`、`STAGE_FACT_LOG=<path>`、`STAGE_NO_FACT_LOG=1`。CLI 显式 `--fact-log` 会覆盖 `STAGE_NO_FACT_LOG=1`。
- dsh 薄插件侧另有两个环境变量（见 `docs/DSH-PLUGIN.md`）：`DSH_STAGE_WS_URL`（默认 `ws://127.0.0.1:17890`）、`DSH_STAGE_DEBUG=1`。
- 端口被占用时后端打印明确错误（`端口 17890 已被占用…`）后**直接退出，不会自动换端口**；前端需同步改用 `--port` 指定的新端口。

---

## 2. 消息时序（连接后发生什么）

后端在 `src/server/index.ts` 的 `attachConnection` 中对**每一个**新 WebSocket 连接按固定顺序处理：

1. **连接建立（TCP + WS handshake 成功）**。
2. 后端**立刻**发一条 `HELLO`（`sendHello`）。
3. 紧接着发一条 `SETTINGS`，`reason = "snapshot"`（`sendSettingsSnapshot`，内容为当前持久化设置）。
4. 此后连接保持，后端可能随时推送：
   - `PLAY_SCRIPT`：传感器事实 / dsh 桥接事实 / 用户交互触发导演产出剧本时，广播给所有前端连接；
   - `SETTINGS`（`reason = "changed"`）：任一前端发来合法 `SETTINGS_CHANGED` 并落盘后，广播给**所有**前端连接（包括发送方）；
   - 再次 `HELLO`：**仅当 dsh 桥接状态发生变化**（`dshBridge` 在 `absent` / `connected` 之间切换）时，后端向所有前端重发 `HELLO`。桥接连接自己不会收到这种重发。

补充事实（均来自 `server/index.ts`）：

- 后端**没有**「请求快照」类消息：前端连上后等推送即可，不要发请求。
- 前端发的每条消息都要过 `guards.ts` 校验；非法 JSON、未知 `type`、非法 `STAGE_EVENT` 都会被**静默丢弃**（后端只写 warn 日志），**没有错误回执**，连接不受影响。
- 后端每 15 秒发一次 WebSocket ping 做心跳；浏览器原生 WebSocket 会自动回 pong，前端无需处理。连续一轮无响应的连接会被 `terminate()`。
- 后端收到 `SIGINT` / `SIGTERM` 优雅退出时，会对所有连接发 close `1001`（reason `server shutdown`）。
- 「实测」：2026-12-11 用真实 `dist` 产物 + 真实 `ws` 客户端连 `127.0.0.1:17890`，收到的前两条消息顺序确认为 `HELLO` → `SETTINGS(snapshot)`，随后 `SETTINGS_CHANGED` 往返收到 `SETTINGS(changed)` 并写入设置文件。

---

## 3. 消息总览（方向与用途）

| 消息 `type` | 方向 | 用途 | 定义位置 |
|---|---|---|---|
| `HELLO` | 后端 → 前端 | 握手信息：协议版本、后端版本、时间、dsh 桥接状态、启用的传感器 | `additions.ts` |
| `SETTINGS` | 后端 → 前端 | 设置快照（`reason=snapshot`）或变更广播（`reason=changed`） | `additions.ts` |
| `PLAY_SCRIPT` | 后端 → 前端 | 一条完整剧本（角色 + 时间轴 + 快捷按钮），窗口自动换班时可带 `nextResident` | `types.ts` |
| `STAGE_EVENT` | 前端 → 后端 | 用户交互、设置与常驻角色同步事件（见 §4.6） | `types.ts` |
| `BRIDGE_HELLO` | dsh 插件 → 后端 | 桥接握手（带 `bridgeSessionId` / `lastSeq`），**前端不发、也不会收到** | `additions.ts` |
| `FACT_EVENT` | dsh 插件 → 后端 | dsh 里程碑事实（带 `seq` / `bridgeSessionId`），**前端不发、也不会收到** | `additions.ts` / `facts.ts` |
| `BRIDGE_RESUME` | 后端 → dsh 插件 | 桥接握手应答：告诉插件从哪个 `seq` 开始重放，**只发给桥接连接，前端不会收到** | `additions.ts` |

> 前端只需要实现前四类。`BRIDGE_HELLO` / `FACT_EVENT` / `BRIDGE_RESUME` 是后端与 dsh 薄插件之间的内部消息，后端绝不转发给前端（`server/index.ts` 用 `bridgeSockets` 集合做连接隔离，广播时跳过桥接连接；`BRIDGE_RESUME` 是对桥接 socket 的定向发送）。桥接序号、去重与回填见 §11。

---

## 4. 消息字段表

> 「必填」指该消息类型下必须出现；「取值范围」与 `packages/protocol/schema/protocol.v1.schema.json` 一致。
> 运行时守卫（`guards.ts`）只校验关键字段，JSON Schema 才是严格契约（`additionalProperties: false`）。前端不要发送未在本表定义的字段。

### 4.1 `HELLO`（后端 → 前端）

| 字段 | 类型 | 必填 | 语义 / 取值范围 |
|---|---|---|---|
| `type` | `"HELLO"` | 是 | 固定字符串 |
| `protocolVersion` | `1`（字面量） | 是 | 协议主版本，当前恒为 `1`（`PROTOCOL_VERSION`） |
| `backendVersion` | `string`（非空） | 是 | 后端版本号，取自 `packages/stage-backend/package.json` 的 `version`，当前为 `"0.1.0"`；读取失败时兜底 `"0.1.0"`（`server/index.ts` 的 `resolveBackendVersion`） |
| `serverTime` | `number` | 是 | 后端发消息时的 Unix 毫秒时间戳（`Date.now()`） |
| `dshBridge` | `"connected"` \| `"absent"` | 是 | dsh 薄插件是否已通过 `BRIDGE_HELLO` 接入。默认 `"absent"`；最后一条桥接连接断开后回到 `"absent"` |
| `sensors` | `string[]` | 是 | 当前已启用传感器的 id 列表。默认启动时为 `["clipboard","window-activity"]`（实测）；用 `--no-clipboard` / `--no-window` 启动时对应 id 缺席。`app-watcher` 是占位模块，**永远不会**出现在列表中 |
| `capabilities` | `BackendCapabilities` | 是 | 第二轮新增：后端能力位，前端/插件据此降级。结构见下表；词表全部如实取自协议常量，不随开关增减 |

`capabilities` 字段（`additions.ts` 的 `BackendCapabilities`，2026-12-11 从构建产物核对）：

| 字段 | 类型 | 内容（当前常量值） |
|---|---|---|
| `stageModes` | `StageMode[]` | `["solo_idle","solo_probe","duo_silent","subagent_huddle","group_debate"]`（=`STAGE_MODES`） |
| `actors` | `ActorId[]` | `["deepseek","claude","gpt","gemini","qwen","grok"]`（=`ACTOR_IDS`，注意这是常量顺序，站位仍以 `beat.slot` 为准） |
| `quickActionIds` | `string[]` | `["dsh_diagnose","summarize_3","open_app","start_roundtable","feed_archive","ack"]`（=`QUICK_ACTION_IDS`） |
| `actions` | `string[]` | 全部角色动作词表的并集（=`KNOWN_ACTIONS`，24 个 action id），前端据此判断某动作有无素材、是否回退 `idle` |
| `features.eventBackfill` | `boolean` | 恒为 `true`：后端支持 `BRIDGE_RESUME` 断线回填（见 §11.3） |
| `features.interruptibleBeats` | `boolean` | 恒为 `true`：后端会下发 `preempt` 与每拍 `interruptible`（见 §4.3、§4.4、§6.5） |
| `features.factLog` | `boolean` | 事实日志是否开启：默认 `true`；`--no-fact-log`（或 `STAGE_NO_FACT_LOG=1`）启动时为 `false`。隐私说明见 §10.7 |

> 能力位是**增量字段**：旧前端忽略它即可；新前端应先读 `capabilities`，缺什么能力就降级，不要因为字段缺失而崩。

实测样例（2026-12-11 真实冒烟，`serverTime` 为当时时间戳；`capabilities` 为第二轮新增，下面样例的 `serverTime` 沿用首次冒烟值，字段结构以本表为准）：

```json
{
  "type": "HELLO",
  "protocolVersion": 1,
  "backendVersion": "0.1.0",
  "serverTime": 1796976435649,
  "dshBridge": "absent",
  "sensors": ["clipboard", "window-activity"],
  "capabilities": {
    "stageModes": ["solo_idle", "solo_probe", "duo_silent", "subagent_huddle", "group_debate"],
    "actors": ["deepseek", "claude", "gpt", "gemini", "qwen", "grok"],
    "quickActionIds": ["dsh_diagnose", "summarize_3", "open_app", "start_roundtable", "feed_archive", "ack"],
    "actions": ["idle_rice", "rice_alert", "smoke_think", "swallow_gulp", "highfive", "wave_bye", "peek", "retreat", "idle_saint", "pray_shield", "tea_sip", "idle_clipboard", "clipboard_calm", "clipboard_compare", "sign_skip", "idle_excited", "tail_wag_cheer", "idle_fan", "fan_giggle", "fan_nag", "bluff_axe", "axe_smirk", "sign_mock", "stick_tongue"],
    "features": { "eventBackfill": true, "interruptibleBeats": true, "factLog": true }
  }
}
```

### 4.2 `SETTINGS` 与 `StageSettings`

`SETTINGS` 外层：

| 字段 | 类型 | 必填 | 语义 / 取值范围 |
|---|---|---|---|
| `type` | `"SETTINGS"` | 是 | 固定字符串 |
| `settings` | `StageSettings` | 是 | 完整设置对象（5 个字段，见下） |
| `reason` | `"snapshot"` \| `"changed"` | 是 | `snapshot`=连接后首条快照；`changed`=设置被前端修改后的广播 |

`StageSettings`（类型与默认值 `DEFAULT_STAGE_SETTINGS` 均在 `packages/protocol/src/types.ts`；`settings.ts` 引用它做持久化）：

| 字段 | 类型 | 必填 | 默认值 | 语义 |
|---|---|---|---|---|
| `alwaysOnTop` | `boolean` | 是 | `true` | 「舞台窗口是否始终置顶」。**后端只存储与广播，不操作任何窗口**；置顶行为由前端 Tauri 实现 |
| `edgeAutoHide` | `boolean` | 是 | `true` | 「闲置/拖到边缘时自动贴边隐藏」。同样是前端职责，后端只存值 |
| `silentMotionOnly` | `boolean` | 是 | `false` | 为 `true` 时，后端在 `script-writer/timeline.ts` 的 `buildTimeline` 组装阶段逐拍 `delete beat.bubble`，**剥离全部气泡文本**，动作与时间轴保留 |
| `chatterLevel` | `"quiet"` \| `"balanced"` \| `"lively"` | 是 | `"balanced"` | 主动搭话频率档位，只影响**主动冷却倍率**（见 §10.3），不影响免打扰 |
| `clipboardWatch` | `boolean` | 是 | `true` | 剪贴板传感器总开关。`false` 时后端立即停止轮询并终止剪贴板读取子进程；托盘开关走 `SETTINGS_CHANGED`（见 §7.3） |

实测快照（默认值，2026-12-11）：

```json
{
  "type": "SETTINGS",
  "settings": {
    "alwaysOnTop": true,
    "edgeAutoHide": true,
    "silentMotionOnly": false,
    "chatterLevel": "balanced",
    "clipboardWatch": true
  },
  "reason": "snapshot"
}
```

> 注意：`SETTINGS_CHANGED` 必须带**完整 5 字段**的 `settings`（后端整体替换存储，不做字段级合并）；缺字段或字段类型非法时整条消息被忽略，不写盘、不广播。

### 4.3 `PLAY_SCRIPT`（后端 → 前端）

| 字段 | 类型 | 必填 | 语义 / 取值范围 |
|---|---|---|---|
| `type` | `"PLAY_SCRIPT"` | 是 | 固定字符串 |
| `scriptId` | `string`（非空） | 是 | 剧本唯一 id，后端生成格式为 `script_<uuid>`（`util.ts` 的 `newId('script')`）。前端用它做替换/去重/peek 展开关联 |
| `mode` | `StageMode` | 是 | 演出模式，5 选 1：`solo_idle` / `solo_probe` / `duo_silent` / `subagent_huddle` / `group_debate`。**不要用它推断登场人数**（见 §6.1） |
| `priority` | `"low"` \| `"normal"` \| `"high"` | 是 | 优先级。当前模板（`script-writer/timeline.ts` 的 `buildScript`）：`critical` 高危红线事实（`bluffAllowed=false`，优先级最高，即使 mode 是被动模式也判 high）→ `high`；被动编排 `solo_idle` / `duo_silent` / `subagent_huddle` → `low`；主动编排 `solo_probe` / `group_debate` → `normal` |
| `preempt` | `"replace"` \| `"queue"` | 是 | 第二轮新增：新剧本到来时如何处理当前剧本。`high` 与 `normal` 恒为 `"replace"`（顶掉当前剧本）；`low` 被动编排恒为 `"queue"`（排队等当前剧本播完再播，后端不做队列，队列长度/溢出由前端决定，建议最多 3 条、超出丢最旧）。缺省语义等同 `"replace"`，但后端当前会显式下发。详见 §6.5 |
| `autoDismissMs` | `number`（≥0） | 是 | 无交互自动退场超时（毫秒）。当前模板：`group_debate` 取整场时间轴总时长（现模板 8 拍 ×1700ms = **13600**）；其余模式固定 **5500**（`DEFAULT_AUTO_DISMISS_MS`，`types.ts`）。语义是「剧本整体自动退场」的建议时长，具体计时起点由前端决定 |
| `cast` | `ActorId[]` | 是 | 登场角色 id 列表（非空，元素为 6 个合法角色之一）。**这是登场人数与角色的唯一权威来源**，必须与 `timeline` 中出现的 actor 集合一致（writer 保证） |
| `timeline` | `TimelineBeat[]` | 是 | 时间轴拍子，按 `atMs` 升序；前端按 `atMs` 调度动作与气泡 |
| `quickActions` | `QuickAction[]` | 否 | 该剧本附带的快捷按钮；缺省/空数组表示没有按钮。当前后端只会在部分剧本上附带（见 §5.3） |
| `contextRef` | `string` | 否 | 关联事实 id（`FactEvent.id`，格式 `fact_<uuid>`），用于溯源；用户交互产生的剧本也会带一个 `fact_<uuid>` 形式的内部引用 |
| `nextResident` | `ActorId` | 否 | 仅窗口自动换班剧本携带：前端在本场后把常驻角色切换为该角色。普通剧本缺省该字段，其 `cast`/`timeline` 演员不得顶替用户锁定的常驻角色 |

`ActorId` 取值（`types.ts`）：`"deepseek"`、`"claude"`、`"gpt"`、`"gemini"`、`"qwen"`、`"grok"`。

### 4.4 `TimelineBeat`（`PLAY_SCRIPT.timeline` 元素）

| 字段 | 类型 | 必填 | 语义 / 取值范围 |
|---|---|---|---|
| `atMs` | `number`（有限数） | 是 | 该拍相对剧本开始的触发时间（毫秒），writer 从 `0` 起排，通常递增 |
| `actor` | `ActorId` | 是 | 表演角色，必须是 6 个合法 id 之一 |
| `slot` | `integer`，`1`–`6` | 是 | 舞台站位编号，**直接用这个值摆位置**，不要按 `cast` 数组下标推算（见 §5.2） |
| `action` | `string`（非空） | 是 | 动作 id，必须在该角色的 `ACTOR_ACTIONS[actor]` 词表内（见 §5.1）。前端遇到不认识的 action 按 `idle` 渲染（见 §5.4） |
| `durationMs` | `number`（≥0） | 是 | 该动作建议持续时长（毫秒），当前模板多为 `1500`/`1700`/`2000`/`2400`/`2600` |
| `bubble` | `string` | 否 | 气泡台词。**可能缺省**：`silentMotionOnly=true` 时被后端整体剥离；`duo_silent`、peek 预览拍本身也没有气泡。缺省即不显示气泡，不要渲染空气泡 |
| `isBluff` | `boolean` | 否 | 仅 `grok` 角色且该拍允许造谣时为 `true`；其他角色、高危红线剧本、以及未造谣的拍均不带此字段（或为 `false`）。前端只应用它渲染「恶魔角/撒谎边框」等视觉标记，**后端没有任何防骗/打假机制**（见 §6.2） |
| `interruptible` | `boolean` | 否 | 第二轮新增：该拍是否可被新剧本打断。**仅 `priority="high"` 的高危红线剧本会显式下发 `false`（每一拍都带）**，表示这一拍必须播完才能被新剧本切走；`normal` / `low` 剧本的拍子**不带此字段**，缺省视为 `true`（可被打断）。注意它与剧本级 `preempt` 是两层语义，见 §6.5 |

### 4.5 `QuickAction`（`PLAY_SCRIPT.quickActions` 元素）

| 字段 | 类型 | 必填 | 语义 / 取值范围 |
|---|---|---|---|
| `id` | `string`（非空） | 是 | 按钮动作 id，词表见 §5.3（`QUICK_ACTION_IDS`） |
| `label` | `string`（非空） | 是 | 按钮中文文案，来自 `QUICK_ACTION_LABELS`，前端可直接显示，也可自行本地化 |
| `style` | `"primary"` \| `"default"` \| `"danger"` | 否 | 按钮样式建议。当前 writer 只产出 `primary`（主按钮）与 `default`；`danger` 为 schema 预留，当前不会出现 |

### 4.6 `STAGE_EVENT`（前端 → 后端）

外层信封（`types.ts` 的 `StageEventMessage`）：

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| `type` | `"STAGE_EVENT"` | 是 | 固定字符串 |
| `event` | 6 个枚举之一 | 是 | 见下表 |
| `scriptId` | `string` | 否 | 关联剧本 id（peek 展开、快捷按钮关联事实时使用） |
| `actor` | `ActorId`（6 个合法角色之一） | 否 | 被点击的角色 id（`ACTOR_CLICKED` / `ack` 时使用；缺省后端按 `deepseek` 处理；传非法值整条消息被守卫丢弃） |
| `actionId` | `string` | 否 | 快捷按钮 id（`ACTION_CLICKED` 时必填） |
| `payload` | `object` | 否 | 事件载荷，目前只有 `droppedText` / `settings` 被后端消费；`userPrompt` 为协议预留字段，**当前后端不读取** |

`event` 六种取值与各自必须携带的字段（后端行为逐字核对 `director.ts` 的 `handleStageEvent` 与 `server/index.ts`）：

| `event` | 必带字段 | 后端行为（前端需要知道的） |
|---|---|---|
| `ACTOR_CLICKED` | 建议带 `actor`；可选 `scriptId` | 若 `scriptId` 命中一条**未展开的 peek 预览剧本**，后端把它展开成完整 cast + 气泡的新 `PLAY_SCRIPT`（peek 记录一次性删除）；否则产出该角色的通用回应剧本。`actor` 缺省时按 `deepseek` 处理 |
| `ACTION_CLICKED` | `actionId`（必填，未知 id 后端记 warn 并返回 `null`，无剧本）；可选 `scriptId`、`actor` | 按 `actionId` 分派：`dsh_diagnose` / `summarize_3` / `open_app` / `feed_archive` / `start_roundtable` / `ack`（见 §7.2）。带 `scriptId` 时会继承该剧本关联的事实与 cast |
| `TEXT_DROPPED` | `payload.droppedText`（非空字符串） | 拖拽投喂文本：后端产出 `gemini` + `deepseek` 的 `swallow_gulp` 剧本，并附带 `feed_archive` 按钮。`payload.droppedText` 缺失时按空串处理 |
| `SCRIPT_DISMISSED` | 无（可带 `scriptId`） | 后端当前**不产出任何剧本**（返回 `null`），仅作为通知；前端自行做退场动画即可 |
| `PANIC_CLEAR` | 无 | 一键清场：后端进入 **60 分钟免打扰（DND）**，返回 `null`、**不广播任何消息**；前端必须自行清空舞台（见 §9） |
| `SETTINGS_CHANGED` | `payload.settings`（**完整 5 字段** `StageSettings`） | 校验通过后整体替换存储、原子写盘，并向所有前端广播 `SETTINGS(reason="changed")`；校验失败整条忽略（见 §7.3） |
| `RESIDENT_CHANGED` | `actor`；`payload.locked: boolean` | 前端同步当前常驻角色和模式。`locked=true` 表示用户手动选择，后端不因窗口分类自动换班；`locked=false` 表示允许窗口自动换班。后端只更新导演状态，不回发应答 |

> 所有 `STAGE_EVENT` 都**没有同步应答消息**：后端可能因此广播一条 `PLAY_SCRIPT`（发送方也会收到），也可能什么都不发（`null`）。前端不要等待 ack，按「发出即乐观更新 + 等待广播剧本」处理。

---

## 5. 词表与站位约定（逐字核对 `actions.ts`）

### 5.1 `ACTOR_ACTIONS`：每个角色允许的 action 词表

后端 writer 产出的每个 `TimelineBeat.action` 都必须在下表内（`script-writer/timeline.ts` 会校验，越界直接抛错）。这是「允许集合」，不代表每个 action 本期模板都会实际发出。

| 角色 | 允许的 action id |
|---|---|
| `deepseek` | `idle_rice`、`rice_alert`、`smoke_think`、`swallow_gulp`、`highfive`、`wave_bye`、`peek`、`retreat` |
| `claude` | `idle_saint`、`pray_shield`、`tea_sip`、`highfive`、`wave_bye`、`peek`、`retreat` |
| `gpt` | `idle_clipboard`、`clipboard_calm`、`clipboard_compare`、`sign_skip`、`wave_bye`、`peek`、`retreat` |
| `gemini` | `idle_excited`、`tail_wag_cheer`、`swallow_gulp`、`wave_bye`、`peek`、`retreat` |
| `qwen` | `idle_fan`、`fan_giggle`、`fan_nag`、`wave_bye`、`peek`、`retreat` |
| `grok` | `bluff_axe`、`axe_smirk`、`sign_mock`、`stick_tongue`、`wave_bye`、`peek`、`retreat` |

### 5.2 `DEFAULT_SLOT_OF`：默认站位（`slot` 编号）

| slot | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| 角色 | `claude` | `deepseek` | `gpt` | `gemini` | `qwen` | `grok` |

- 站位是**按角色固定**的，与 `cast` 数组顺序无关。实测高危剧本的 `cast` 顺序是 `["claude","gpt","deepseek","grok","qwen","gemini"]`，但 `gpt` 的拍仍带 `slot: 3`、`deepseek` 带 `slot: 2`。前端务必直接使用 `beat.slot` 摆放，不要用数组下标。
- 同一角色在一条剧本里只会有一个固定 slot。

### 5.3 `QUICK_ACTION_IDS` / `QUICK_ACTION_LABELS`

| id | 中文 label（后端原样下发） | 后端当前是否会自动附带 |
|---|---|---|
| `dsh_diagnose` | 让 dsh 诊断并生成补丁 | 会：错误类事实（`CLUE_OR_ERROR` / `CLIPBOARD_ERROR_STACK`），`style=primary` |
| `summarize_3` | 提炼 3 条核心摘要 | 会：`CLIPBOARD_LONG_CONTENT`，`style=default` |
| `open_app` | 一键切到微信 | 会：`APP_UNREAD_CHANGED`（本期无传感器产出该事实，按钮实际不会出现） |
| `start_roundtable` | 开圆桌会 | **不会自动附带**；但前端可自行放按钮，后端收到会产出 `group_debate` 圆桌剧本 |
| `feed_archive` | 交给 dsh 归档 | 会：拖拽投喂（`TEXT_DROPPED`）或 `USER_INTERACTION` 带 `droppedText` 时，`style=default` |
| `ack` | 知道了 | **不会自动附带**；前端可自行放按钮，后端收到会产出该角色的单人 `solo_idle` 回应 |

> 即：`QUICK_ACTION_IDS` 是合法词表；某条剧本的 `quickActions` 是它的子集。前端按钮应**以消息里的 `quickActions` 为准渲染**，不要自行把 6 个按钮全画出来。

### 5.4 前端容错约定（必须遵守）

1. **遇到不认识的 `action`：按 `idle` 渲染**（角色待机动作），不要报错、不要让整条时间轴崩掉。
2. **遇到不认识的消息 `type`：一律忽略**（协议是增量演进的，新增类型旧前端必须能跳过）。
3. 单条消息 `JSON.parse` 失败或字段缺失：try/catch 后丢弃该条，连接保持。
4. 不要假设 `bubble` 一定存在；`isBluff` 缺省即视为 `false`。

---

## 6. 前端渲染约定（容易踩坑的点）

### 6.1 必须按 `cast` + `timeline` 渲染，不要用 `mode` 推断登场人数

`mode` 是**编排模式**，不是人数。代码里存在「6 人 cast 但 `mode="solo_probe"`」的高危剧本，且已实测复现（2026-12-11，用 `dist` 直接驱动 `director`）：

- 触发：`source="demo"`（或任何非 `dsh` 来源）的 `CLUE_OR_ERROR` 且 `hazard="critical"` 的事实。
- 产出：`mode="solo_probe"`、`priority="high"`、`cast` 为 **6 人** `["claude","gpt","deepseek","grok","qwen","gemini"]`、`timeline` 6 拍（`claude` 的 `pray_shield`、`gpt` 的 `clipboard_calm`、`deepseek` 的 `rice_alert`、`grok` 的 `retreat`、`qwen` 的 `fan_nag`、`gemini` 的 `tail_wag_cheer`），全部 `isBluff` 不为 `true`，`autoDismissMs=5500`。
- 成因（`director.ts` 的 `criticalPlan`）：高危红线会强制 `mode` 为 `source === "dsh" ? "subagent_huddle" : "solo_probe"`，同时强制加入 `claude`、`gpt` 并合并基础 cast；时间轴由 `script-writer/timeline.ts` 的 `buildCritical` 生成，与 `mode` 无关。

**结论：登场角色与人数只看 `cast`（并以 `timeline` 中实际出现的 actor 为准），`mode` 只用于决定整体编排风格/布局倾向，绝不能用来数人。**

### 6.2 `isBluff` 只用于视觉标记，后端不做防骗

- `isBluff=true` 只可能出现在 `grok` 的拍子上（`timeline.ts` 的 `isGrokBluff`：`actor === "grok" && bluffAllowed`）。
- 用途：前端渲染「恶魔角 / 撒谎边框」等视觉提示。
- **设计意图（用户已确认保留）**：grok 角色会说假话、夸大、吓唬人；后端**不做任何防骗、打假、可信度判定或拦截**，也没有 `bluff_smirk` 之类的微表情差分。其他 5 个角色不产生 `isBluff`。
- 高危红线剧本（`hazard="critical"`）下 `bluffAllowed=false`，全片无 `isBluff`（实测）。

### 6.3 `silentMotionOnly` 下气泡已被后端剥离

- 当设置 `silentMotionOnly=true`，后端在 `buildTimeline` 组装时对每个 beat 执行 `delete beat.bubble`，删除**所有** `bubble` 字段，动作、站位、时间轴照常下发。
- 因此前端不能用「有没有 bubble」判断模式：`duo_silent`（双人静默）和 peek 预览拍本来就没有气泡，与该开关无关。

### 6.4 `autoDismissMs` 语义

- 它是「无交互时整条剧本的自动退场建议时长」，不是每个 beat 的时长（beat 时长看 `durationMs`，节拍间隔看 `atMs`）。
- 当前取值：`group_debate` = 时间轴总时长（现模板 13600ms，8 拍 ×1700ms）；其余模式 5500ms。
- 前端可在最后一拍结束后按该值安排整体退场；若用户正在交互（点击/拖拽），建议暂停自动退场计时，具体策略由前端决定。

### 6.5 剧本替换、排队与打断语义（第二轮）

- 每条 `PLAY_SCRIPT` 都有唯一 `scriptId`；新剧本到达时**整体替换**当前舞台（不要把多条剧本的角色/拍子叠加）。
- 同一 `scriptId` 重复到达时按幂等处理（忽略或重放，前端自选）。
- `contextRef` 可用于把剧本关联到触发它的事实（如错误堆栈、剪贴板内容），前端做「来源卡片」时使用。
- **剧本级 `preempt`（新剧本怎么处理当前剧本）**：
  - `"replace"`（`high` / `normal`）：立即顶掉当前剧本；未播的拍子丢弃。
  - `"queue"`（`low` 被动编排：`solo_idle` / `duo_silent` / `subagent_huddle`）：不抢戏，排队等当前剧本播完再播。**后端不做队列**，队列长度、溢出丢弃策略由前端决定（协议建议最多 3 条、超出丢最旧）。
- **拍子级 `interruptible`（当前拍能否被切走）**：
  - 仅 `high` 高危红线剧本的**每一拍**显式带 `interruptible: false`：即使新剧本 `preempt="replace"`，当前这一拍也要播完才能被切走（红线演出不可中途打断）。
  - `normal` / `low` 剧本的拍子不带该字段，缺省视为 `true`，可被新剧本打断。
- 两层语义不要混淆：`preempt` 决定「新剧本 vs 当前剧本」的关系；`interruptible` 决定「当前这一拍 vs 新剧本」的关系。典型组合：高危红线 = `preempt:"replace"` + 每拍 `interruptible:false`（整体可替换、但当前拍播完才切）；主动编排 = `replace` + 拍子默认可打断；被动编排 = `queue` + 拍子默认可打断。
- 后端**不缓存、不补发 `PLAY_SCRIPT`**：断线重连后只收到新的 `HELLO`/`SETTINGS` 与之后的剧本；桥接 `FACT_EVENT` 的序号回填（§11.3）只补事实，不补剧本。

---

## 7. 用户交互回传（前端怎么发）

### 7.1 角色点击 `ACTOR_CLICKED`

- 普通点击角色：
  ```json
  { "type": "STAGE_EVENT", "event": "ACTOR_CLICKED", "actor": "grok" }
  ```
- 点击一条 peek 预览剧本里的角色（展开完整剧本）：必须带上该 peek 剧本的 `scriptId`：
  ```json
  { "type": "STAGE_EVENT", "event": "ACTOR_CLICKED", "scriptId": "script_xxxx", "actor": "deepseek" }
  ```
  后端据此找到暂存的 peek 记录并展开；不带 `scriptId` 则只产出该角色的通用回应。

### 7.2 快捷按钮 `ACTION_CLICKED`

- 点击消息 `quickActions` 里的按钮时，`actionId` 填该按钮的 `id`；若按钮来自某条剧本，建议同时带 `scriptId`（后端会继承该剧本的事实上下文与 cast）：
  ```json
  { "type": "STAGE_EVENT", "event": "ACTION_CLICKED", "actionId": "dsh_diagnose", "scriptId": "script_xxxx" }
  ```
- 六个合法 `actionId` 的后端行为（`director.ts` 的 `handleActionClick`，均已实测）：
  - `dsh_diagnose`：若带 `scriptId` 且命中暂存剧本，继承其事实、`mode`、`cast` 与造谣许可；否则用合成的用户事实 + 默认 cast（`deepseek/grok/qwen/gpt/gemini` 5 人）产出诊断主题剧本；
  - `summarize_3`：同上，无关联时默认 cast 为 `gemini/gpt` 2 人；
  - `open_app`：同上，无关联时默认 cast 为 `grok/gpt` 2 人（本期无真实微信跳转，仅舞台演出）；
  - `feed_archive`：固定产出 `gemini` + `deepseek` 的 `swallow_gulp` 剧本；投喂文本取值优先级为 `payload.droppedText` → 关联事实的 `fields.droppedText` → 空串；
  - `start_roundtable`：产出 6 人 8 拍的 `group_debate` 圆桌剧本（同时提交一次 group 主动冷却，防止紧接着的自动圆桌刷屏，但**不拦截本次点击**）；
  - `ack`：产出该角色（`actor`，缺省 `deepseek`）的单人 `solo_idle` 回应。
- 未知 `actionId`：后端记 warn 并返回 `null`（无剧本），前端按钮应只渲染词表内 id。

### 7.3 托盘/设置开关 `SETTINGS_CHANGED`

- 托盘里的任何开关（含 `clipboardWatch`）都通过 `SETTINGS_CHANGED` 下发，**必须带完整 `settings` 对象**（5 个字段全量），不要只发改动的一个字段：
  ```json
  {
    "type": "STAGE_EVENT",
    "event": "SETTINGS_CHANGED",
    "payload": {
      "settings": {
        "alwaysOnTop": false,
        "edgeAutoHide": true,
        "silentMotionOnly": false,
        "chatterLevel": "balanced",
        "clipboardWatch": false
      }
    }
  }
  ```
- 后端校验通过后：原子写入 `%APPDATA%\dsh-desktop-stage\settings.json`，并向**所有**前端连接广播 `SETTINGS(reason="changed")`。前端应以广播回来的完整对象为准更新本地状态（多窗口/多前端实例保持一致）。
- `clipboardWatch=false` 后，后端立即停止剪贴板轮询并终止常驻的 PowerShell 读取子进程；重新置 `true` 后恢复。
- `alwaysOnTop` / `edgeAutoHide` 的实际窗口行为由前端自己实现，后端只负责存值与广播。

### 7.4 拖拽投喂 `TEXT_DROPPED`

- 把文本拖到舞台上时发送，文本放在 `payload.droppedText`：
  ```json
  { "type": "STAGE_EVENT", "event": "TEXT_DROPPED", "payload": { "droppedText": "用户拖进来的一段文本" } }
  ```
- 后端产出 `gemini` + `deepseek` 双人 `swallow_gulp` 剧本，并附带 `feed_archive` 快捷按钮（实测）。
- 注意：`payload.userPrompt` 字段在协议类型中存在，但当前后端不读取；不要依赖它传递投喂文本。

### 7.5 关闭/退场通知 `SCRIPT_DISMISSED`

- 前端在剧本自然退场或用户手动关闭时可发：
  ```json
  { "type": "STAGE_EVENT", "event": "SCRIPT_DISMISSED", "scriptId": "script_xxxx" }
  ```
- 后端当前不产生任何剧本，仅记录；前端无需等待响应。

---

## 8. 后端异常时前端应表现为什么（可执行建议）

> 原则：**本地舞台永远不能因为后端不在而白屏或崩溃**；所有异常都要落到明确的 UI 状态与可执行的恢复动作上。以下重连策略是给前端的建议（后端不提供重连逻辑）；仓库内 dsh 薄插件 `packages/dsh-plugin-stage/src/bridge.ts` 已有一套「500ms 起步、上限 15s、±20% 抖动」的重连实现可参考。

### 8.1 后端未启动 / 端口未监听（连接直接 `ECONNREFUSED`）

- 表现：WebSocket 连接失败。
- UI：显示「后端未运行」状态条（建议文案：`剧场后端未启动，请在仓库根目录执行 npm start（首次需先 npm run build）`），舞台区域显示空态/待机角色，不要显示错误堆栈。
- 重连：**指数退避 + 抖动**，建议初始 1s、翻倍、上限 15s、±20% 随机抖动，避免后端启动瞬间的重连风暴；后端启动通常需要 1–2 秒（传感器 PowerShell 子进程拉起）。
- 不要做的事：不要无限快速重连（如每 100ms）；不要把 `ECONNREFUSED` 当成「协议错误」弹致命对话框。

### 8.2 连接断开（`close` / `error`，含后端崩溃、休眠唤醒、网络栈重置）

- 表现：连接关闭。
- 处理：
  1. 立即把舞台标记为「连接中断，重连中…」，保留最后一帧画面或按 `autoDismissMs` 自然退场（二选一，建议保留画面但置灰）。
  2. 按 §8.1 的退避策略重连。
  3. 重连成功后，后端会**重新**发 `HELLO` + `SETTINGS(snapshot)`；前端必须以新快照为准重置设置与桥接状态。
  4. **断线期间的 `PLAY_SCRIPT` 会丢失**：后端不缓存、不补发剧本（`server/index.ts` 只向当前在线连接广播）。不要假设旧剧本还在；重连后以新到达的剧本为准。注意：这与 dsh 桥接 `FACT_EVENT` 的序号回填（§11.3，只补事实、不补剧本）是两回事，前端不要据此期待剧本补发。
- 后端崩溃与「未启动」对前端是同一种表现：进程退出、端口释放，后端**没有内置自动重启/守护进程**（本仓库不注册任何计划任务或服务），需人工或外部守护重启；前端持续重连即可在后端恢复后自动接上。

### 8.3 端口被其他进程占用 / 后端启动失败

- 后端会在日志打印 `端口 17890 已被占用…` 后退出，不会自动换端口。
- 前端若连 `17890` 成功但收到的不是本协议 `HELLO`（例如连到了别的服务），应判定为「端口被占用/协议不符」，提示用户检查，而不是把对方消息当剧本解析。
- 排查/改端口：后端用 `--port=<n>` 启动，前端连接地址同步改为该端口（建议把端口做成前端可配置项）。

### 8.4 dsh 缺席（`HELLO.dshBridge === "absent"`）

- 这是**正常默认状态，不是错误**：后端独立运行时本来就没有 dsh 桥接。
- 此时剪贴板、前台窗口两个传感器仍在工作，舞台仍会被传感器事实驱动（剪贴板纠结/报错/长文、窗口场景、深夜守护等）。
- UI 建议：在状态栏明确显示「**只有传感器、没有 agent 战况**」的降级标识，并展示 `HELLO.sensors`（如 `clipboard`、`window-activity`）与 `dshBridge` 状态；不要显示「dsh 已连接」之类的误导文案。
- 当 dsh 薄插件接入后，后端会重发 `HELLO` 且 `dshBridge="connected"`，前端更新标识即可；插件断开时会再收到 `absent` 的 `HELLO`。
- 「未验证」：真实 dsh 内插件加载与 agent 战况链路尚未实机验证（插件尚未安装进 dsh，见 §10.6）；前端只需按协议字段实现状态切换。

### 8.5 收到非法消息 / 前端自己发了非法消息

- 后端不会向前端发送非法消息（出站前经 `isPlayScriptMessage` 等守卫校验）。
- 前端仍应：`try/catch` 解析 JSON；未知 `type` 一律忽略；单条坏消息不得中断连接与渲染。
- 前端发出的非法 `STAGE_EVENT`（缺 `event`、`SETTINGS_CHANGED` 缺完整 `settings` 等）会被后端丢弃（仅后端日志 warn），**没有错误回执**；前端不要依赖「发送成功」以外的确认，关键状态（如设置）以广播回来的 `SETTINGS(changed)` 为准。

### 8.6 后端主动关闭（`close` code 1001，reason `server shutdown`）

- 收到该 close 表示后端正在优雅退出，按 §8.2 处理即可；不要把它当成异常崩溃弹错误框，可在状态条提示「后端已退出，等待重连」。

---

## 9. 一键清场 `PANIC_CLEAR` 与全局快捷键

### 9.1 后端行为（`director.ts` + `cooldown.ts`，已实测）

- `PANIC_CLEAR` 是**前端 → 后端的单向事件**：后端不会下发该消息，也没有清场完成回执。
- 前端发送 `{ "type": "STAGE_EVENT", "event": "PANIC_CLEAR" }`（无需任何字段）。
- 后端进入 **60 分钟免打扰（DND，`cooldown.ts` 的 `DEFAULT_COOLDOWN.dndMs = 60 * 60_000`）**：
  - 期间所有**自动事实触发**的演出（传感器、dsh 桥接、`--demo`）一律返回 `null` 丢弃，**包括 `hazard="critical"` 的高危红线事实**——DND 判定在 `handleFact` 最前面，优先级最高（测试 `director.test.ts` 用例名：`DND 期间连 critical 红线事实也被拦（DND 优先级最高）`）。
  - 免打扰是**内存态**，不持久化；后端重启后立即复位。
- 后端**不广播任何消息**，也没有「清场完成」回执；前端必须在发送的同时**自行清空舞台**（移除所有角色、气泡、快捷按钮与待播时间轴），并做本地乐观反馈。
- **用户主动交互不被 DND 拦截**（已读 `director.ts` 的 `handleStageEvent` 确认，且实测）：DND 期间点击角色、点快捷按钮、拖拽投喂仍会正常产出剧本。即「一键清场」挡的是自动演出，不挡用户手动操作。

### 9.2 全局快捷键（前端职责，后端不注册热键）

- 后端是纯 Node 进程，**不注册任何全局快捷键**（全仓检索无 `globalShortcut` / `RegisterHotKey` 等代码）。全局热键由 Tauri 前端用其全局快捷键能力注册。
- **不要使用 `Alt+Esc`**：它是 Windows 自带的窗口切换快捷键，全局注册会与系统行为冲突、容易被系统占用或失效。
- 推荐组合：**`Ctrl+Alt+Shift+P`**（P = Panic）。前端在全局快捷键回调里：
  1. 立即本地清场（清空舞台）；
  2. 发送 `PANIC_CLEAR`；
  3. 给一个轻量提示（如「已清场，60 分钟内不再自动演出」）。
- 若该组合在目标机器被占用，可备选 `Ctrl+Alt+Shift+X`；前端应在注册失败时降级为窗口内按钮并提示用户，不要假设热键一定注册成功。
- 热键只负责「触发」，真正的免打扰时长与拦截逻辑在后端；前端不要自己计时 60 分钟作为唯一手段（后端重启后状态会丢，以后端为准）。

---

## 10. 已知口径与边界（如实说明，不要美化）

### 10.1 模式 E（peek 预览）的行为

- 触发事实：`CLIPBOARD_ERROR_STACK`、`CLIPBOARD_LONG_CONTENT`、`APP_UNREAD_CHANGED`（`director.ts` 的 `planFact` 中这三类在子代理判定之前路由到 peek）。
- 先出一条**无声 peek 预览**：`cast` 只有当前常驻角色（默认 `deepseek`），`timeline` 仅 1 拍 `action="peek"`、`durationMs=1500`、**无 `bubble`**，`mode="solo_probe"`，`autoDismissMs=5500`（实测）。peek 剧本同样可能带 `quickActions`（如错误堆栈带 `dsh_diagnose`、长文本带 `summarize_3`）。
- 用户点击该 peek 剧本中的角色（`ACTOR_CLICKED` 带 `scriptId`）或点击其快捷按钮（`ACTION_CLICKED` 带 `scriptId`）后，后端才展开为完整 cast + 气泡的正式剧本；peek 暂存记录一次性删除。
- 高危（`critical`）事实**不走 peek**，直接走红线完整剧本（`director.ts` 中 critical 判定先于 peek 路由）。

### 10.2 高危剧本绕过主动冷却，但仍受免打扰拦截

- 主动冷却（group 90 分钟、probe 全局 20 分钟/同类 45 分钟）在 `handleFact` 中对 `critical` 事实豁免（条件为 `plan.gate && !critical`），即高危红线不被主动冷却挡住。
- 但 DND 免打扰在更前面统一判定，**critical 也会被 DND 丢弃**（见 §9.1）。

### 10.3 冷却数值与档位（`cooldown.ts`，照方案 8.2 实现）

- 圆桌 `group_debate`：`DEFAULT_COOLDOWN.groupDebateMs = 90 * 60_000`（90 分钟）。
- 单人试探 `solo_probe`：全局 `DEFAULT_COOLDOWN.probeGlobalMs = 20 * 60_000`（20 分钟）；同类事实 `DEFAULT_COOLDOWN.probeSameKindMs = 45 * 60_000`（45 分钟）。
- 免打扰：`DEFAULT_COOLDOWN.dndMs = 60 * 60_000`（60 分钟）。
- `chatterLevel` 倍率只作用于**主动冷却**：`quiet` ×2、`balanced` ×1、`lively` ×0.5（`cooldown.ts` 的 `CHATTER_MULTIPLIER`）；不作用于 DND，也不作用于被动编排。
- 被动编排（`solo_idle`、`duo_silent`、`subagent_huddle`）不查主动冷却，但有各自的短去重（如 huddle 60 秒）。
- 冷却状态为进程内存态，重启复位；`--demo` 与测试使用可注入时钟。

### 10.4 `subagent_huddle` 的触发条件

- 判定位置：`director.ts` 的 `planFact`，条件是事实字段 `fields.agentRole === "subagent"`（不区分 `source` 是 `dsh` 还是 `demo`，实测两种来源都进 huddle）。
- **优先级注意**：该判定排在以下分支**之后**——`WINDOW_SCENE_CHANGED`、`LATE_NIGHT_ACTIVE`、`CLIPBOARD_DECISION_DILEMMA`、`CLIPBOARD_ERROR_STACK`、`CLIPBOARD_LONG_CONTENT`、`APP_UNREAD_CHANGED`。也就是说，这些 kind 的事实即使带 `agentRole="subagent"`，也先走对应分支；其余 kind（含 `CLUE_OR_ERROR`、`TASK_STARTED`、`RETRY_PIVOT`、`TASK_COMPLETED`）只要带 subagent 角色就进 huddle。
- huddle 固定 cast：`["claude","gemini","gpt","deepseek"]`（4 人），被动编排，去重 key 为 `${source}:huddle:${agentName ?? ""}:${kind}`，60 秒内相同事实不重复演出（实测）。

### 10.5 深夜守护时间窗

- 本地时间 **01:00（含）至 06:00（不含）**（`window-activity.ts` 内联判定：`hour >= NIGHT_START_HOUR(1) && hour < NIGHT_END_HOUR(6)`，无独立函数名）。
- 且距上次键鼠输入不超过 60 秒（`ACTIVE_IDLE_MS = 60_000`）才产出 `LATE_NIGHT_ACTIVE` 事实。
- 同一连续深夜在线状态下每 30 分钟最多重复一次（`LATE_NIGHT_REPEAT_MS = 30 * 60_000`）；检测到离开活跃状态后复位。
- 窗口传感器每 2 秒轮询一次前台窗口（进程名、窗口标题、是否全屏、空闲毫秒数）；剪贴板传感器每 800ms 轮询一次（常驻 PowerShell 子进程 `Get-Clipboard -Raw`，SHA-256 哈希去重，文本长度 >15 字符才进入分类，`<=15` 直接忽略）。
- 窗口场景的额外导演口径（`director.ts`）：`WINDOW_SCENE_CHANGED` 事实中 `idleMinutes >= 45` 时不换班，而是产出 `claude + deepseek` 双人无声陪伴 `duo_silent`（被动编排，60 秒去重）；`writing`/`coding` 场景的常驻角色为 `claude`，其余场景为 `deepseek`，常驻未变时不产出剧本。

### 10.6 dsh 薄插件已实机安装，agent 战况链路已验证

- `packages/dsh-plugin-stage` 已在 2026-12-11 装进本机 dsh profile（`plugin_manager install_bundle`，本地目录链接安装），
  插件行 `dsh-stage-bridge` 状态 `fiberPhase=active`。
- 「dsh 真实事件 → 插件映射 → `FACT_EVENT` → 后端导演 → `PLAY_SCRIPT`」这条链路**已实机验证**：
  跑一次真实子代理任务，后端收到 `TASK_STARTED` + `TASK_COMPLETED` 两条事实（`facts.jsonl` 落盘、
  `agentRole=subagent`、`agentName` 正确关联），前端收到 `subagent_huddle` 剧本（4 人 cast / 4 拍）。
  这也顺带验证了 `ctx.on(..., { global: true })` 能让外部 profile 插件收到被 dsh-scope 过滤的事件。
- **仍未覆盖**：`critical` 高危判定（额度耗尽 / 删除审批 / 构建崩溃）只在假事件上验证过，
  未在真实 dsh 流量上校准；`retry` 与审批类事件的真实投递未逐一走过。
- 插件侧重连策略：连接失败 500ms 起步、指数退避到 15s 上限、±20% 抖动；后端未启动不影响 dsh 本身
  （插件异常全部吞掉，不抛回 dsh 事件总线）。
- ⚠️ 安装会把仓库绝对路径以 `link:` 形式写进 profile，**换机器/换仓库位置后要重装**，见 `docs/DSH-PLUGIN.md` §5。

### 10.7 隐私与行为边界（与 README 声明一致，前端实现时不要越界）

- 后端会**正常读取系统剪贴板内容与前台窗口标题/进程名，不做敏感信息过滤**；剪贴板默认开启，可通过 `clipboardWatch` 关闭。
- **不做任何自动备份**：业务写盘只有两处——`settings.json`（设置，临时文件 + 原子 rename，见 `settings.ts`）与桥接事实日志 `facts.jsonl`（见下条）；传感器侧没有任何备份/复制/落盘逻辑（`sensors.test.ts` 还专门断言传感器代码不得出现备份类 API）。
- **桥接事实日志 `facts.jsonl`（第二轮新增，默认开启）**：后端把**经桥接连接收到、通过校验并完成去重**的 `FACT_EVENT` 以 append-only JSONL 写入 `%APPDATA%\dsh-desktop-stage\facts.jsonl`（非 Windows 兜底 `~/.dsh-desktop-stage/facts.jsonl`），每条记录是 `FactEvent` 本体加 `seq` / `bridgeSessionId` 两个去重字段，**保留最近 500 条**（超出原子裁剪重写）。它只用于后端重启后恢复「每个桥接会话已收到的最大 seq」，从而给重连插件回 `BRIDGE_RESUME`（§11.3）。**隐私边界**：文件只含采集端白名单字段（文件名、行号、错误类型、摘要、测试数等 `FactEvent.fields`），**不含任何对话内容、提示词、工具参数原文、凭据或原始 WS 报文**；`FactEvent.fields.message` 是采集端允许转发的截断错误文本，不是对话内容。可用 `--fact-log=<path>` 改路径、`--no-fact-log`（或 `STAGE_NO_FACT_LOG=1`）完全关闭；关闭后不创建/不读写该文件，`HELLO.capabilities.features.factLog=false`。写盘失败只记 error 日志，不影响 WebSocket 主流程。
- **不注入、不 Hook 任何第三方客户端**（含 dsh、微信）的内存或数据库；`app-watcher.ts` 是占位模块，微信未读哨兵本期不实现。
- 全屏退让只承诺「**检测到全屏窗口**（Win32 `GetForegroundWindow` + `GetWindowRect` 判定，或会议类进程名/标题）即产出 `meeting_or_fullscreen` 场景事实」；真正的窗口隐藏由前端完成。**不承诺、也没有实现共享屏幕（screen share）检测**（全仓无相关 API/关键词）。
- 全部网络通信仅在 `127.0.0.1` 回环，后端不主动访问外网。

---

## 11. 附录：桥接消息（前端不发、不收，仅备查）

以下三类消息只在 dsh 薄插件与后端之间流动，后端不会转发给前端；前端若在连接上收到它们属于异常情况，按 §5.4 忽略即可。

### 11.1 `BRIDGE_HELLO`（插件 → 后端）

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| `type` | `"BRIDGE_HELLO"` | 是 | 固定字符串 |
| `protocolVersion` | `1` | 是 | 协议版本 |
| `bridgeSessionId` | `string`（非空） | 是 | 插件本次运行的会话 id（插件启动时新生成，跨重连不变；插件重启后换新值）。后端按 `(bridgeSessionId, seq)` 去重 |
| `lastSeq` | `number`（整数 ≥0） | 是 | 插件本次会话已发出的最大 `seq`，没有则为 `0`。仅用于后端日志排查，**不决定** `fromSeq`（`fromSeq` 以后端实际收到并落盘的最大 seq 为准） |
| `dshVersion` | `string` | 否 | dsh 版本（插件尽力读取，可能缺省） |
| `pluginVersion` | `string` | 否 | 插件版本（`packages/dsh-plugin-stage/src/util.ts` 的 `PLUGIN_VERSION` 常量，当前硬编码 `0.1.0`） |

后端收到后：① 把该连接标记为桥接连接；② 登记会话并**立刻向该连接回一条 `BRIDGE_RESUME`**（见 §11.3）；③ `dshBridge` 置为 `connected` 并向前端重发 `HELLO`。重复握手不重复触发前端状态变更，但每次都会回 `BRIDGE_RESUME`。

### 11.2 `FACT_EVENT`（插件 → 后端）

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| `type` | `"FACT_EVENT"` | 是 | 固定字符串 |
| `seq` | `number`（整数 ≥1） | 是 | 插件会话内单调递增序号，从 1 开始、进程内不清零；重放旧事实时复用旧 seq，不消耗新序号 |
| `bridgeSessionId` | `string`（非空） | 是 | 与 `BRIDGE_HELLO.bridgeSessionId` 相同 |
| `fact` | `FactEvent` | 是 | 事实对象，字段见 `packages/protocol/src/facts.ts`：`id`、`ts`、`source`（`"dsh"` / `"clipboard"` / `"window"` / `"app-watcher"`（保留值，本期不产出）/ `"user"` / `"demo"`）、`kind`（`FactKind` 枚举，共 11 种）、`hazard`（`"none"`/`"elevated"`/`"critical"`）、`summary`、`fields`（按 kind 不同） |

后端处理顺序（`bridge/index.ts` 的 `ingestMessage`）：

1. 守卫校验（`isFactEventMessage` + `isFactEvent`），非法消息记 warn 丢弃，不投递、不落盘；
2. **去重**：`(bridgeSessionId, seq)` 已收到过 → 丢弃并记 debug（重复不重复进总线、不重复落盘）；
3. **跳号容忍**：`seq > lastSeq + 1` 时仍接受，把该会话最大 seq 更新为最大值，只记一条 warn（允许插件缓冲重放时跳号）；乱序补洞（较小 seq 晚到）也接受，不回退最大 seq；
4. 写入事实日志（§11.4）；
5. 写入进程内总线，由导演消费。

桥接连接本身不收 `PLAY_SCRIPT` / `SETTINGS(changed)` 等前端广播。

### 11.3 `BRIDGE_RESUME`（后端 → 插件）

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| `type` | `"BRIDGE_RESUME"` | 是 | 固定字符串 |
| `bridgeSessionId` | `string` | 是 | 与本次 `BRIDGE_HELLO` 相同的会话 id |
| `fromSeq` | `number`（≥0） | 是 | 后端已收到的该会话最大 seq；插件应重放环形缓冲中 `seq > fromSeq` 的事实 |

`fromSeq` 计算口径（`bridge/index.ts` 的 `registerHello` + `fact-log.ts`）：

- 取该 `bridgeSessionId` 在**后端内存**与**事实日志**中已收到的最大 seq 的较大值；
- 后端重启后内存清空，从 `facts.jsonl` 恢复该会话的历史 seq 集合与最大值；
- `bridgeSessionId` 与历史不匹配（典型：插件重启换了新会话 id）时 `fromSeq = 0`；
- 插件自报的 `BRIDGE_HELLO.lastSeq` 不参与计算（仅记日志），避免插件侧计数异常抬高/压低回填点。

插件侧约定（由 dsh 薄插件实现，见 `docs/DSH-PLUGIN.md`）：收到 `BRIDGE_RESUME` 前不重放、不发送新事实（只发 `BRIDGE_HELLO`）；收到后按 seq 升序重放缓冲中 `seq > fromSeq` 的事实，重放复用旧 seq；后端去重是第二道保险。

### 11.4 事实日志 `facts.jsonl`（回填的持久化基础）

- 路径与开关见 §1.3 与 §10.7；默认开启、保留最近 500 条、append-only 写入（超限时原子裁剪重写为最近 500 条）。
- 每行是一条 `FactEvent` 扁平记录并附带 `seq` / `bridgeSessionId`（即 `{ ...fact, seq, bridgeSessionId }`），可直接 `JSON.parse`；损坏行（非法 JSON / 缺 seq / 缺 session / 非法 FactEvent）启动恢复时跳过并记 warn，不影响其余记录。
- 写盘失败只记 error 日志，不抛异常、不影响事实进总线。
- 日志只服务于「断线/重启回填」，**不做审计台账**：不记录谁在何时连接、不记录原始报文、不记录对话内容。

---

## 12. 本文档的实测与未验证清单

**2026-12-11 本机实测（Windows + Node v22.23.2，仓库 `dist/` 产物）：**

> 第二轮（能力位 / 事实日志 / 桥接回填 / 打断语义）复跑时间为 2026-12-11 19:24（UTC+8）；第一轮记录保留在第 3–5 条。

1. 后端包 `npx vitest run packages/stage-backend`：**10 个测试文件、136 个用例全部通过**（cooldown 8 / settings 8 / script-writer 24 / director 23 / sensors 21 / server 11 / e2e-fake-events 7 / fact-log 13 / bridge-resume 11 / interrupt-semantics 10）。全仓 `npx vitest run` 同期快照为 **25 个文件、310 个用例全绿**（含并行开发中的 `dsh-plugin-stage`、`stage-overlay` 包；该两包仍在变动，数字以实跑时为准）。
2. `npx tsc -b packages/protocol packages/stage-backend`：退出码 0；另跑 `npx tsc -b packages/protocol packages/stage-backend packages/dsh-plugin-stage` 亦为退出码 0。
3. （第一轮记录）真实后端 + 真实 `ws` 客户端连 `127.0.0.1:17890`：收到 `HELLO`（`dshBridge="absent"`、`sensors=["clipboard","window-activity"]`）→ `SETTINGS(snapshot)`（5 字段默认值）→ `SETTINGS_CHANGED` 后收到 `SETTINGS(changed)` 且设置文件原子落盘；停止后端后无残留 node/PowerShell 子进程，端口仅剩 `TimeWait`。
4. （第一轮记录）用 `dist` 直接驱动 `director` 验证剧本形状：critical demo 事实为 `solo_probe` + 6 人 cast + `priority=high` + 无 `isBluff`；peek 为 1 拍无声预览且点击 `scriptId` 可展开；`group_debate` 为 8 拍 13600ms；`PANIC_CLEAR` 后 critical 事实被丢弃但 DND 中用户点击仍出剧本；subagent 事实进 `subagent_huddle`（4 人）；拖拽投喂、`start_roundtable`、`ack`、未知 `actionId` 的行为均与本文一致。
5. （第一轮记录）传感器真实读取剪贴板与前台窗口：据任务书记录的本机实测（2026-12-11），剪贴板与前台窗口均能真实读取；本机锁屏时剪贴板被系统拒绝，传感器不崩溃、降级为无事实。第二轮复跑时后端日志确认两个传感器正常启动（各拉起一个 `powershell.exe` 子进程），但未重新验证锁屏拒绝场景。
6. **第二轮真实 dist 冒烟（2026-12-11 19:19–19:24，临时 `--settings`/`--fact-log` 均在 `%TEMP%`，未写真实 `%APPDATA%`）**，用仓库 `node_modules/ws` 连真实进程：
   - 前端首条 `HELLO`：`protocolVersion=1`、`dshBridge="absent"`、`sensors=["clipboard","window-activity"]`；`capabilities` 五个字段齐全，`stageModes/actors/quickActionIds/actions(24)` 与协议常量逐项一致，`features={eventBackfill:true,interruptibleBeats:true,factLog:true}`。
   - 桥接连接发 `BRIDGE_HELLO{bridgeSessionId:"smoke-sess-1",lastSeq:0}` 后收到 `BRIDGE_RESUME{fromSeq:0}`；前端随后收到重发的 `HELLO` 且 `dshBridge="connected"`。
   - 发 critical `FACT_EVENT seq=1`：前端收到导演产出的 `PLAY_SCRIPT`，报文含 `"interruptible":false` 与 `"preempt":"replace"`；`facts.jsonl` 落盘 1 行扁平记录（`id/fields` 在顶层，附 `seq/bridgeSessionId`）。重复 `(session,seq=1)` 不追加（仍 1 行）；跳号 `seq=3` 被容忍并落盘，最终序号 `[1,3]`。
   - 隔离：前端连接全程未收到任何 `FACT_EVENT/BRIDGE_RESUME/BRIDGE_HELLO`；桥接连接未收到 `PLAY_SCRIPT` 广播。
   - 重启恢复：用同一 `facts-clean.jsonl` 重启进程，启动日志 `事实日志已加载 records=2 sessions=1`；同会话 `smoke-sess-1` 再握手回 `fromSeq=3`，异会话 `smoke-sess-other` 回 `fromSeq=0`。
   - `--no-fact-log` 实例（端口 17891，同时 `--no-clipboard --no-window`）：`HELLO.capabilities.features.factLog=false`、`sensors=[]`，桥接仍可用且 `BRIDGE_RESUME fromSeq=0`，真实 `%APPDATA%\dsh-desktop-stage` 目录全程未创建。
   - 停止与子进程核查：每个实例均用 `taskkill /PID <pid> /T /F` 树杀（精确锁定本次启动的 PID，未触碰其它 node/ pwsh 进程）；树杀后 `Get-CimInstance Win32_Process` 按 `ParentProcessId` 核查无子进程残留、端口释放、全仓命令行匹配 `stage-backend/dist/index.js` 的 node 进程为 0、`powershell.exe`（5.1）进程数为 0。
7. **Windows 信号停止的实测限制（如实记录）**：在本无人值守、无交互控制台的启动方式下，分别用独立 node 进程 `process.kill(pid,'SIGINT')` 与 Node 父子 `child.kill('SIGINT')` 做探针，子进程均被终止但 **JS 的 `process.on('SIGINT')` 处理器未执行**（探针只写 `STARTED`、无 `GOT_SIGINT`；后端日志也没有「收到 SIGINT，开始优雅退出」行）。即跨进程 SIGINT 在该环境等价于强杀，后端 `cleanup()`（停传感器并杀 `powershell.exe`、`server.stop()` 发 close 1001）的进程级接线**未在真实进程上被信号触发验证**；本轮靠 `taskkill /T /F` 保证进程树与传感器子进程被一并回收。`cleanup()` 内部的 `sensor.stop()` / `server.stop()` 逻辑由后端单测覆盖，但 `process.on('SIGINT'/'SIGTERM') → cleanup → process.exit(0)` 这条接线没有自动化测试，需在有交互控制台（人工 Ctrl+C）或可注入控制台控制事件的环境再验。

**未验证（代码可推出但未实机跑通）：**

- dsh 真实安装环境下的插件加载、Cordis 事件订阅与 agent 战况端到端链路（插件未安装进 dsh）。
- 完整 Tauri 舞台尚未开发，本文所有前端渲染/重连/热键/托盘行为均为对接约定与建议，未经过真实前端验证；`packages/stage-overlay` 目前只有前端骨架、角色加载器、窗口层骨架与角色 PNG 素材（6 张定稿待机帧 + 并行开发新增的动作帧，数量以 `actors.manifest.json` 为准），没有可运行的完整舞台。
- 多前端实例同时连接时的广播时序只经过后端单测覆盖，未做多机/多窗口实机验证（本机回环单进程）。
- 后端进程级 SIGINT/SIGTERM 优雅退出接线在无人值守 Windows 下未做端到端信号实测（见第 7 条）。
