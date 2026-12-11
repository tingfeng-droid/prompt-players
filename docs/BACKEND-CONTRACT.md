# 后端内部契约（BACKEND-CONTRACT）

> 本文件是**冻结的接口约定**。三个并行子代理各自实现一块，任何一方都不得改动本文件、
> 不得改动 `packages/protocol/**`、不得改动别人的文件。签名以各 stub 文件里的
> TypeScript 声明为准（stub 里 `throw new Error('TODO...')` 的函数体由对应子代理整体替换）。

## 0. 仓库

- 仓库根：`C:\zgl\2agent\dsh-desktop-stage`（已 `npm install`，`node_modules` 可直接用）
- 包：
  - `packages/protocol`（**已完成，禁止修改**）—— 前后端共享协议
  - `packages/stage-backend`（本次实现）—— 独立后端进程
  - `packages/dsh-plugin-stage`（第二轮）—— dsh 内的极薄转发插件源码
- 构建：`npx tsc -b packages/protocol packages/stage-backend`
- 测试：`npx vitest run`（根目录 `vitest.config.ts` 已把 `@dsh-stage/protocol` 别名到源码，测试不需要先 build）
- 运行环境：Windows / PowerShell 7.6.4 / Node 22。**Bash 不可用**，用 PowerShell 工具。

## 1. 文件所有权（互斥，合并后无遗漏）

| 归属 | 文件（相对 `packages/stage-backend/`） |
|---|---|
| 已完成（禁止改） | `src/util.ts` `src/logger.ts` `src/bus.ts` `src/config.ts` |
| 子代理 A（导演引擎与剧本） | `src/cooldown.ts` `src/director.ts` `src/script-writer/**` `test/cooldown.test.ts` `test/director.test.ts` `test/script-writer.test.ts` `test/fixtures/**` |
| 子代理 B（传输层与入口） | `src/server/**` `src/settings.ts` `src/bridge/**` `src/demo/**` `src/index.ts` `test/settings.test.ts` `test/server.test.ts` `test/e2e-fake-events.test.ts` |
| 子代理 C（传感器） | `src/sensors/**` `test/sensors.test.ts` `test/fixtures/sensors/**` |
| 第二轮 | `packages/dsh-plugin-stage/**` `README.md` `SPEC.md` `docs/PROTOCOL.md` |

## 2. 协议（`@dsh-stage/protocol`，已完成）

- `types.ts`：方案 7.1 原样 + `StageSettings.clipboardWatch`（唯一新增字段）。
- `facts.ts`：`FactEvent`（真实情报底座）与 `HazardLevel`。
- `actions.ts`：动作标识词表 `ACTOR_ACTIONS` / `KNOWN_ACTIONS`、默认站位 `DEFAULT_SLOT_OF`、
  快捷按钮 `QUICK_ACTION_IDS` / `QUICK_ACTION_LABELS`。
- `additions.ts`：增量消息 `HELLO` / `SETTINGS`（后端→前端）与 `BRIDGE_HELLO` / `FACT_EVENT`（dsh 薄插件→后端）。
- `guards.ts`：全部运行时校验（`isPlayScriptMessage` / `isStageEventMessage` / `isStageSettings` /
  `isFactEvent` / `isFactEventMessage` / `isBridgeHelloMessage` / `parseWireMessage`）。
- `schema/protocol.v1.schema.json`：JSON Schema 文档版。

**对方案 7.1 的偏离清单（仅此三项，均为纯增量）**
1. `StageSettings.clipboardWatch: boolean`（默认 true，用户已确认）。
2. 新增后端→前端消息 `HELLO` 与 `SETTINGS`；前端遇到不认识的 `type` 一律忽略。
3. 新增桥接消息 `BRIDGE_HELLO` / `FACT_EVENT`（dsh 薄插件 → 后端），后端**绝不**转发给前端。

## 3. 数据管道（唯一路径）

```
传感器 / dsh 桥接 / demo 注入
        │ bus.emitFact(fact)
        ▼
   index.ts 订阅 bus.onFact → director.handleFact(fact) → 有剧本则 bus.emitScript(script)
        │                                              └ 无剧本（冷却/免打扰/不值得演）→ 丢弃
        ▼
   server 订阅 bus.onScript → 广播 PLAY_SCRIPT 给前端连接

前端 STAGE_EVENT → server → director.handleStageEvent(msg) → 有剧本则 bus.emitScript(script)
前端 SETTINGS_CHANGED → server → settings.set() → bus.emitSettings(s,'changed') → server 广播 SETTINGS
```

