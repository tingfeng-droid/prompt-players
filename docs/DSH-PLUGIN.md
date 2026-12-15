# dsh 侧极薄转发插件 `@dsh-stage/dsh-plugin-stage`

> 包目录：`packages/dsh-plugin-stage/`
> 作用：在 **dsh（DeepSeek Harness）进程内**订阅主/子代理里程碑事件，转成协议 `FactEvent`，
> 通过本地 WebSocket（`ws://127.0.0.1:17890`）发给 `packages/stage-backend`。
>
> 边界（严格遵守）：
> - 只做事件转发，**不调用任何 LLM、不产生 Token**；
> - 不修改 dsh 安装目录、不启动/结束 dsh、**不把本插件安装进 dsh**（本文只写安装步骤，不代执行）；
> - 后端没启动 / 断线 / 事件改名 / 载荷缺字段时，插件**静默降级、自动重连、绝不抛未捕获异常**，
>   后端退化为「只有传感器、没有 agent 战况」；
> - `fields` 只填从真实事件里读到的文件名 / 行号 / 数字，读不到就留空，**不编造**；
> - **字段白名单（第二轮冻结）**：出站 `FactEvent.fields` 只允许协议 `FactFields` 中本插件
>   实际使用的 12 个 dsh 里程碑字段（见 §4.1），**不转发**对话内容、提示词、工具参数原文、
>   命令原文、登录凭据、API Key、上游原始错误全文；`summary` 只由结构化字段模板拼装。

---

## 1. 它在系统里的位置

```
dsh Electron 主进程（Cordis 宿主）
  └─ @dsh-stage/dsh-plugin-stage（本插件，极薄）
       ├─ 订阅 Cordis 事件：subagent/start、subagent/end、session/event
       ├─ 映射为 FactEvent（协议 @dsh-stage/protocol，仅 type-only 引用）
       └─ WebSocket 客户端 ──BRIDGE_HELLO / FACT_EVENT(seq)──▶ stage-backend :17890
            ◀── BRIDGE_RESUME{fromSeq}（断线回填，见 §4.2）──
```

- 协议形状：`packages/protocol/src/facts.ts`（`FactEvent` / `FactFields` / `FactKind` / `HazardLevel`）、
  `packages/protocol/src/additions.ts`（`BridgeHelloMessage` / `FactEventMessage`）。
- 后端契约：`packages/stage-backend/src/server/index.ts`（仅 loopback、先 hello 后 fact、15s ping），
  另见 `docs/BACKEND-CONTRACT.md`。
- 插件**运行时不 import `@dsh-stage/protocol`**（全部 `import type`，编译期擦除），
  因此即使 dsh 的 profile 解析不到 monorepo 包，插件也能加载；线上 JSON 与协议逐字段一致。
- 运行时唯一外部依赖是 `ws`（动态 `import('ws')`，失败回退全局 `WebSocket`），
  且 `ws` 与 `@dsh-stage/protocol` 都已在本 workspace 内，**未新增任何依赖**。

---

## 2. 插件入口与订阅方式（含 asar 原文证据）

> 调研对象（只读，未改动、未启动/结束 dsh、未安装插件）：
> `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar`（约 199 MB，21722 个条目）。
> 下文所有 `asar:` 路径均指 **app.asar 内部虚拟路径**，行号为调研时（dsh nightly，应用资源版本
> ProductVersion 0.2.2.0 / FileVersion 0.2.2-rc.5；nightly 通道）提取出的源码行号。nightly 会变，行号可能漂移。
> 调研用的只读解析器与提取子集在仓库外 `<仓库外临时目录>\`（可删，非交付物）。

### 2.1 入口形态：`export function apply(ctx, config)`（原文）

官方插件开发文档与模板一致：

- `asar:dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/host-plugin.md`
  - L3：「A bundle is a package whose `package.json` declares `dsh.bundle.patch`; the YAML patch inserts plugin entries.」
  - L9–18：manifest 示例，含 `"type": "module"`、`"exports"`、`"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`。
  - L22–27：patch 示例：
    ```yaml
    - insert:
        - id: my-plugin
          name: '@local/my-plugin'
          config: {}
    ```
  - L62：「`index.js` exports one of these forms; do not mix them:
    - `export function apply(ctx, config) {}` with optional `export const inject = ['tools']` and `export const Config`.
    - A service class as the default export.」
  - L65：「Register every resource inside `apply` with `ctx.effect` or `ctx.on` and return its cleanup.」
  - L36：「Local directory installation links the checkout instead」（本地目录安装是**链接 checkout**，不是拷贝）。
- 模板原文 `asar:dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/templates/decoration/index.js`
  全文只有一行：`export function apply() {}`（**只有命名导出，没有 default 导出**）。
- 模板 `.../templates/decoration/package.json` 同样是 `"type": "module"` + `dsh.bundle.patch`；
  模板 `.../templates/decoration/cordis.patch.yml` 为 `- insert: - id: my-decoration / name: '@local/my-decoration'`。

**本插件据此实现**：`src/index.ts` 只导出命名 `apply(ctx, config)`（刻意不写 `export default`，与模板一致），
在 `apply` 内 `ctx.on(...)` 订阅、`ctx.effect(...)` 注册清理。

Cordis 加载侧源码（`@deepseek-ai/cordis@4.1.0`，版本见
`asar:dsh/node_modules/@deepseek-ai/cordis/package.json`）：

- `cordis-plugin-loader/src/config/entry.ts:228` `moduleNamespace = await this.parent.tree.import(...)`；
  `:233` `const plugin = this.loader.unwrapExports(moduleNamespace)`；
  `:236` `this.fiber = this.ctx.registry.plugin(plugin, this.options.config, ...)`。
- `cordis-plugin-loader/src/index.ts:209-216` `unwrapExports`：`exports = exports.default ?? exports`，
  再处理 `__esModule` 互操作。
