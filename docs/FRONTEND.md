# FRONTEND.md — 舞台前端：Tauri 窗口层 / 角色层 / 播放层边界与对接约定

> 对应 `docs/ROUND2-CONTRACT.md` 第二轮任务五（§5 第 105–128 行）。
> 本文只描述**窗口层**（已实现）与它和**角色加载层**（子代理 A）、**时间轴播放层**（MainAgent）的边界。
> 所有路径相对仓库根 `C:\zgl\2agent\dsh-desktop-stage`。
>
> **验证状态（2026-12-11 19:29 实跑）**：纯 TS 逻辑 `tsc --noEmit` 通过（exit 0），
> `test/window-*.test.ts` 9 个文件 / 70 个用例全绿。**Tauri 壳未编译、窗口未运行，
> 热键/托盘/多屏/贴边/穿透均未实机验证**（原因与待补项见 §9、§10）。

---

## 1. 前端入口是哪个文件

- **TS 代码入口（组合根）**：`packages/stage-overlay/src/main.ts`
  - 导出 `bootstrap(options?: BootstrapOptions): StageApp`，负责装配 WebSocket 桥、Tauri 窗口、托盘、热键、可选播放器。
  - 模块加载时，若检测到 Tauri webview 运行时（`globalThis.__TAURI_INTERNALS__` 或 `__TAURI__` 存在）
    且未设置 `globalThis.__DSH_STAGE_NO_AUTOSTART__`，会自动 `bootstrap()`。
  - 普通浏览器 / vitest 里 import 不会自动起 Tauri 窗口；需要时可显式 `bootstrap({ autoStart: true, player, wsUrl })`。
  - `BootstrapOptions`：`player?: StagePlayer`（可选，MainAgent 注入）、`wsUrl?: string`（默认 `ws://127.0.0.1:17890`）、`autoStart?: boolean`。
- **Tauri 壳入口**：`packages/stage-overlay/src-tauri/src/main.rs` → `src/lib.rs`（仅注册 global-shortcut 插件）。
- **⚠️ 打包/加载入口目前缺失**：`packages/stage-overlay/` 下**没有 `index.html`、没有 vite 配置、没有 `dist/`**，
  `package.json` 也没有 `dev/build` 脚本，`src-tauri/tauri.conf.json` 的 `build.frontendDist = "../dist"` 指向尚不存在的目录。
  也就是说：**代码入口是 `src/main.ts`，但要让 Tauri 真正加载它，还需要补前端打包链（见 §10）。** 这不是窗口层能在「不新增依赖、不 npm install」约束内解决的。

---

## 2. 目录与分层边界（谁能 import 什么）

### 2.1 窗口层拥有的文件（本轮交付，均在 `packages/stage-overlay/` 下）

```
src/main.ts                         组合根（唯一允许 import Tauri 的装配文件；实际只 import 各 glue）
src/window/
  ├── 纯逻辑（11 个，禁止 import @tauri-apps/api、不碰 DOM，可在 node/vitest 直接单测）
  │   ├── types.ts                  共享纯类型（PhysicalPoint/CssPoint/CssRect/MonitorInfo/HitTarget…）
  │   ├── coords.ts                 物理↔CSS 换算、多显示器选择（核心公式见 §4.1）
  │   ├── hit-test.ts              命中矩形判定 + data-stage-hit 分类器 + 穿透决策
  │   ├── snap.ts                  贴边吸附几何（阈值 24px、peek 8px）
  │   ├── edge-hide.ts             贴边自动隐藏状态机（idle/visible/hidden）
  │   ├── topmost-guard.ts         置顶守卫状态机（desired/confirmed/demoted + 定时补置顶）
  │   ├── visibility.ts             可见性状态机（empty/active → opacity + ignore 决策）
  │   ├── backoff.ts               WebSocket 断线指数退避（500ms 起、15s 封顶、±20% 抖动）
  │   ├── events.ts                 STAGE_EVENT 构造器（SETTINGS_CHANGED/PANIC_CLEAR/ACTOR_CLICKED）
  │   ├── hotkey.ts                 热键常量/解析/校验/注册结果分类（禁 Alt+Esc）
  │   └── tray-model.ts            托盘声明式菜单模型 + 纯 reducer（5 设置项 + 休息/清场/显示/退出）
  └── 薄 glue（5 个）
      ├── dom.ts                   唯一直接碰 DOM 的适配（不 import Tauri）：挂载根节点/透明度/提示/降级按钮/点击委托
      ├── stage-bridge.ts          原生 WebSocket 传输 + 退避重连（不 import Tauri），消息过 protocol guards
      ├── tauri-window.ts          唯一的 Tauri Window glue：穿透轮询、置顶守卫、多屏、贴边、底部条布局
      ├── tauri-tray.ts            Tauri Menu/TrayIcon 原生托盘（递归把 tray-model 建成原生菜单）
      └── tauri-hotkey.ts          全局热键注册（invoke + Channel 调 global-shortcut 插件 IPC）
src/player/
  ├── contract.ts                   StagePlayer / StagePlayerHost 接口（只定义，不实现）
  └── README.md                     给 MainAgent 的接入说明
src-tauri/                          Tauri v2 Rust 壳 + 配置（只写代码，本机未编译，见 §9）
  ├── Cargo.toml / build.rs / tauri.conf.json
  ├── capabilities/default.json
  └── src/main.rs / src/lib.rs
test/window-*.test.ts               9 个窗口层单测（70 用例）
```