- 导演引擎**只返回**剧本，不自己发 bus；`bus.emitScript` 由调用方负责。
- 事实只有一条管道：任何模块都不得绕过 bus 直接调 `director.handleFact`（测试里直接调 director 是允许的）。
- bus 的任何订阅者抛异常都已被 `bus.ts` 吞掉并记日志；各模块仍需自己保证不抛。

## 4. 模块签名

签名以 stub 为准，此处只列要点：

- `cooldown.ts`：`createCooldownGate(config?, chatterLevel?)` → `CooldownGate`
  （`check` / `commit` / `startDnd` / `isDnd` / `snapshot` / `reset`）。
- `director.ts`：`createDirector({ bus, log, clock?, idGen? })` → `Director`
  （`handleFact` / `handleStageEvent` / `applySettings` / `getSettings` / `snapshot` / `reset`）。
- `script-writer/index.ts`：`createTemplateScriptWriter()` → `ScriptWriter`；
  `createLlmScriptWriter(options)` **本期必须抛错**（只留接口）。
- `sensors/index.ts`：`Sensor` / `SensorContext` / `createClipboardSensor` /
  `createWindowActivitySensor` / `createAppWatcherSensor`（本期占位，不产出事实）/ `createSensors`。
- `settings.ts`：`createSettingsStore({ file?, log })` → `SettingsStore`。
- `bridge/index.ts`：`createBridgeIngest({ bus, log })` → `BridgeIngest`（`ingest` / `setConnected` / `isConnected` / `info`）。
- `server/index.ts`：`createStageServer(deps)` → `StageServer`（`start` / `stop` / `port` / `frontendClientCount` / `broadcastToFrontend`）。
- `demo/inject.ts`：`createDemoInjector({ bus, log, clock?, intervalMs? })` → `DemoInjector`。

## 5. 行为规则（写死的口径）

### 5.1 冷却与免打扰（方案 8.2，数值照实现）
- `group_debate`：**每 90 分钟最多主动 1 次**。
- `solo_probe` / 外部软件提醒（`APP_UNREAD_CHANGED`）：**全局冷却 20 分钟，同类事件 45 分钟**。
- 用户主动交互（`ACTOR_CLICKED` / `ACTION_CLICKED` / `TEXT_DROPPED` / `SCRIPT_DISMISSED`）：**不受冷却限制**。
- `PANIC_CLEAR`：立即进入 **60 分钟免打扰**（返回 null，不产出剧本）。
- 主动搭话频率倍率（方案未给数值，由后端定义）：`quiet ×2`、`balanced ×1`、`lively ×0.5`，作用于上面所有冷却时长。
- `duo_silent` / `subagent_huddle` / `solo_idle` 属于被动编排，不受上述主动冷却限制，但**不得**因此刷屏：
  同一事实来源的同类事实 60 秒内去重（避免传感器抖动导致重复演出）。

### 5.2 高危禁演红线（方案 5.4，必须实现 + 有测试）
- `fact.hazard === 'critical'` 时：`bluffAllowed = false`，**grok 不得造谣**（不得出现 `isBluff: true` 的拍子）；
  claude 出 `pray_shield`；gpt 用 `clipboard_calm` 高亮播报真实信息；`priority: 'high'`。
- 触发条件（由采集端打标，导演不得自行猜测）：真实删除权限确认、API 额度耗尽、真实构建崩溃。
- 剪贴板里粘的报错堆栈**不是**高危（`hazard: 'elevated'`），grok 可以吓唬。

### 5.3 选角与站位
- 站位一律用 `DEFAULT_SLOT_OF`（1=claude，2=deepseek，3=gpt，4=gemini，5=qwen，6=grok）。
- 模式 A `solo_idle`：`window` 事实 `scene` 为 `writing` / `coding` → 常驻 claude；其余 → 常驻 deepseek。
  换班用一个短剧本（claude `highfive` + deepseek `wave_bye`）。
- 模式 B `duo_silent`：零气泡（`bubble` 必须缺省），`priority: 'low'`。
- 模式 C `subagent_huddle`：dsh 事实 `agentRole === 'subagent'` 时，主角色 + gemini + gpt + deepseek 围观。
- 模式 D `group_debate`：全员 6 人，整场 12–15 秒（时间轴总长落在该区间），演完自动散场。
- 模式 E `solo_probe`：先无声探头（`peek`，无气泡），用户点击后才展开气泡；`TEXT_DROPPED` 走 gemini/deepseek `swallow_gulp`。
- `cast` 必须与 `timeline` 里出现的 actor 一致。