- `cordis-plugin-loader/src/config/tree.ts:194,198` 用标准动态 `import(new URL(...).href)` 加载。
- `cordis/src/registry.ts:8-10` `isApplicable`：`typeof object === 'object' && typeof object.apply === 'function'`；
  `:222-228` `resolve`：函数直接返回，对象取 `plugin.apply`；
  `:316-319` `plugin()` 接受「a function, class, or `{ apply }` object plugin」，否则抛
  `invalid plugin, expect function or object with an "apply" method`。

> 说明：asar 内存在两份 cordis（`dsh/node_modules/@deepseek-ai/cordis` 与顶层 `node_modules/@deepseek-ai/cordis`），
> 本文引用的是 dsh 包依赖树内的 `dsh/node_modules/...` 副本（4.1.0）；顶层副本未逐行 diff。

### 2.2 订阅 API 与作用域：`ctx.on(name, listener, { global: true })`（原文）

- `asar:dsh/node_modules/@deepseek-ai/cordis/src/events.ts:111-116`：
  ```ts
  export interface EventOptions {
    prepend?: boolean
    /** Receive the event regardless of context filter checks. */
    global?: boolean
  }
  ```
- 同文件 `:162-171` `_resolve` 的过滤条件：
  ```ts
  .filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))
  ```
  即 `global: true` 可绕过 context filter。
- 同文件 `:203-206` `emit` 直接 `Reflect.apply(callback, thisArg, args)`，**Cordis 层不捕获监听器异常**
  （注释 `:178` 提到 dsh 自己保留 per-listener 错误枚举，但不能依赖宿主兜底）。
  → 本插件每个 handler 都包了 try/catch（`observer.ts` 的 `safeOn` 包裹层），绝不向事件总线抛。
- 同文件 `:263-270` `register` 用 `this.ctx.fiber.effect(() => { ...; return () => this.unregister(...) })`，
  即 `ctx.on` 返回一个 disposer；本插件把它收进 `disposers`，卸载时统一调用（并做了 once 防护）。
- 作用域过滤实现 `asar:dsh/node_modules/@deepseek-ai/dsh-scope/src/index.ts:170-185`：
  `scopeTarget` 的 filter 中 `:176` `if (tag === undefined) return true`——**没有 scope 标签的根 ctx 默认放行所有事件**；
  有标签时只放行匹配祖先链的监听者。

### 2.3 订阅的确切事件名与载荷（原文）

#### A. 子代理运行级生命周期（最强证据，官方注释明确「plugins and hosts observe」）

`asar:dsh/node_modules/@deepseek-ai/dsh-subagent/src/index.ts:136-167` 声明：

```ts
/**
 * ... Scope-filtered dispatch keys the carrier by the subagent tree root, so a
 * root-scoped listener observes all subagent tree activations. Paired with `subagent/end`.
 * @param info - provider, child identity, and durable direct creator `parentSessionId`.
 */
'subagent/start'(this: Scoped<SubagentRuntime>, info: SubagentRunInfo): void
'subagent/end'(this: Scoped<SubagentRuntime>, info: SubagentRunEndInfo): void
```

- 载荷类型 `dsh-subagent/src/types.ts:95-109` `SubagentRunInfo`：
  `{ runId, provider, parentSessionId, id, local }`——**没有 name/label 字段**。
- `types.ts:115-124` `SubagentRunEndInfo extends SubagentRunInfo`，增加
  `stopReason: SubagentResult['stopReason']` 与可选 `lastAssistantMessage?: readonly ContentBlock[]`。
- `types.ts:241-252` stopReason 联合（merge-extensible）：
  `completed | aborted | error | 'max-tokens' | refusal`。
- 发射点：`dsh-subagent/src/manager.ts:917` `this.host.emitLifecycle('subagent/start', this.runInfo(activation), root)`；
  `:928-936` `runInfo()` 里 `id: activation.childId`；
  `:1108-1112` `emitLifecycle('subagent/end', { ...runInfo, stopReason, lastAssistantMessage? }, root)`。
- 子代理名来源（**关联推断，见 §6**）：`dsh-subagent/src/descriptor.ts:29-39` 声明 `subagent/descriptor`
  会话事件，注释「appended once inside the child's initial turn, before its first request」；
  `:42` `SUBAGENT_DESCRIPTOR_VERSION = 3`；`:44-66` 载荷含 `version/mode/provider` 与可选/必填 `label`。
  该事件追加在**子会话自己的事件流**里，因此其所属 `session.id` 即 childId。

#### B. 主/子会话事件流：`session/event`

`asar:dsh/node_modules/@deepseek-ai/dsh-session/src/index.ts:79`：