### 2.2 分层硬约束的实测核验（2026-12-11）

- 用全文检索 `@tauri-apps/api` 核验：**真正的 `import ... from '@tauri-apps/api/...'` 只出现在**
  `src/window/tauri-window.ts`、`tauri-tray.ts`、`tauri-hotkey.ts` 三个 glue；
  `main.ts` 仅在注释里提到 Tauri，实际不直接 import。
- 11 个纯逻辑模块的 import 只来自 `@dsh-stage/protocol`（类型/冻结常量）与彼此的相对路径，
  **没有任何 `document/window/globalThis/setInterval` 等运行时全局引用**（检索命中的都是注释或事件名字符串）。
- `dom.ts`、`stage-bridge.ts` 虽是 glue，但**不 import Tauri**：前者只做 DOM 适配，后者只做 WebSocket，
  因此也能在 node 环境被部分单测/复用。

### 2.3 与角色层、播放层的边界（重要）

| 层 | 目录 | 归属 | 窗口层是否 import |
|---|---|---|---|
| 窗口层 | `src/window/**`、`src/main.ts`、`src-tauri/**` | 本轮（任务五） | — |
| 角色加载层 | `src/stage/actor-loader.ts`、`src/stage/actors.manifest.json` | 子代理 A（**只读，勿改**） | **不 import**，只在本文与播放器契约里约定其用法 |
| 美术素材 | `src/actors/**` | 美术定稿目录（**只读，勿改/勿加文件**） | 不直接引用路径，统一经 actor-loader |
| 时间轴播放层 | `src/player/**`（目前仅契约） | **MainAgent 实现** | 窗口层只通过 `StagePlayer` 接口调用，不写任何按 beat 切帧/计时/排队逻辑 |
| 协议 | `packages/protocol/**` | 冻结，**不许改** | 只 import 类型与冻结常量 |

> 窗口层**不实现播放器**：它只负责「透明置顶 / 点击穿透 / 托盘 / 多屏缩放 / 清场热键 / 连接后端」，
> 并在 `main.ts` 里以可选 `player` 注入的方式调用播放器。播放器缺失时，窗口层仍可独立完成穿透、托盘、热键、清场。

---

## 3. 窗口层做了什么（机制说明）

### 3.1 透明置顶 + 点击穿透（核心坑已按调研处理）

- 窗口在 `tauri.conf.json` 设 `transparent:true`、`decorations:false`、`alwaysOnTop:true`、`skipTaskbar:true`、`shadow:false`、`focus:false`。
- 根 DOM `#dsh-stage-root` 用 **CSS `opacity`** 控制可见性；穿透用 Tauri `setIgnoreCursorEvents(true/false)`。
  **全程不调用 `hide()/show()` 反复切换**（契约 §5.3），空态/清场 = `opacity:0` + 穿透。