### 5.4 剧本模板（script-writer）
- **本期只做模板版，不调用 LLM**；`createLlmScriptWriter` 调用即抛错。
- 台词里的文件名、行号、数字、未读条数**必须**来自 `fact.fields`；字段缺失时用中性措辞，**严禁编造**。
- grok 说假话是设计意图，保留，**不做任何防骗/打假机制**；不产出 `bluff_smirk` 之类微表情差分，
  只保留 `isBluff` 字段。假话必须挂钩真实模块/软件（半真半假关联原则）。
- 其余 5 位角色 100% 真话，不得出现 `FactEvent` 里没有的文件名/行号/数据。
- 人设口癖：gpt「综上所述…第一/第二」条理化；gemini「极其极其」叠词；claude 先致意再补风险；
  deepseek 扒米饭软萌报警；qwen 折扇拆台 + 大白话；grok 吓唬拱火。
- `action` 只能用 `ACTOR_ACTIONS[actor]` 里的值；`quickActions` 只能用 `QUICK_ACTION_IDS` + `QUICK_ACTION_LABELS`。
- `autoDismissMs` 默认 `DEFAULT_AUTO_DISMISS_MS`（5500）；`group_debate` 用整场时长。
- `settings.silentMotionOnly === true` 时：所有拍子**不带 `bubble`**，但动作照常。
- `contextRef` 一律填 `fact.id`。

### 5.5 传输层
- 只监听 `127.0.0.1`；默认端口 `17890`；端口被占用 → 启动失败并打印明确错误，**不要换端口**。
- 前端连上立刻收 `HELLO` + `SETTINGS(reason='snapshot')`。
- `FACT_EVENT` 只接受**先发过 `BRIDGE_HELLO`** 的连接；前端连接发来的 `FACT_EVENT` 一律丢弃并记 warn。
- 非法 JSON / 未知 type / 校验失败 → 记日志后丢弃，**进程绝不崩溃**。
- 桥接消息（`BRIDGE_HELLO` / `FACT_EVENT`）绝不广播给前端。
- dsh 桥接状态变化时，向前端重发 `HELLO`（`dshBridge` 字段更新）。
- 无 dsh 时后端必须能独立启动并正常工作（`dshBridge: 'absent'`）。
- 心跳 15s；`stop()` 要关掉所有 socket 与定时器，不留孤儿。

### 5.6 传感器
- 剪贴板：800ms 轮询文本哈希，变更且长度 > 15 字符才分类（本地正则，不调模型）；
  `getSettings().clipboardWatch === false` 时**不读取、不产出**。
- 窗口：每 2 秒读前台进程名与窗口标题，映射 5 种 scene；`meeting_or_fullscreen` 只产出事实，隐藏动作由前端做。
- 深夜守护只产出 `LATE_NIGHT_ACTIVE` 事实，**不做任何自动备份**（用户已删除该功能）。
- app-watcher：本期不实现，`start()` 不抛错、不产出事实。
- 不注入/不 Hook 第三方客户端内存与数据库；不读微信本地库。
- 允许用常驻 PowerShell 子进程做 Win32 读取；**禁止**引入需要编译的原生 npm 依赖。
- 传感器启动失败 → 记日志、降级为缺席，进程继续跑。

## 6. 禁区（所有子代理共同遵守）

- 严禁触碰 dsh 进程与安装目录（`%LOCALAPPDATA%\Programs\DeepSeek Harness`）。
- 严禁注册 / 修改 / 删除任何计划任务（尤其 `Restart-Dsh-Unattended`）。
- 严禁读写 `DoubaoWork` 相关目录；设置文件只写 `%APPDATA%/dsh-desktop-stage/`。
- 不写 Tauri / 前端代码，不生成任何美术资源。
- 不做需要 UAC 弹窗、鼠标点击或人工确认的操作；需要提权的事一律不做，改为在报告里说明。
- 不新增运行时依赖（`ws` 已有）；确需新增 devDependency 时先在报告里说明理由。

## 7. 交付要求（每个子代理）

- 只改自己名下的文件；改完自己跑一遍类型检查与自己的测试。
- 测试用假时钟（`clock` 注入），**不允许**靠真实等待 90 分钟来验证冷却。
- 报告里必须写：改了哪些文件、怎么验证的（实际命令与输出）、哪些没把握 / 未验证。