```ts
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

- `session` 身份：`dsh-session/src/index.ts:574` `readonly header: SessionHeader`；`:580-582` `get id()` 返回 `header.id`；
  `:123-130` header 校验 `parentSession?: string`、`origin?: 'subagent'`（且只允许 `'subagent'`）。
  → 本插件用 `session.header.origin === 'subagent'` 同步区分主/子会话，并用 `subagent/start` 的 id 集合兜底。
- 事件信封为 `{ type, seq, time, data, ... }`（`dsh-session/src/index.ts:206-234` 校验），业务字段在 `event.data`。
- 用到的 `SessionEventMap`（`dsh-session/src/types.ts`）：
  - `:294` `'turn/start': { turn: number }`
  - `:303` `'turn/end': { turn: number; reason: TurnEndReason }`
  - `:206-235` `TurnEndReasonMap` 七态：`completed` / `aborted` / `blocked` /
    `error: { kind:'error'; error: LlmFailure }` / `'max-tokens'` / `interrupted`（崩溃补记）/ `forked`（fork 种子）。
  - `:369` `'tool/call': { turn, step, callId, name, arguments: string }`（`arguments` 是模型产出的**原始 JSON 字符串**）。
  - `:383-393` `'tool/result': { turn, step, message: ToolResultMessage, error?: { name, code, reason? }, meta? }`，
    且 `error` 仅在 `message.isError === true` 时允许出现。
- 错误结构 `dsh-llm/src/types.ts:48-66` `LlmFailure { message: string; code: string; status?: number;
  providerRetryAfterMs?: number; requestId?: number }`。

#### C. 重试 / 审批 / retry 消息源

- `asar:dsh/node_modules/@deepseek-ai/dsh-llm-retry/src/types.ts:8-28`：持久事件 `llm/retry`，
  载荷 `{ retryId, turn, step, provider, mode, policyKey, retry: number, maxRetries, delayMs, failure: LlmFailure }`
  （另有 `llm/retry-started`，本插件不订阅）。
- `asar:dsh/node_modules/@deepseek-ai/dsh-user-approval/src/types.ts:32`
  `ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`；
  `:44-58` `approval/asked { id, toolName, callId?, reason? }` 与 `approval/decided { id, outcome }`，
  注释明确「`id` pairs it with the `approval/decided` that always follows」。
- `asar:dsh/node_modules/@deepseek-ai/dsh-api-session-controller/src/types.ts:401-402`：
  `'retry-rpc': { kind: 'retry'; rpcId; ... }`——「Empty retry user message with browser prompt correlation」，
  即失败后续跑的空 user 消息，其 `source.kind === 'retry'`。

#### D. 高危判定用到的真实工具参数（原文）

- `dsh-tool-fs/src/apply-patch.ts:27` `name: 'apply_patch'`；`:10` `interface ApplyPatchArgs { input: string }`；
  `:31` `input: { type:'string', required:true, ... }`；`:35` 工具说明原文
  「Use *** Delete File: path to delete.」（补丁里的删除标记是 `*** Delete File: <path>`）。
- `dsh-tool-fs/src/write.ts:74` `name: 'write'`、`:77` `file_path: { ... }`；
  `dsh-tool-fs/src/edit.ts:86` `name: 'edit'`、`:89` `file_path: { ... }`。
- `dsh-tool-str-replace-editor/src/index.ts:435` `name: 'str_replace_editor'`、`:444` `path: { ... }`。
- `dsh-tool-bash/src/index.ts:403` `command: { type: 'string', required: true, description: 'The bash command to execute.' }`；
  `dsh-tool-pwsh/src/index.ts:420` 同名 `command` 参数（描述为 PowerShell command）。
- asar 内**未发现专用 `delete_file` 工具**：删除主要走 shell（`rm`/`Remove-Item`）或 `apply_patch` 的删除标记，
  因此删除判定基于上述真实参数文本，而不是某个不存在的工具名。

---

## 3. 事件 → FactEvent 映射（实现口径）

实现见 `src/observer.ts`，构造见 `src/util.ts`。所有 dsh 载荷先经 `asRecord/asString/asNumber` 收窄，
字段缺失即留空。

| dsh 事件 | 条件 | FactKind | hazard | 填入的 fields（仅真实读到） |
|---|---|---|---|---|
| `subagent/start` | 任意 | `TASK_STARTED` | `none` | `agentRole:'subagent'`；`agentName` 仅在 descriptor 已关联时填，否则省略 |
| `subagent/end` | `stopReason='completed'` | `TASK_COMPLETED` | `none` | `agentRole:'subagent'`、`agentName?` |
| `subagent/end` | `error` | `CLUE_OR_ERROR` | 额度→`critical`，否则 `elevated` | `errorType:'subagent_error'`；`lastAssistantMessage` **仅本地用于额度启发式判定，不转发**（对话内容不出站，见 §4.1） |
| `subagent/end` | `max-tokens` | `CLUE_OR_ERROR` | `elevated` | `errorType:'max-tokens'`（同上，不转发助手文本） |
| `subagent/end` | `aborted` / `refusal` | **跳过** | — | 主动中止/模型拒绝，不属于四类里程碑 |
| `subagent/end` | 未知 stopReason | `CLUE_OR_ERROR` | `elevated`（保守转发） | `errorType:'subagent_<reason>'` |
| `session/event` `turn/start` | **仅主会话**（子会话开工由 `subagent/start` 覆盖，避免重复） | `TASK_STARTED` | `none` | `agentRole:'main'` |
| `turn/end` `completed` | 仅主会话 | `TASK_COMPLETED` | `none` | `agentRole:'main'`；`filesChanged`=本轮观测到的成功文件改动去重路径数（>0 才填） |
| `turn/end` `error` | 仅主会话 | `CLUE_OR_ERROR` | 额度→`critical`，否则 `elevated` | `errorType`=`reason.error.code`（缺省 `turn_error`）、`message?` |
| `turn/end` `max-tokens` / `blocked` | 仅主会话 | `CLUE_OR_ERROR` | `elevated` | `errorType:'max-tokens'` / `'turn_blocked'` |
| `turn/end` `aborted` / `interrupted` / `forked` | 仅主会话 | **跳过** | — | 非里程碑（interrupted/forked 还是崩溃补记/fork 种子，非实时） |
| `tool/call` | 任意 | 不发事实，仅记录 `callId→{name,args,filePath}` | — | 解析 `arguments` JSON；从结构化参数提取 `file_path/path/补丁路径` |
| `tool/result` 成功 | 任意 | 不发事实；主会话的写/改工具计入本轮 `filesChanged` | — | `write/edit/str_replace_editor` 取单路径；`apply_patch` 从补丁解析全部 `*** Add/Update/Delete File:` 路径 |
| `tool/result` 失败 | 主/子会话 | `CLUE_OR_ERROR` | 额度或构建崩溃→`critical`，否则 `elevated` | `errorType`、`message`（`error.reason` + `message.content` 合并截断）、`file?`（仅当 call 记录到路径）、`agentRole` |
| `approval/asked` | 任意 | 不发事实，仅记录待决审批并预判是否删除类 | — | 配对 `callId` 的工具参数 / `reason` |
| `approval/decided` | `outcome='allowed-once'` 且配对 asked 且判定删除类 | `CLUE_OR_ERROR` | **`critical`** | `errorType:'delete_approval_confirmed'`、`file?`、`message?`（审批 reason）、`agentRole` |
| `llm/retry` | 任意 | `RETRY_PIVOT` | 额度→`critical`，否则 `elevated` | `attempt`=`retry` 真实序号、`errorType`=`failure.code`、`message?`、`agentRole` |
| `user/message` | 仅主会话且 `source.kind='retry'` | `RETRY_PIVOT` | `elevated` | `errorType:'continuation_retry'` |
| `subagent/descriptor` | 任意 | 不发事实，仅更新 `sessionId→label` 映射 | — | — |
| 其他 `session/event` 类型 | — | 忽略 | — | 保持极薄，不转发 message/stream 等 |

### 3.1 高危判定规则（**保守启发式，未在真实 dsh 流量上校准**）

全部基于真实字符串，规则在 `src/util.ts`：

1. **API 额度耗尽 → critical**：`LlmFailure.status === 429`，或 `code/message` 命中
   `insufficient_quota / quota exceeded / exceeded your current quota / rate limit exceeded /
   billing / payment required / balance / arrears / 欠费 / 额度 / 余额不足 / 429`。
2. **真实删除权限确认 → critical**：仅当用户对删除类操作点了 `allowed-once`。删除类判定满足其一：
   - 工具名匹配 `delete/remove/unlink/rmdir/destroy/drop/truncate/wipe/rm`（保留给未来/第三方工具）；
   - `bash` 命令匹配 `rm/rmdir/unlink`；`pwsh` 命令匹配 `Remove-Item`、`del/delete`、`rd /s`；
   - `apply_patch` 原始参数含 `*** Delete File:`；
   - 无关联调用时，shell/未知工具上下文的审批 `reason` 含「删除/删掉/移除/delete/remove/unlink」。
3. **真实构建崩溃 → critical**：**同时**满足
   - 工具是 `bash`/`pwsh`，且命令匹配构建命令
     （`tsc / vite build / webpack / rollup / esbuild / rspack / parcel build / gradle / mvn /
     cargo build / make / cmake / dotnet build / go build / npm|pnpm|yarn|bun (run) build`）；
   - 结果文本含强失败标记（`error TS\d+ / Build failed / BUILD FAILED / ERROR in / Compilation failed /
     failed with exit code / error[E\d+] / panicked at / ELIFECYCLE / npm error / failed to compile`）。
   两个条件同时满足才升级，避免把普通命令报错误判成构建崩溃。

其余报错一律 `elevated`；正常开工/完工为 `none`。

### 3.2 刻意不填的字段（防止编造）

- `testsPassed/testsTotal`：dsh 没有统一的测试结果事件，**不填**（即使工具输出里有测试数字也不做不可靠解析）。
- `line`：工具结果里的行号是自由文本（如 `file.ts(10,5): error TS...`），v1 不做结构化解析，**不填**；
  工具报错文本经截断（≤600 字符）与密钥脱敏后保留在 `fields.message`（协议字段，语义为「截断后的报错/线索文本」），
  **不是**上游原始错误全文；子代理 `lastAssistantMessage` 这类助手对话文本一律不进 `fields`（见 §4.1）。
- `module/newApproach/charCount/url/dilemma/...`：本插件没有可靠来源，一律不填。
- `agentName`：仅在 `subagent/descriptor` 关联成功时填，否则省略（`SubagentRunInfo` 本身无 name）。
- `filesChanged`：只统计本轮**真实观测到成功 result** 的写/改工具去重路径数；没有就不填该键（不填 0）。

---

## 4. WebSocket 桥接行为（`src/bridge.ts`）

- 连接地址默认 `ws://127.0.0.1:17890`（与后端写死的 loopback 端口一致，不换端口）；
  可用 `config.url`（patch 的 `config: {}`）或环境变量 `DSH_STAGE_WS_URL` 覆盖。