- **为什么必须轮询**：一旦 `setIgnoreCursorEvents(true)`，webview 收不到 `mousemove`，不能靠鼠标事件做命中。
  因此 `tauri-window.ts` 每 **30ms**（`HIT_POLL_INTERVAL_MS`）轮询一次：
  1. `cursorPosition()`（全局物理坐标）、`win.innerPosition()`（窗口客户区左上角，全局物理坐标）、`win.scaleFactor()`；
  2. 用 `coords.physicalToWindowCss` 换算成窗口视口 CSS 坐标：
     `css.x = (cursor.x - inner.x) / scaleFactor`，`css.y = (cursor.y - inner.y) / scaleFactor`；
  3. `document.elementFromPoint(css)` 取最上层元素，再经 `hit-test.ts` 分类器读
     `data-stage-hit / data-actor / data-slot / data-target-id`；
  4. 同时用播放器 `getHitTargets()` 返回的 CSS 矩形做兜底（`resolveHit`：DOM 优先、矩形兜底）；
  5. 命中交互元素（角色/气泡/快捷按钮/面板）→ 放开穿透；否则保持穿透。仅在 ignore 状态翻转时才调 Tauri，避免高频 IPC。
- **chrome 强制可点**：热键注册失败时挂载的窗口内「立即清场」按钮（`#dsh-stage-panic-btn`）属于 `chrome` 命中，
  即使舞台空态（opacity 0 + 穿透）也强制 `setIgnoreCursorEvents(false)`，保证按钮可点。
- 权限：`core:window:allow-set-ignore-cursor-events` **不在** `core:default`，已在
  `src-tauri/capabilities/default.json` 显式授权（见 §8）。

### 3.2 多屏 / 缩放（DPI）

- 所有坐标都区分**物理像素**与 **CSS 逻辑像素**，显式乘除 `scaleFactor()`，不假设 100% 缩放。
- 启动 `fitBottomStrip()`：用 `primaryMonitor()` 的 `workArea`（物理坐标）贴合**主显示器底部**一条高
  `DEFAULT_STRIP_HEIGHT_CSS_PX = 240` CSS px 的舞台条（`setPosition(PhysicalPosition)` + `setSize(PhysicalSize)`），
  避免混 DPI 下用 Logical 坐标产生歧义；`scaleFactor` 经 `safeScaleFactor` 兜底（异常/0/负数回退 1）。
- 多显示器选择在 `coords.ts` 纯函数里：`monitorAtPoint` / `pickMonitorForPoint`（光标所在屏）、
  `pickMonitorForWindow`（窗口外框所在屏，吃物理矩形，按左上角优先，含两屏间隙处理），均有单测。
- 监听 `onScaleChanged / onMoved / onResized` 刷新显示器与缩放缓存；**不**在 `onMoved` 里自动 re-snap，避免与自身 `setPosition` 形成反馈环。
- 贴边滑动时用「窗口当前所在显示器」的 scale 把 CSS 矩形回写为物理坐标（`applyCssRectPhysical`）。
- **已知边界（待拍板，见 §10）**：当前默认是「主显示器底部单条」，**未做跨多显示器铺满整个虚拟桌面**；
  多屏只用于「选对屏 + 正确换算 + 贴边」，不是跨屏窗口。

### 3.3 置顶守卫（系统降级后自动补置顶）

- `topmost-guard.ts` 是纯状态机：`disabled / desired / confirmed / demoted`，记录 `lastAssertAt` 与 `lastConfirmedAt`。
- `tauri-window.ts` 每 **2000ms**（`GUARD_TICK_MS`）调 `isAlwaysOnTop()` 观测一次；
  若观测到被降级（或距上次确认/补置顶超过 **10000ms** `GUARD_REASSERT_MS` 兜底周期），
  就 `setAlwaysOnTop(true)` 补一次并记录结果。观测为 true 或补置顶成功都会刷新确认时间，避免周期内重复补。
- 仅当设置 `alwaysOnTop=true` 时启用（`initTopmostGuard(settings.alwaysOnTop)`）。

### 3.4 贴边自动隐藏（不 hide 窗口，只滑动）