- 连接建立（`onopen`）后**立即**发 `BRIDGE_HELLO`（形状见 §4.2）；随后每条事实发
  `{ type:'FACT_EVENT', fact, seq, bridgeSessionId }`。
  后端只有收到合法 `BRIDGE_HELLO` 才把该 socket 标记为桥接，未标记连接的 `FACT_EVENT` 会被丢弃并 warn。
- 后端会在连接后推 `HELLO` + `SETTINGS` 快照与 `BRIDGE_RESUME`；插件只消费 `BRIDGE_RESUME`，
  `HELLO`/`SETTINGS`/未知 type 一律显式忽略（不消费、不转发给前端）。
- 传输：优先 `await import('ws')`（workspace 内 8.x）；失败回退 `globalThis.WebSocket`
  （Node 22 / 新版 Electron 自带）。`ws` 的 Buffer 与全局 WebSocket 的 `ArrayBuffer/Blob` 都做了文本归一化。
- 重连：首次 500ms，指数退避到上限 15s，加 ±20% 抖动（最终等待再钳制到 ≤15s）；连接握手 10s 超时保护；
  定时器 `unref()`，不阻止进程退出。
- 所有 `send`/`onopen`/`onclose`/`onerror`/定时器回调均 try/catch；`apply` 最外层还有一道兜底 try/catch，
  任何意外都只写调试日志，不向 dsh 抛出。
- 日志默认**静默**；设环境变量 `DSH_STAGE_DEBUG=1`（或 `config.debug:true`）后输出
  `[dsh-stage-bridge] ...` 调试行（连接/重连/入缓冲/重放/拒绝/异常）。

### 4.1 字段白名单与隐私承诺（第二轮冻结）

出站唯一收口是 `WsBridge.sendFact()` → `sanitizeFactEvent()`（`src/whitelist.ts`），
`buildFact()` 构造时也会先过一次 `sanitizeFactFields()`（双保险）。

**协议 `FactFields` 全集 25 个字段**（与 `packages/protocol/schema/protocol.v1.schema.json`
的 `FactEvent.fields.properties` 键集合一致，测试 `test/whitelist.test.ts` 读 schema 交叉校验防漂移）：

```
module, file, line, errorType, message, filesChanged, testsPassed, testsTotal, attempt,
newApproach, agentRole, agentName, charCount, url, dilemma, appName, windowTitle, scene,
unreadCount, localHour, idleMinutes, actor, actionId, droppedText, userPrompt
```

**本 dsh 桥接插件实际允许出站的白名单子集（12 个，全部属于协议 FactFields）**：

| 字段 | 来源/口径 |
|---|---|
| `module` | 准备修改的模块/目标（当前版本未解析，预留） |
| `file` | 真实文件路径（仅来自结构化工具参数 `file_path`/`path`/补丁路径） |
| `line` | 真实行号（v1 不做自由文本解析，预留） |
| `errorType` | 结构化错误码 / 归一化后的错误类型（如 `EXIT_1`、`subagent_error`） |
| `message` | **仅**截断到 600 字符的报错/线索文本（协议字段语义即「截断后」），并做密钥脱敏；不是上游原始错误全文 |
| `filesChanged` | 本轮真实观测到成功写/改的去重文件数 |
| `testsPassed` / `testsTotal` | 预留（dsh 无统一测试结果事件，当前不填） |
| `attempt` | 真实重试序号（`llm/retry.retry`） |
| `newApproach` | 预留（不臆测换方案，当前不填） |
| `agentRole` | `main` / `subagent`（枚举校验） |
| `agentName` | 仅在 `subagent/descriptor` 关联成功时填 |

**结构性不转发（即使出现在伪造/异常事件里也会被剥离或整条拒绝）**：

- 对话内容、助手回复原文（`subagent/end.lastAssistantMessage` 只在本地用于额度启发式判定，不写入任何字段）；
- 提示词 / 用户输入原文（协议字段 `userPrompt`、`droppedText` 属于前端交互来源，**不在本插件白名单内**）；
- 工具参数原文、命令原文（`arguments`/`command`/`rawArgs` 只在本地用于路径提取与高危判定，不进 `fields`）；
- 登录凭据、API Key、Token、密码（非协议键直接剥离；恰好出现在 `message` 等允许文本里的疑似密钥会被正则脱敏）；
- 上游原始错误全文 / 完整堆栈（`message` 限长 600 字符；`stackTrace`/`rawError` 等非协议键剥离）；
- 剪贴板/窗口/外部软件传感器字段（`charCount`/`url`/`dilemma`/`appName`/`windowTitle`/`scene`/
  `unreadCount`/`localHour`/`idleMinutes`/`actor`/`actionId`）——本插件没有这些来源，一律不转发。

`summary` 是一句话人类可读事实，**只由真实读到的结构化字段模板拼装**（如
「主代理第 3 轮报错：EXIT_1」「工具 bash 执行失败：EXIT_1」「删除类操作已获授权确认：write（src/a.ts）」），
不插值 `message`/工具结果/对话原文；边界处再做限长（≤300 字符）、折叠换行与密钥脱敏。

### 4.2 序号、会话与断线回填协议（第二轮冻结）

- **bridgeSessionId**：每个 `WsBridge` 实例（= 每次插件启动 / 每次 `apply`）用 `crypto.randomUUID()`
  新生成一个 uuid（不可用时时间戳+自增兜底）；同一进程内跨重连保持不变，插件重启后换新 id。
- **seq**：从 **1** 开始由 `SeqAssigner` 单调分配，进程内不清零；只有通过白名单校验的事实才分配 seq
  （被拒绝的非法事实不消耗序号）。每条出站 `FACT_EVENT` 信封带 `seq` 与同一个 `bridgeSessionId`。
- **BRIDGE_HELLO**：每次（重）连 `onopen` 后立即发送
  `{ type:'BRIDGE_HELLO', protocolVersion:1, pluginVersion, bridgeSessionId, lastSeq, dshVersion? }`，
  `lastSeq` = 本进程已分配的最大 seq（没有则 0）。
- **环形缓冲**：`FactRingBuffer` 内存保留最近 **200** 条已入桥接层的事实（含 seq 与完整信封），
  溢出丢最旧；缓冲是重放的唯一来源，不写盘、不持久化。
- **BRIDGE_RESUME 与重放**：
  1. 连接建立后、收到后端 `BRIDGE_RESUME{bridgeSessionId,fromSeq}` **之前**，插件默认只发 `BRIDGE_HELLO`，
     **不重放、也不发送新事实**（新事实先进缓冲）；该严格等待由下方「RESUME 超时兜底」提供有界出口；
  2. 收到 session id 匹配的 `BRIDGE_RESUME` 后，按 **seq 升序**重放缓冲中所有 `seq > fromSeq` 的事实；
  3. 重放**原样复用旧信封与旧 seq**，不调用序号分配、不重复入缓冲，因此**不消耗新 seq**；
  4. `fromSeq` 边界：`seq > fromSeq` 才重放（`fromSeq=5` 时 seq=5 不重放）；`fromSeq=0` 重放整个缓冲；
  5. 缓冲溢出导致旧 seq 已被丢弃时，重放自然跳过这些 seq（允许跳号，后端只记 warn）；
  6. `bridgeSessionId` 不匹配的 `BRIDGE_RESUME` 忽略；非法 JSON / 非法 RESUME 静默丢弃；
  7. 重放途中发送失败 → 立即断线重连，剩余条目等下一次 `BRIDGE_RESUME` 继续（后端按
     `(bridgeSessionId, seq)` 去重，重复重放无害）。