- `snap.ts` 纯几何：距屏幕边缘 ≤ `thresholdPx=24` CSS px 判定贴边；隐藏态滑出屏外但保留 `peekPx=8` 的可悬停边条。
- `edge-hide.ts` 状态机 `idle/visible/hidden`：hidden 时光标进入 peek 或窗口区域 → 滑回；visible 时光标离开窗口 → 滑出。
- 滑动只改 `setPosition`，**不 hide**；`edgeAutoHide=false` 时不驱动。

### 3.5 托盘（菜单项 ↔ StageSettings）

- 菜单模型在纯模块 `tray-model.ts`（`buildTrayModel` + `applyTrayAction`），原生菜单构建在 `tauri-tray.ts`
  （递归 `Menu/CheckMenuItem/Submenu/PredefinedMenuItem`，设置变更后 `setMenu` 重建以刷新勾选态）。
- 菜单项与 `StageSettings` 五字段一一对应：

  | 托盘项 | 稳定 id | 对应字段 / 动作 |
  |---|---|---|
  | 始终置顶（勾选） | `settings.alwaysOnTop` | `alwaysOnTop` |
  | 贴边自动隐藏（勾选） | `settings.edgeAutoHide` | `edgeAutoHide` |
  | 纯动作静音（不弹气泡）（勾选） | `settings.silentMotionOnly` | `silentMotionOnly` |
  | 主动搭话频率（子菜单：安静/均衡/活泼） | `settings.chatterLevel.*` | `chatterLevel: 'quiet'|'balanced'|'lively'`（冷却 ×2 / ×1 / ×0.5） |
  | 监听剪贴板（勾选） | `settings.clipboardWatch` | `clipboardWatch` |
  | 休息一小时（清场并免打扰 60 分钟） | `action.restOneHour` | 映射为 `PANIC_CLEAR`（见 §3.7 与 §10 待拍板） |
  | 立即清场（Ctrl+Alt+Shift+P） | `action.panicClear` | `PANIC_CLEAR` |
  | 显示舞台 | `action.showWindow` | 本地 `setStageVisible(true)` |
  | 退出舞台 | `action.quit` | `win.close()` |

- 任何设置改动都由 `main.ts` 的 `updateSettings` 产出**完整 5 字段** `StageSettings`，
  经 `events.buildSettingsChanged` 发 `STAGE_EVENT{event:'SETTINGS_CHANGED', payload:{settings}}` 回传后端（PROTOCOL §7.3）。
  后端广播回来的设置（`onSettings`）以 `fromBackend:true` 更新本地但**不再回发**，避免回声循环。

### 3.6 清场热键 `Ctrl+Alt+Shift+P`（禁止 Alt+Esc）

- 常量在 `hotkey.ts`：主 `PANIC_HOTKEY='Ctrl+Alt+Shift+P'`，备选 `PANIC_HOTKEY_FALLBACK='Ctrl+Alt+Shift+X'`，
  `FORBIDDEN_HOTKEYS=['Alt+Esc']`；`normalizeAccelerator` 会拒绝非法组合、识别并拒绝 `Alt+Esc`（含 `esc` 别名）。
- 注册走 global-shortcut 插件 IPC（**未新增 npm 包**，直接用已装的 `@tauri-apps/api/core` 的 `invoke`+`Channel`）：
  - 注册：`invoke('plugin:global-shortcut|register',{ shortcuts:['Control+Alt+Shift+P'], handler: Channel })`
  - 注销：`invoke('plugin:global-shortcut|unregister',{ shortcuts:[...] })`
  - 事件 `{shortcut,id,state:'Pressed'|'Released'}`，只在 `Pressed` 触发。
  - Rust 侧在 `src-tauri/src/lib.rs` 用 `tauri_plugin_global_shortcut::Builder::new().build()` 注册插件。
- 注册策略（`tauri-hotkey.ts` + `hotkey.ts` 纯分类）：先试主组合 P；失败自动试备选 X；
  两者都失败 → `state:'degraded'`，`main.ts` 挂载窗口内「立即清场」按钮并弹提示条（`#dsh-stage-notice`）。
  **是否自动试备选 X 属于待拍板项（§10）。**