- **RESUME 超时兜底（有界，防后端不发 RESUME 导致管线静默死掉）**：
  1. `BRIDGE_HELLO` 成功写入后启动定时器，默认 `resumeTimeoutMs = 5000`（可通过 `WsBridgeOptions.resumeTimeoutMs`
     注入，测试用假时钟驱动，不真等 5 秒）；每次（重）连重新武装，收到匹配的 RESUME 或断线时清除；
  2. **RESUME 先到**：定时器清除，走上面的严格重放路径，行为与无兜底时完全一致；
  3. **定时器先触发且仍无 RESUME**：记一条 `warn`，进入「实时模式」——此后**新产生的事实照常实时发送**
     （仍分配 seq、仍进 200 条环形缓冲），但**不会自动重放**超时前积压在缓冲里的旧事实；
  4. **迟到的 RESUME**：超时后若 RESUME 才到，仍按 `seq > fromSeq` 升序重放整个缓冲（含超时后已实时发出的
     seq）。这些 seq 会在 wire 上出现第二次，**依赖后端按 `(bridgeSessionId, seq)` 去重丢弃重复**——这是后端
     契约已定口径（见 `packages/stage-backend/test/bridge-resume.test.ts`），插件侧不做去重；
  5. 超时只改变「新事实是否立即发送」这一门控，**不改变** seq 分配、缓冲上限/丢最旧、退避重连、白名单与
     断线重连后的重新等待。
- 后端重启后若从事实日志恢复出同一 session 的 `fromSeq`，插件只补缺口；若 session 不匹配
  （插件重启过），后端给 `fromSeq=0`，插件重放当前缓冲（插件刚启动时缓冲为空，不会灌入历史）。
- 断线期间产生的事实同样分配 seq 并入缓冲（最多保留最近 200 条），重连后随 RESUME 补放；
  这取代了第一轮「断线期间事实直接丢弃」的旧行为。

### 4.3 韧性不变项

- 后端没起 / 连接被拒 / 断线：指数退避自动重连（500ms 起步、上限 15s、±20% 抖动，最终值钳制 ≤15s），
  传输工厂失败也走同一退避，`start()` 与所有事件回调都不抛异常；
- 后端连上但不发 `BRIDGE_RESUME`（旧版后端 / 后端异常 / 改漏）：5s 有界超时后进入实时模式，新事实不再被
  无限期卡住；旧缓冲不自动重放，迟到 RESUME 仍补放，重复 seq 由后端 `(bridgeSessionId, seq)` 去重；
- dsh 事件名不存在 / 改名：`ctx.on` 订阅失败在 `safeOn` 内静默跳过；
- 所有 handler、`send`、定时器、JSON 解析均 try/catch，`apply` 最外层还有兜底 try/catch，
  **绝不把异常抛回 dsh**；所有定时器（含 RESUME 兜底定时器）均 `unref()`，不阻止进程退出；
- 不调用任何 LLM、不产生 Token；不写 dsh 安装目录、不注册计划任务。

---

## 5. 安装步骤

> **本文档里的 `<仓库根>` 指你把本仓库 clone 到的那个目录的绝对路径。**
> 不同机器不一样（开发机、CI、别人的机器各不相同），所以文档一律写占位符，
> **照抄命令前先换成你自己的真实路径。**
>
> ⚠️ **安装会把绝对路径写进 dsh profile**，这一点跨机器必然不同：
> `plugin_manager install_bundle` 之后，`~/.dsh/profiles/<profile>/package.json` 的
> `dependencies` 会出现一条
> `"@dsh-stage/dsh-plugin-stage": "link:<仓库根绝对路径>/packages/dsh-plugin-stage"`，
> 且 `node_modules/@dsh-stage/dsh-plugin-stage` 是指向该路径的**目录链接（不是拷贝）**。
>
> 后果：仓库 clone 到新位置后，profile 里那条 `link:` 仍指向**旧路径**，插件会加载失败
> 或加载到旧代码。处置：在新机器上**重装一次**（`plugin_manager remove_bundle` 再
> `install_bundle`），让 link 指向新的仓库位置；**不要手工编辑 profile 里的文件**。

> 按任务约束，本仓库**不会**把插件装进 dsh。以下为交付给用户的操作手册；
> 安装/启用属于 dsh 内操作，需要用户本人在 dsh UI 或其 `plugin_manager` 工具中完成。

### 5.1 先构建（本地目录安装链接的是 checkout，`main` 指向 `dist/index.js`）

```powershell
cd <仓库根>
npx tsc -b packages/dsh-plugin-stage
# 或：npm run build -w @dsh-stage/dsh-plugin-stage
# 确认产物存在：packages\dsh-plugin-stage\dist\index.js
```

> 仓库根已 `npm install`，`ws` 与 `@dsh-stage/protocol` 已在 workspace（`node_modules` 内）。
> 插件运行时对 protocol 零依赖、对 ws 为可选动态导入，因此即使 dsh profile 侧不装依赖也能加载。

### 5.2 安装到 dsh（二选一，由用户操作）

- **方式 A（UI，推荐）**：打开 dsh → 插件 / Plugins 页 → **Add plugin / 添加插件** →
  选择本地目录 `<仓库根>\packages\dsh-plugin-stage`
  （含 `package.json` 与 `cordis.patch.yml` 的包根）。依据 `plugin-development.md:5` 与 `host-plugin.md:36`
  （本地目录安装为链接 checkout）。
- **方式 B（plugin_manager 工具）**：在 dsh 内调用 `plugin_manager` 的 `install_bundle`，
  `target` 传上述**绝对包目录**（依据 `plugin-development.md:3`）。该操作在 dsh 内需要授权，本代理未调用。

### 5.3 生效与重启

- 安装结果若为 `restart-required`（新 JS 模块代次无法 HMR），需**由用户手动重启 dsh**
  （本代理被禁止启动/结束 dsh 进程）。
- 重启后在插件页确认行 `dsh-stage-bridge`（包名 `@dsh-stage/dsh-plugin-stage`）状态为
  **`application: applied`**——这才是 live 信号（`plugin-development.md:20`：
  「`application` and `warnings` decide whether the change is live, not logs, process lists, or the page's boot payload」）。
  仅 `installed` 不算生效。

### 5.4 启动后端并验证

1. 启动 `packages/stage-backend`（独立进程，监听 `127.0.0.1:17890`；本插件不负责启动它）。
2. 建议设 `DSH_STAGE_DEBUG=1` 后再启动 dsh，便于看 `[dsh-stage-bridge] 已连接 stage-backend，发送 BRIDGE_HELLO`。
3. 在 dsh 里跑一个真实任务，观察后端是否收到 `FACT_EVENT`（后端日志 / 导演引擎 / 前端剧场）。
4. 停用后端：插件应进入退避重连且 dsh 无异常；重新启动后端：插件自动重连、重新 `BRIDGE_HELLO`，
   收到 `BRIDGE_RESUME` 后按 seq 升序补放断线期间缓冲的事实（后端按 `(bridgeSessionId, seq)` 去重）。
5. 卸载：dsh 插件页移除 bundle / 停用该行，或 `plugin_manager remove_bundle`（不要手写 profile 目录文件）。

---

## 6. 验证情况与已知不确定项

### 6.1 第二轮（2026-12-11）已实际跑通（不依赖 dsh）

以下命令均在仓库根 `<仓库根>`、PowerShell 7.6.4、Node v22.23.2 实跑：

- 类型检查/构建：`npx tsc -b packages/protocol packages/dsh-plugin-stage`（含 `--force` 全量重建）→ **exit 0**，
  产出 ESM `dist/*.js`（含新增 `whitelist.js` / `backfill.js`）；`dist/*.js` 中**无**
  `@dsh-stage/protocol` 运行时 import（grep 仅命中注释，类型引用在编译期擦除）。
- 单元/集成测试：`npx vitest run packages/dsh-plugin-stage` → **Test Files 4 passed (4)，Tests 66 passed (66)**
  （第二轮主体 62 例 + RESUME 超时兜底增量 4 例）：
  - `test/whitelist.test.ts`（23）：白名单与协议 schema 键集合一致、dsh 子集为真子集；
    带对话/提示词/工具参数/命令/凭据/API Key/原始错误的假事件被剥离或整条拒绝；
    `message` 截断 600 字符、密钥脱敏、summary 限长、结构非法拒绝；
  - `test/backfill.test.ts`（14）：seq 从 1 单调、默认缓冲 200 与溢出丢最旧、
    `after(fromSeq)` 升序与边界、跳号、重放不耗 seq、退避 500ms/15s/±20% 且最终 ≤15s；
  - `test/bridge.test.ts`（22）：HELLO 带 `bridgeSessionId/lastSeq`、session 每次启动不同且跨重连不变、
    RESUME 前只发 HELLO 不重放、RESUME 后按 seq 升序重放且 `fromSeq` 边界正确、
    重放不耗 seq、溢出跳号、断线重连补放、传输工厂失败退避重试、非法消息/事件不抛、
    发送边界端到端剥离隐私字段；
    其中「RESUME 超时兜底（假时钟）」4 例用 `vi.useFakeTimers()` 驱动，不真等 5 秒：
    ①无 RESUME 超时后新事实实时发出、旧缓冲不重放；②超时后迟到 RESUME 仍按 `seq>fromSeq` 升序重放
    （含已实时发出的重复 seq）；③迟到 RESUME 的 `fromSeq` 边界；④RESUME 在超时前到达则定时器清除、
    行为不变。另做过一次变异验证（把超时状态切换改回 waiting），用例①②如期失败、还原后全绿；
  - `test/observer.test.ts`（7）：工具命令/参数原文不进 FactEvent、summary 不夹原文片段、
    子代理 `lastAssistantMessage` 不转发、未知 stopReason 收敛、畸形事件与 `ctx.on` 抛错不影响 dsh、
    主会话 `filesChanged` 既有映射不回归。
- 测试用假 Cordis ctx 与假 WebSocket 传输（注入 `createTransport`），**未连接真实 dsh、未连真实端口、
  未安装插件、未改 dsh 配置**。

### 6.1.1 第一轮历史冒烟（本轮未复跑，仅存档）

- 第一轮曾用仓库外临时脚本 `<仓库外临时目录>\smoke.mjs`（假 Cordis ctx + 本地 `ws` 服务端）
  跑过 32 项断言；**第二轮改动后未复跑该脚本**，其结论不代表当前代码，当前以 §6.1 的 vitest 为准。

### 6.2 「asar 原文读到」与「我的推测/设计选择」的区分

**原文读到（有路径/行号，见 §2）**：入口形态、`ctx.on/ctx.effect`、`global` 过滤语义、
`subagent/start|end` 与 `session/event` 事件声明及载荷字段、stopReason 七/五态、
`llm/retry`、`approval/*`、`retry-rpc` 源、工具参数名与 `*** Delete File:` 标记、后端 hello-first 契约。

**属于我的推测 / 设计选择（未在真实 dsh 内验证）**：

1. **`{ global:true }` 能让外部 profile 插件收到被 dsh-scope 过滤的事件**：源码层面 `global` 绕过过滤
   （`events.ts:115,170`）、无 tag 根 ctx 放行（`dsh-scope:176`），但**未在真实 dsh 内验证**外部本地链接插件的
   ctx 是否与宿主在同一 Cordis 根总线、loader 是否原样透传第三个参数 `{global:true}`。
2. **子代理名关联**：`subagent/start` 的 `info.id` 与子会话 `session.id` 相同、descriptor 所属会话即 childId，
   来自 `manager.ts` 与 `descriptor.ts` 的源码推断，**未实机验证**；因此 `agentName` 可能为空（已做留空处理）。
3. **主/子会话判定**：用 `session.header.origin==='subagent'`（类型校验确实存在）+ id 集合兜底；
   未验证所有子代理 provider（尤其外部 ACP 类）都写 `origin`。
4. **`RETRY_PIVOT` 是我方映射选择**：dsh 没有「切换新方案 / pivot」同名事件。`llm/retry` 是**同一请求**的
   provider 级重试，`user/message source.kind='retry'` 是失败后续跑；把它们归入方案 5.1 的 `RETRY_PIVOT`
   是最接近的里程碑映射，因此**刻意不填 `newApproach`**（不知道是否换了方案），summary 也如实写「模型请求第 N 次重试」。