- 触发后（热键 / 托盘 / 按钮 / `app.doPanic()` 同一入口）：
  1. **本地立即清场**：`win.triggerPanicClearLocal()`（opacity 0 + 穿透，不 hide）+ `player.clear()` + 清空 scriptId；
  2. 发**无载荷** `STAGE_EVENT{event:'PANIC_CLEAR'}`（后端进入 60 分钟免打扰且不广播，前端必须自己清场，PROTOCOL §9）；
  3. 显示 7 秒轻提示，不弹打扰式对话框。

### 3.7 「休息一小时」的协议口径（需用户拍板）

协议里**没有独立的「休息一小时」事件**。当前托盘「休息一小时」与「立即清场」在协议层都映射为 `PANIC_CLEAR`
（= 后端 60 分钟 DND），差异仅在本地提示文案（前者提示「休息一小时」，后者提示「已清场」）。
若产品上需要「只休息不清场 / 不同时长」，需要协议增量（本轮不许改 `packages/protocol/**`），见 §10。

---

## 4. 角色加载约定（播放器实现时照做）

> 角色加载由子代理 A 的 `packages/stage-overlay/src/stage/actor-loader.ts` 提供，**窗口层不 import 它**；
> 播放器（MainAgent）在自己的实现里 import。以下以该文件现状为准（最终以磁盘文件为准）。

- 渲染尺寸冻结常量 `DEFAULT_RENDER_SIZE_PX = 110`（**110px，不要改**，契约 §0 硬边界）。
- 取帧用 `resolveActorFrame(actorId, actionId, manifest?)`，返回
  `ResolvedActorFrame { actorId, requestedActionId, actionId, file, entry, fallback, reason, slot } | null`，
  **任何输入都不抛异常**。
- **回退链（顺序不可变）**：
  1. 精确动作帧（`actionId` 命中 manifest）；
  2. 该角色待机帧 `IDLE_ACTION_OF[actor]`（协议冻结：claude `idle_saint`、deepseek `idle_rice`、gpt `idle_clipboard`、gemini `idle_excited`、qwen `idle_fan`、grok `bluff_axe`）；
  3. manifest 中该角色**第一个可用动作**；
  4. `null` → 渲染占位（不崩）。
- `resolveActorSlot(actorId)` 内部用协议 `DEFAULT_SLOT_OF`，未知 actor 返回 `null`。
- 素材目录 `src/actors/**` 是美术定稿目录，**只读**；manifest 按目录扫描生成，不要写成封闭清单，也不要往该目录写测试文件。
- 动作词表以协议 `ACTOR_ACTIONS` 为准；遇到不认识的 `beat.action` 按该角色待机帧渲染（PROTOCOL §5.4），不要报错、不要让整条时间轴崩。

---

## 5. `beat.slot` 定位约定（禁止用 cast 下标排位）

- 每个 `TimelineBeat` 都带必填 `slot: 1..6`，**角色站位必须用 `beat.slot`**，不要用 `script.cast` 数组下标。
- slot 与角色的对应由协议冻结的 `DEFAULT_SLOT_OF` 决定（`packages/protocol/src/actions.ts`）：

  | slot | actorId | 角色 |
  |---|---|---|
  | 1 | `claude` | Claude |
  | 2 | `deepseek` | DeepSeek |
  | 3 | `gpt` | GPT |
  | 4 | `gemini` | Gemini |
  | 5 | `qwen` | Qwen |
  | 6 | `grok` | Grok |

- slot 是底部舞台条上的槽位（1 最左、6 最右）。同一角色在一条剧本里只有一个固定 slot；
  渲染时按 slot 计算水平位置，`beat.actor` 用于取素材，`beat.slot` 用于定位，二者不要混用。
- 若 `beat.slot` 缺失/越界（理论上 guards 已拦），播放器应回退到 `resolveActorSlot(beat.actor)`，仍取不到则放占位，不要崩。

---

## 6. 播放器该实现什么接口（MainAgent 接着写）

唯一契约文件：`packages/stage-overlay/src/player/contract.ts`（另有 `src/player/README.md`）。
`main.ts` 已预留 `bootstrap({ player })` 注入点，**实现满足 `StagePlayer` 即可，无需改窗口层**。

```ts
export interface StagePlayerHost {
  send(event: StageEventMessage): void;   // 发 ACTOR_CLICKED / ACTION_CLICKED / TEXT_DROPPED / SCRIPT_DISMISSED 等
  getScriptId(): string | null;           // 当前 scriptId，点击回传时带上
}

export interface StagePlayer {
  mount(container: StageContainerLike, host: StagePlayerHost): void; // 挂到 #dsh-stage-player，启动一次
  playScript(script: PlayScriptMessage): void;                       // 按 timeline 排程动作帧
  clear(): void;                                                     // 立即清空（PANIC_CLEAR 时调用）
  setSettings?(settings: StageSettings): void;                       // 可选：设置同步（如静音隐藏气泡）
  getHitTargets?(): readonly HitTarget[];                            // 可选：CSS 视口命中矩形兜底
  destroy?(): void;                                                  // 可选：卸载清理
}
```

### 6.1 必须遵守的约定

1. **挂载容器**：窗口层已建好 `#dsh-stage-root > #dsh-stage-player`（`dom.ensureStageDom()`），
   `mount(container, host)` 把角色/气泡/按钮挂进 `container`，CSS 定位铺满舞台根节点。
2. **命中标记（二选一或都做）**，否则穿透轮询识别不到角色、点击会穿透到下层应用：
   - 推荐在角色/气泡/按钮元素上打：
     `data-stage-hit="actor|bubble|quick-action|panel|chrome"`、
     `data-actor="<ActorId>"`、`data-slot="<1..6>"`、`data-target-id="<稳定id>"`；
   - 或实现 `getHitTargets()` 返回 CSS 视口坐标矩形（`HitTarget[]`，坐标口径见 `src/window/types.ts`）。
   - 角色立绘/气泡/按钮之外保持透明且**不打标记**，窗口层会让点击穿透。
3. **不要**自己注册全局热键、不要自己建托盘、不要直接调 Tauri 窗口 API；这些归窗口层。需要发事件一律走 `host.send`。
4. **剧本语义**（PROTOCOL §6.5 / §4.3）：
   - `preempt:'replace'`（缺省）顶掉当前剧本；当前拍 `interruptible === false` 时必须等这一拍播完（最长 `durationMs`）再切；
   - `preempt:'queue'` 排队，建议最多 3 条、超出丢最旧（后端不做队列）；
   - `autoDismissMs` 无交互自动退场（默认 5500ms），退场可发 `SCRIPT_DISMISSED`。
5. 所有方法应幂等且不抛异常（`main.ts` 对 `mount/playScript/clear/setSettings/destroy` 都包了 try/catch，
   播放器异常不会拖垮窗口层与连接，但播放器自身仍应保证不崩）。
6. 角色点击的默认回传已在窗口层 `main.ts` 处理：命中 `data-stage-hit="actor"` 且 `data-actor` 合法时，
   自动发 `ACTOR_CLICKED`（带当前 scriptId）；气泡/快捷按钮的 `ACTION_CLICKED` 等由播放器经 `host.send` 发。

---

## 7. 前端 ↔ 后端连接

- 传输：`src/window/stage-bridge.ts` 用**原生 WebSocket**（无新依赖），默认 `ws://127.0.0.1:17890`（仅回环，无 HTTP 健康检查）。
- 断线重连：`backoff.ts` 指数退避（500ms 起步、15s 封顶、×2、±20% 抖动，random 可注入便于测试）；
  断线期间发送队列上限 20 条，超出丢最旧，避免无限堆积。
- 入站消息全部经 `packages/protocol` 的 guards（`isHelloMessage/isSettingsMessage/isPlayScriptMessage/parseWireMessage`）校验，
  非法消息丢弃并记日志，不抛到定时器链。
- `HelloMessage.capabilities` 必填（协议已冻结）；窗口层只记录能力位，不做强制降级。

---

## 8. Tauri 权限与配置（src-tauri）

`src-tauri/capabilities/default.json` 绑定到 `windows:["main"]`，权限清单：