5. **高危正则为启发式**：额度/构建/删除的关键词规则未在真实流量上校准，可能漏判（非英文报错、自定义构建脚本）
   或误判（已通过「构建命令 + 失败强标记同时成立」「删除必须真实审批通过」降低误判）。
6. **传输回退**：`ws` 动态导入在「本地链接安装到 dsh profile」后能否向上解析到 monorepo `node_modules` 未验证；
   全局 `WebSocket` 回退在 dsh Electron 主进程是否可用也未验证（Node 22 自带，但 Electron 内嵌运行时未实测）。
7. **dshVersion 读取**：插件 best-effort 读 `process.resourcesPath/app.asar/package.json` 的 `version`，
   失败即省略该字段；node 冒烟环境无 `resourcesPath`，hello 不带 `dshVersion`，真实 dsh 内读到什么未验证。
8. **插件从未被安装进 dsh**（按任务要求不执行安装）：真实加载、HMR/重启、事件实际投递、后端实时 ingest
   均**未验证**。调研时后端 `127.0.0.1:17890` 未监听，故未做真实后端联调（冒烟用的是等价本地 mock 服务端 +
   真实协议守卫）。
9. **nightly 接口无稳定性承诺**：事件改名/载荷变化时，`safeOn` 会在订阅失败时静默跳过、载荷按 `unknown` 收窄，
   但无法保证未来版本不出现新的异常路径（已对每个 handler 全量 try/catch 兜底）。
10. **第二轮的三处设计选择（未在真实后端联调，需用户/Organizer 拍板）**：
    - **白名单取协议 25 字段中的 dsh 子集 12 个**（`whitelist.ts` 的 `DSH_BRIDGE_FIELD_KEYS`），比「协议全集」更严：
      连协议已定义的 `userPrompt`/`droppedText`/`url`/`windowTitle` 等也不转发。若希望插件允许全部协议字段，
      把该常量换成 `PROTOCOL_FACT_FIELD_KEYS` 即可（`test/whitelist.test.ts` 会同步提示）。
    - **收到 `BRIDGE_RESUME` 前默认不发送任何 `FACT_EVENT`（含新事实）**，新事实先进 200 条缓冲，等 RESUME 后按序放行；
      这比契约字面「不主动重放」更严格，换来线上 seq 顺序确定、无重复发送；代价是首个事实多一个 loopback RTT。
      冻结协议要求后端在 HELLO 后必发 RESUME；为防后端不发（旧版/异常/改漏）导致管线静默死掉，
      已加 **5s 有界超时兜底**（`resumeTimeoutMs` 可注入）：超时后进入实时模式，新事实照发、旧缓冲仍不自动重放，
      迟到 RESUME 仍补放，重复 seq 依赖后端 `(bridgeSessionId, seq)` 去重（见 §4.2/§4.3）。
      超时阈值 5s 与「超时后是否重放旧缓冲」是我方选择，可按真实后端 RTT 调整。
    - **断线期间产生的事实也分配 seq 并入缓冲**（把「已发事实」解释为「已入桥接层」），重连后随 RESUME 补放，
      取代第一轮「断线期间直接丢弃」；缓冲上限 200，溢出丢最旧、重放允许跳号。
    - 退避抖动后**再钳制到 ≤15s**（严格满足「上限 15s」，而不是抖动后可能到 18s）。

### 6.3 后续建议（不在本次范围内）

- 在真实 dsh 中按 §5 安装后，用 `DSH_STAGE_DEBUG=1` 跑一轮主任务 + 子代理 + 一次失败重试 + 一次删除审批，
  对照后端收到的 `FactEvent` 校准 §3.1 正则与 §6.2 的关联假设。
- 若未来 dsh 提供稳定的测试结果事件 / 结构化诊断，再补 `testsPassed/testsTotal/line/module` 等字段。

---

## 7. 文件清单

```
packages/dsh-plugin-stage/
├─ package.json          # ESM 包清单，dsh.bundle.patch 指向 cordis.patch.yml；依赖 ws + @dsh-stage/protocol
├─ tsconfig.json         # 继承仓库 base，NodeNext/ESM，composite，references 到 protocol
├─ cordis.patch.yml      # 插入插件行 id=dsh-stage-bridge / name=@dsh-stage/dsh-plugin-stage
├─ locale/
│  ├─ zh.json            # 插件市场标题/描述（中文）
│  └─ en.json            # 英文
├─ test/
│  ├─ whitelist.test.ts  # 白名单/脱敏/结构校验证伪（23 例）
│  ├─ backfill.test.ts   # seq/session/环形缓冲/退避纯函数（14 例）
│  ├─ bridge.test.ts     # 假传输驱动：HELLO/RESUME/重放/断线/韧性/RESUME 超时兜底（22 例）
│  └─ observer.test.ts   # 假 Cordis ctx：隐私构造与既有映射回归（7 例）
└─ src/
   ├─ index.ts           # apply(ctx, config) 入口：组装 observer + bridge，注册清理
   ├─ observer.ts        # 三个 Cordis 事件订阅、状态表、事件→FactEvent 映射
   ├─ bridge.ts          # WS 客户端：HELLO(seq/session)、RESUME 重放、5s 超时实时兜底、退避重连、双传输兜底
   ├─ backfill.ts        # SeqAssigner、FactRingBuffer(200)、computeBackoffMs
   ├─ whitelist.ts       # FactFields 白名单子集、字段/摘要清洗、密钥脱敏、整条校验
   └─ util.ts            # 载荷收窄、文本提取、高危判定、文件路径提取、FactEvent 构造
```

构建产物 `dist/` 由 `tsc -b` 生成（已在本机生成，供本地链接安装直接使用）。
测试由仓库根 `vitest.config.ts` 的 `packages/*/test/**/*.test.ts` 自动收集，无需额外配置。