- `core:default`（已含 `core:window:default` 的**只读** getter：`scale-factor`、`inner/outer-position`、
  `inner/outer-size`、`cursor-position`、`available/current/primary-monitor`、`is-*` 等；以及 `core:menu:default`、`core:tray:default`、`core:app:default`）；
- 显式补的 window 写权限（**不在** default）：
  `core:window:allow-set-ignore-cursor-events`、`allow-set-always-on-top`、`allow-is-always-on-top`、
  `allow-set-position`、`allow-set-size`、`allow-close`；
- global-shortcut 插件：`global-shortcut:allow-register`、`allow-unregister`、`allow-is-registered`。

> 说明：第三方资料对 `allow-is-always-on-top` 是否在 default 内说法不一，这里**显式列出**，
> 即使已在 default 也只是冗余、不会报错。所有标识均已对照官方 ACL 文档与实际 `@tauri-apps/api@2.13.0` d.ts 核对。

`src-tauri/Cargo.toml`：`tauri = { version="2", features=["tray-icon","image-png","image-ico"] }`、
`tauri-plugin-global-shortcut = "2"`、`serde`/`serde_json`。托盘由 JS 侧 `TrayIcon.new` 创建，Rust 侧无需写托盘代码。

---

## 9. 自检：实跑过什么（命令 + 关键输出）

工作目录：`C:\zgl\2agent\dsh-desktop-stage`（PowerShell 7.6.4；本机 Bash 不可用）。

### 9.1 类型检查（实跑通过）

```powershell
npx tsc --noEmit -p packages/stage-overlay/tsconfig.json
# 退出码 tsc-exit=0（2026-12-11 19:29 复跑）
```

> 说明：`tsconfig.json` 的 `include` 是 `src/**/*.ts` 与 `test/**/*.ts`，会一并检查兄弟子代理的
> `src/stage/actor-loader.ts`（已存在）。当前整体 exit 0。若将来因 `src/stage/**` 缺失/未交付而报错，
> 那是角色层交付问题，不是窗口层改动；窗口层自身不 import 该目录。

### 9.2 窗口层单测（实跑全绿）

PowerShell 下任务字面 glob `packages/stage-overlay/test/window-*.test.ts` 不会被展开（会报 No test files found），
需先展开成文件列表再传：

```powershell
$files = Get-ChildItem packages\stage-overlay\test\window-*.test.ts | ForEach-Object { $_.FullName }
npx vitest run @files
```

关键输出（2026-12-11 19:29，vitest 2.1.9）：

```
 ✓ window-backoff.test.ts (5)
 ✓ window-visibility.test.ts (5)
 ✓ window-hit-test.test.ts (10)
 ✓ window-edge-hide.test.ts (6)
 ✓ window-topmost-guard.test.ts (7)
 ✓ window-snap.test.ts (7)
 ✓ window-coords.test.ts (10)
 ✓ window-hotkey.test.ts (10)
 ✓ window-tray-model.test.ts (10)
 Test Files  9 passed (9)
      Tests  70 passed (70)
   Duration  837ms
```

覆盖：坐标换算/多屏选择、命中判定与穿透决策、贴边几何、隐藏状态机、置顶守卫状态机、托盘菜单模型与 reducer、
热键解析/禁用 Alt+Esc/注册分类、退避、可见性。**没有跑根 `npx vitest run` 全量**（后端此刻为红，按要求只跑 window-*）。
兄弟子代理新增的 `actor-loader.test.ts`、`actor-manifest-generator.test.ts` 不在本次显式文件列表内，未运行。

---

## 10. 未验证清单（如实声明，不许当成「已验证」）

1. **Tauri Rust 壳未编译**：本机无 `rustc/cargo`（已实查），`src-tauri/**` 只写代码；
   `Cargo.toml` 版本号未经过 `cargo resolve`，`tauri-plugin-global-shortcut` 未拉取/未编译。
   官方插件页注明该插件要求较新 Rust（页面写 ≥1.94，以实际解析为准）。
2. **Tauri 窗口未运行**：透明、置顶、点击穿透、30ms 轮询、多屏/缩放、贴边滑动、置顶守卫、托盘菜单、
   全局热键注册与触发、降级按钮——**全部未实机验证**（无人值守，未做任何 GUI 点击/UAC）。
3. **前端打包链缺失**：无 `index.html` / vite 配置 / `dist/` / `@tauri-apps/cli`（`node_modules/.bin/tauri` 不存在），
   且本轮不许新增依赖、不许 `npm install`，所以现在无法 `tauri dev/build`。
4. **图标二进制缺失**：`src-tauri/icons/` 为空，但 `tauri.conf.json` 的 `bundle.icon` 引用了
   `32x32.png / 128x128.png / 128x128@2x.png / icon.icns / icon.ico`，需准备源图后用 `tauri icon` 生成
   （`defaultWindowIcon()` 与托盘图标也依赖它）。
5. `core:window:allow-is-always-on-top` 权限标识在官方 ACL 表格抓取片段中未直接显示该行（按命名约定与第三方资料保留并显式列出）；
   若将来编译报「未知权限」，以 `cargo tauri build` 生成的 `gen/schemas/desktop-schema.json` 为准再核。
6. 托盘原生菜单、`TrayIcon.new`、`defaultWindowIcon()` 的实际渲染与点击，需在有 Tauri 运行时后实测。

---

## 11. 需要用户拍板 / 待补（子代理无法自行决定）

1. **「休息一小时」语义**：协议无独立事件，当前映射 `PANIC_CLEAR`（=后端 60 分钟 DND），差异仅本地文案。
   是否接受？若要「只休息不清场 / 自定义时长」，需走协议增量（本轮冻结，不能改 `packages/protocol/**`）。
2. **热键备选**：主 `Ctrl+Alt+Shift+P` 注册失败后，当前**自动试**备选 `Ctrl+Alt+Shift+X`，全败才降级窗口内按钮。
   是否保留自动备选，还是只试主组合、失败即降级？
3. **窗口默认几何**：当前默认「主显示器底部 240 CSS px 舞台条 + 贴边自动隐藏」。是否改为全屏透明覆盖？
   是否需要**跨多显示器铺满整个虚拟桌面**（当前只做单屏选择/换算/贴边，未做跨屏窗口）？
4. **Rust 工具链与新 crate**：`src-tauri` 新增 `tauri-plugin-global-shortcut`（本机无 cargo，未拉取），
   且需要安装 Rust + MSVC Build Tools（系统变更、可能需 UAC，本轮未做）。是否批准安装？
5. **前端打包链与图标**：需 MainAgent/Organizer 决定用 Vite（需新增 devDependency，需用户批准）还是其它方式
   把 `src/main.ts` 打包成 `dist/index.html`，并补齐 `@tauri-apps/cli` 与 `src-tauri/icons/*`，否则 Tauri 窗口无法实际启动。
6. **托盘「退出舞台」**：当前调 `win.close()`（关闭窗口即退出整个 Tauri 应用）。若希望「关窗但驻留托盘」，
   需改为隐藏窗口并在托盘提供「显示」，但这与「不反复 Hide/Show」的约束需要重新界定，待拍板。

---

## 12. 关键文件索引（本地路径）

- 组合根：`packages/stage-overlay/src/main.ts`
- 纯逻辑：`packages/stage-overlay/src/window/{types,coords,hit-test,snap,edge-hide,topmost-guard,visibility,backoff,events,hotkey,tray-model}.ts`
- 薄 glue：`packages/stage-overlay/src/window/{dom,stage-bridge,tauri-window,tauri-tray,tauri-hotkey}.ts`
- 播放器契约：`packages/stage-overlay/src/player/contract.ts`（说明：`src/player/README.md`）
- Tauri 壳：`packages/stage-overlay/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/default.json,src/main.rs,src/lib.rs}`
- 单测：`packages/stage-overlay/test/window-{coords,hit-test,snap,edge-hide,topmost-guard,tray-model,hotkey,backoff,visibility}.test.ts`
- 协议（只读）：`packages/protocol/src/{types,actions,additions}.ts`、`docs/PROTOCOL.md`
- 契约（只读）：`docs/ROUND2-CONTRACT.md`（§0 硬边界、§1 协议增量、§5 任务五、§6 交付）
