# OSS-COMPARISON.md — 同类开源项目对比与建议

> 目的：把 GitHub 上与我们「桌面多 Agent 剧场系统」同类的开源项目拉出来比一比，回答四件事：他们怎么做的、哪些值得抄、哪些坑要避、我们已经比他们强在哪。
> 调研日期：2026-12-11（北京时间）。全程只读，未改任何代码，未 git init，未碰 dsh、计划任务与 `packages/stage-overlay/src/actors/`。

---

## 0. 数据口径（先看这个再看数字）

- **star / 许可证 / 最近提交**：全部由我用 GitHub API 实查（`/search/repositories` 与 `/repos/{owner}/{repo}`），查询时间 2026-12-11 18:03–18:09（+08）。查不到的一律写「未查到」，没有凭印象填的。
- **踩过的取证坑**：GitHub 匿名 core API 每小时 60 次、本机共享出口 IP 很容易被打满；`web.fetch` 走的是旧缓存（CopyQ 曾返回 8790★/2024-11 的过期快照）。本文件的数字以**我最后一轮 search API 实时返回**为准，子代理报告里的数字若与此不同，以本文件为准。
- **仓库改名/迁移**：`block/goose` → `aaif-goose/goose`；`sst/opencode` → `anomalyco/opencode`；`All-Hands-AI/OpenHands` → `OpenHands/OpenHands`；`sindresorhus/active-win` → `sindresorhus/get-windows`；Ditto 官方仓是 `sabrogden/Ditto`（`ditto-cp/Ditto` 不存在）。
- **许可证字段说明**：`NOASSERTION` = GitHub 没识别出标准 SPDX 许可，**不代表没有许可**，开源发布前必须人工读 LICENSE 原文。
- **机制类描述的可信度分两级**：
  - 「**我读了原文**」：CrossPet、dsh-dafeiyu、BongoCat 的 README 是我亲自抓 raw 文件读的。
  - 「**子代理转述**」：其余项目的窗口实现、事件模型、hook 契约来自子代理读 README/文档/issue，**我没有逐条复核**，写进建议时已标注。
- **人日成本**：全部是量级估算，不是实测。

---

## 1. 结论摘要

1. **最像我们的不是桌宠项目，是 CrossPet**（`lokicorvus/crosspet`）：它已经做了「跟着当前 AI CLI 换角色」的桌宠，接了 Claude Code、Codex、**DeepSeek Harness**、OpenCode、Qwen Code 等 8 家以上宿主的钩子，并且在 Windows 实体机上测过 DeepSeek Harness 接入。我们要抄的是它的**钩子契约最小化**和**窗口层做法**，不是它的角色系统——它没有剧本层、没有多角色同台时间轴、没有冷却与禁演。
2. **dsh-dafeiyu 是 dsh 生态里已有的桌宠插件**，做法和我们高度重叠（DSH 插件 + 原生透明置顶窗口 + 会话事件驱动）。它的**素材清单（上游版本/校验值/取帧范围）和代码与素材许可分离**值得我们直接照抄——这恰好是我们目前最薄弱、且开源发布风险最高的一环。
3. **事件桥接这块，全行业都在丢事件**。Goose、MCP、codex 的通知都是 best-effort、无持久化、断线即丢；OpenHands 是唯一做了「事件 id 去重 + REST 回填历史」的。我们的 dsh 薄插件重连后同样会丢事件，这是最值得补的一块。
4. **「局部鼠标穿透」在所有项目里都不是配置项**：CrossPet 是 JS 算命中矩形 + 30ms 轮询光标切 `WS_EX_TRANSPARENT`，Open-LLM-VTuber 是 `setIgnoreMouseEvents(true,{forward:true})` + hover 集合，我们已经确认 Tauri 要轮询 `cursorPosition()-innerPosition()` 再除 `scaleFactor()`——**方向一致，抄的是细节不是结论**。
5. **许可雷区比技术雷区多**：Live2D Cubism Core 是闭源专有许可（带营收门槛），CopyQ/Ditto 是 GPL-3.0，CrossPet 立绘是 CC BY-NC-SA 4.0（非商用），Mate-Engine 是 AGPL + 素材保留条款。我们只要**不拷代码、不引入 Live2D SDK、给 6 个角色补素材许可说明**，风险就可控。

---

## 2. 项目清单（数字均为我实查）

### 2.1 桌面 AI 桌宠 / 透明置顶角色

| 项目 | 仓库 | star | 许可证 | 最近提交 | 一句话 |
|---|---|---|---|---|---|
| CrossPet | https://github.com/lokicorvus/crosspet | 746 | NOASSERTION（README 徽章：**代码 MIT + 立绘 CC BY-NC-SA 4.0**） | 2026-12-10 | 跟着当前 AI CLI 换角色的桌宠，已接 8+ 家 agent 宿主钩子（含 DeepSeek Harness） |
| dsh-dafeiyu | https://github.com/QCYTSN/dsh-dafeiyu | 642 | MIT（API） | 2026-10-29 | DSH 插件启动的桌宠，原生透明置顶窗口，状态来自 DSH 会话事件 |
| BongoCat | https://github.com/ayangweb/BongoCat | 25162 | Apache-2.0 | 2026-10-28 | Rust 原生 Win32 桌宠，键鼠/手柄驱动 Live2D 动作 |
| Open-LLM-VTuber | https://github.com/Open-LLM-VTuber/Open-LLM-VTuber | 15247 | NOASSERTION | 2026-05-15 | Electron + Live2D 的 AI VTuber 桌面端（已约 7 个月无提交） |
| VPet | https://github.com/LorisYounger/VPet | 7370 | Apache-2.0（**内置美术非商用**） | 2026-12-10 | C# WPF 桌宠 + MOD/插件生态，PNG 帧状态×动作矩阵 |
| Mate-Engine | https://github.com/shinyflvre/Mate-Engine | 3990 | NOASSERTION（README 自称 AGPL-3.0 + 素材条款） | 2026-01-20 | Unity + VRM 桌宠（已约 11 个月无提交） |
| AIRI | https://github.com/moeru-ai/airi | 52254 | MIT | 2026-12-11 | AI VTuber / 桌面角色平台，生态最活跃 |

### 2.2 多 agent 编排与状态可视化

| 项目 | 仓库 | star | 许可证 | 最近提交 | 一句话 |
|---|---|---|---|---|---|
| OpenHands | https://github.com/OpenHands/OpenHands | 95335 | MIT | 2026-12-11 | 事件溯源 agent 运行时，append-only 事件日志 + WS 实时 + REST 历史 |
| AutoGen | https://github.com/microsoft/autogen | 61986 | CC-BY-4.0（API 字段） | 2026-11-12 | **已归档（archived=true）**，不要作为依赖或范式来源 |
| CrewAI | https://github.com/crewAIInc/crewAI | 61731 | MIT | 2026-12-11 | 角色化多 agent + Flow，单例事件总线 + 生命周期事件 |
| LangGraph | https://github.com/langchain-ai/langgraph | 46161 | MIT | 2026-12-11 | 图式编排 + 多通道 stream + 检查点/时间旅行 |
| AgentScope | https://github.com/agentscope-ai/agentscope | 37432 | Apache-2.0 | 2026-12-10 | 阿里多 agent 平台，MsgHub 广播 + Hook 拦截 |
| Langfuse | https://github.com/langfuse/langfuse | 38496 | NOASSERTION（核心 MIT + ee 专有） | 2026-12-11 | agent 追踪/时间轴 UI，OTel 原生 |
| AgentOps | https://github.com/AgentOps-AI/agentops | 6000 | MIT（SDK） | 2026-06-25 | 会话录制/回放 SDK，看板在云端（已约 5.5 个月无提交） |

### 2.3 agent harness 插件与事件桥接

| 项目 | 仓库 | star | 许可证 | 最近提交 | 一句话 |
|---|---|---|---|---|---|
| opencode | https://github.com/anomalyco/opencode | 232406 | MIT | 2026-12-11 | TS 插件 + 内部事件总线 + HTTP/SSE 对外 |
| codex | https://github.com/openai/codex | 137940 | Apache-2.0 | 2026-12-11 | hooks/hooks.json + JSONL 事件 + 信任闸门 |
| Zed | https://github.com/zed-industries/zed | 96696 | NOASSERTION（**未查到标准 SPDX，发布前必须人工核**） | 2026-12-11 | WASM 沙箱扩展 + 扩展 API 版本协商 |
| Cline | https://github.com/cline/cline | 72176 | Apache-2.0 | 2026-12-10 | 磁盘可执行 hook（stdin JSON / stdout 决策），fail-open |
| Goose | https://github.com/aaif-goose/goose | 57539 | Apache-2.0 | 2026-12-11 | MCP 扩展 + 磁盘 hooks，12 个生命周期事件 |
| MCP 规范 | https://github.com/modelcontextprotocol/modelcontextprotocol | 9888 | NOASSERTION（README 称 MIT） | 2026-12-11 | initialize 握手协商版本与能力位 |
| OTel GenAI 语义约定 | https://github.com/open-telemetry/semantic-conventions-genai | 605 | Apache-2.0 | 2026-12-11 | gen_ai.* / agent.* 事件命名标准（全标 Development） |

### 2.4 传感器与时间轴演出

| 项目 | 仓库 | star | 许可证 | 最近提交 | 一句话 |
|---|---|---|---|---|---|
| PowerToys | https://github.com/microsoft/PowerToys | 142084 | MIT | 2026-12-11 | 官方 Windows 增强套件：窗口事件、热键、透明覆盖层、模块进程隔离 |
| Maccy | https://github.com/p0deje/Maccy | 22659 | MIT | 2026-12-06 | macOS 剪贴板历史，轮询 `changeCount` 两级去重 |
| CopyQ | https://github.com/hluk/CopyQ | 12788 | **GPL-3.0** | 2026-12-08 | 跨平台剪贴板管理器，Qt 剪贴板信号事件驱动 |
| Ditto | https://github.com/sabrogden/Ditto | 7634 | **GPL-3.0** | 2026-10-01 | Windows 原生剪贴板历史，Win32 剪贴板事件监听 |
| get-windows | https://github.com/sindresorhus/get-windows | 926 | MIT | 2026-10-31 | 前台窗口元数据，**原生 C++ addon（需编译）** |
| iohook | https://github.com/wilix-team/iohook | 1258 | MIT | 2025-02-21 | 全局键鼠低级钩子（**已停更约 22 个月**） |
| Theatre.js | https://github.com/theatre-js/theatre | 13303 | Apache-2.0 | 2024-08-14 | Web 时间轴动画（**公开仓已停滞约 28 个月**） |
| Ren'Py | https://github.com/renpy/renpy | 7143 | API 字段为空（官方 README 载 MIT） | 2026-12-11 | 视觉小说/对话演出引擎，剧本节拍 + 队列 + 打断 |
| Inochi2D | https://github.com/Inochi2D/inochi2d | 1905 | BSD-2-Clause | 2026-11-25 | 开源 2D 木偶动画（Live2D 的开源替代方向） |
| Live2D Cubism Web | https://github.com/Live2D/CubismWebFramework （Samples：https://github.com/Live2D/CubismWebSamples ） | 237 / 404 | **NOASSERTION，自定义专有许可** | 2026-04-02 | Live2D 渲染运行时；**Core 闭源专有 + 营收门槛** |
| Tauri | https://github.com/tauri-apps/tauri | 113622 | Apache-2.0 | 2026-12-11 | 我们的前端外壳 |

---

## 3. 重点对比（只展开真正相关的）

### 3.1 CrossPet —— 最接近的同类（**我读了 README 原文**）

- **它解决什么**：一个常驻桌面的角色，跟着你当前在用的 AI CLI 干活——换成哪家的模型就换成哪家的角色。已接 Claude Code、Codex、**DeepSeek Harness**、OpenCode、Qwen Code、Kimi Code、TRAE、WorkBuddy、ZCode、Hermes Agent、CC GUI 等。
- **钩子契约（最值得抄）**：README 反复强调「钩子只拿到事件名、工具名、当前模型名（部分带会话 id），**不保存、不转发对话内容**；不读登录凭据，所以也不显示额度」。状态写到本机状态目录（Windows `%LOCALAPPDATA%\CrossPet\state`）。
- **实测范围**：README 写明在 Windows 11 ARM64 虚拟机 + Windows 10 x64 实体机测过透明显示、拖动、置顶、托盘、右键菜单、设置窗口、全屏隐藏、快捷键隐藏、跟随前台程序换角色、**Codex 与 DeepSeek Harness 接入**。
- **省电**：空闲 30 秒特效淡出（闲时约 1% CPU）；电池模式特效 30fps、闲 10 秒停，人物动作照旧。
- **Linux**：Wayland 用 `gtk-layer-shell` 做像素级点击穿透。
- **多桌宠**：来自社区 PR #33（认不出来源的会话怎么算、很久没动静的会话怎么处理）。
- **它踩过的坑（有 issue 编号）**：
  - #48：Windows 偶尔弹 `git.exe` 0xc0000142 错误窗口，根因是 CrossPet **强行结束 Codex**；修法是先让它自己退出。
  - #45：没装 Git Bash 时钩子会拦住 Claude 读文件。
  - #44：Claude Code 增强版 mod 一直显示「还没收到过它的消息」。
- **它没有的**：剧本/时间轴层、多角色同台、冷却与免打扰、高危禁演、真假话人设滤镜。它的「多桌宠」是多个独立会话各演各的，不是我们这种 6 人同台对戏。
- **我们要小心的**：立绘是 CC BY-NC-SA 4.0（非商用 + 相同方式共享），**一个像素都不能搬**。

### 3.2 dsh-dafeiyu —— dsh 生态里已有的桌宠（**我读了 README 原文**）

- **它解决什么**：由 DSH 插件启动、随 DSH 一起退出的桌宠；透明、无边框、始终置顶的原生窗口；状态来自 DSH 会话事件；**不读屏幕**，推理强度与进度只显示上游实际提供的信息。
- **隐私纪律**：API Key、登录凭据、上游原始错误**不会进入余额页面、角色消息或事件流**。
- **动作模型（值得抄）**：点击动作**完整播完**再回到任务状态；**新任务可立即打断装饰动作**；拖拽期间只播悬空姿势，松手后完整落地。
- **素材纪律（最值得抄）**：16 组动作、3444 帧、412×344 画布、24fps 透明 WebP；**清单记录上游版本、视频校验值和取帧范围**；代码与素材**分许可证**（`ASSET_LICENSE.md` + 素材来源许可证 + `LICENSE`），旧素材放 `legacy/` 不随包分发。
- **版本演进里能看到它踩过的坑**：0.1.19 Helper 冷启动诊断、0.1.20 透明区域点击穿透、0.1.21 跨显示器拖动与菜单设置兜底、0.1.22 审批提示音与场景开关。
- **和我们的根本差异**：它是 **DSH 插件**，DSH 不在桌宠就不在；我们是**独立进程**，dsh 挂了剧场还在（只是没有 agent 战况）。

### 3.3 BongoCat（**README 我读了；窗口实现细节是子代理转述，未复核**）

- Rust 原生 Win32 + Live2D5，Apache-2.0。子代理称其窗口用 `WS_POPUP` + `NOACTIVATE`，穿透靠 `LAYERED|TRANSPARENT` + hover 状态机轮询光标，隐藏时整窗穿透，置顶需反复补；issue 里有混 DPI 漂移、hover 需要 force_move、OBS 抓屏黑屏。
- **对我们的意义**：它证明「Rust/Win32 原生窗口 + 轮询 hover」这条路能走通，但它没有 AI/agent 接入，也没有时间轴，参考价值主要在窗口层与 DPI 坑。

### 3.4 OpenHands —— 事件模型最值得学（**子代理转述，未复核**）

- append-only 不可变事件日志（id / timestamp / source，人/agent/环境分开），WS 实时推送 + REST 历史分页，**客户端按 id 去重、增量合并，断线靠 REST 补历史**；WS 单消息 16MiB 上限，超限 close 1009。
- 风险分级 LOW/MED/HIGH/UNKNOWN + ConfirmRisky，HIGH 暂停待确认，决策入审计。
- 踩过的坑：V0 的 pub/sub 因线程/异步顺序积债，V1 重写；损坏的事件文件曾导致无法重开。
- **对我们的意义**：我们的 `FactEvent` 已经有 `id` 和 `source`，但**没有落盘、没有序号、断线不补**——这正是它解决过的问题。

### 3.5 Goose / Cline / codex —— 插件契约的三种形态（**子代理转述，未复核**）

- **Goose**：MCP 扩展 + 磁盘 `hooks.json`；hook 是子进程、stdin 收 JSON、matcher 正则、**失败/超时只记日志不崩宿主（fail-open）**；但事件 best-effort 不持久、慢 hook 会阻塞到超时；**事件表里没有子代理事件**。
- **Cline**：`.clinerules/hooks/<事件名>` 可执行文件，stdin JSON、stdout `{cancel, contextModification, errorMessage}`，fail-open；有固定 base 字段（clineVersion / taskId）。第三方文档称 Windows 上禁用 hook 执行（官方未证实）。
- **codex**：hooks 需按定义 hash **人工信任**才执行；`exec --json` 输出 JSONL；hooks 含 `SubagentStart/Stop`；`transcript_path` 明确声明非稳定接口。
- **对我们的意义**：我们的薄插件已经是「fail-open + 静默跳过 + 不抛回宿主」，方向一致；**该补的是固定 base 字段（宿主版本/会话 id/事件序号）和信任闸门**。

### 3.6 MCP / Zed —— 版本协商（**子代理转述，未复核**）

- MCP：initialize 握手协商 `protocolVersion` + capabilities，不匹配返回 supported 列表让客户端选版重试；但 `notifications/*` 单向、**无投递保证、无重放**。
- Zed：WASM 沙箱扩展，`extension.toml` 声明 API 版本，宿主多代 API 并存；API 从 0.0.1 到 0.7.0 共 12 版、**7 次 breaking**。
- **对我们的意义**：我们的 `HELLO` 已经有 `protocolVersion`，但**没有能力位**。dsh 是 nightly，事件随时改名——能力位 + 缺失静默跳过是唯一稳妥的做法。

### 3.7 传感器侧（**子代理转述，未复核**）

- **CopyQ / Ditto**：事件驱动（Qt 剪贴板信号 / Win32 `WM_CLIPBOARDUPDATE`），不是轮询；都是 **GPL-3.0**，只能看思路不能拷码。剪贴板被独占时 `OpenClipboard` 失败需重试。
- **Maccy**：Timer 轮询 `NSPasteboard.changeCount`（README 载默认 500ms），**变化才读全文**——两级去重。
- **get-windows**：原生 C++ addon（node-pre-gyp 编译），issue 里有 Node/Electron 版本崩溃、打包 `spawn ENOTDIR`；多屏 DPI 坐标要自己处理。
- **iohook**：全局低级钩子，**停更约 22 个月**，杀软误报、需要编译、钩子超时会被系统摘除。
- **PowerToys**：`SetWinEventHook` 窗口事件 + `RegisterHotKey` + 透明置顶覆盖层 + 模块独立进程；权限/DPI 感知/杀软共存是它的主要成本。

### 3.8 时间轴/演出侧（**子代理转述，未复核**）

- **Theatre.js**：Sequence → Track → Keyframe，`position/play/seek/rate`，多轨并发，可 stop/seek 打断。**公开仓 2024-08 后无推送**，只抄数据模型不绑定。
- **Ren'Py**：`.rpy` 脚本 label/say/menu 顺序执行 + ATL 关键帧 + 转场，`call/jump` 可打断，立绘与气泡同步。MIT，但引擎太重，只抄范式。
- **Inochi2D**：BSD-2-Clause 的开源 2D 木偶动画，是 Live2D 的开源替代方向。
- **Live2D Cubism**：**Core 闭源专有许可**，子代理称年营收超过 1000 万日元须取 Release License；不是 OSI 开源。我们是 PNG 差分图，用不到它的 SDK——**保持这个决定**。

---

## 4. 值得抄的（按价值/成本排序）

| # | 做法 | 出处 | 落到我们哪 | 成本 | 价值 |
|---|---|---|---|---|---|
| 1 | **素材清单 + 许可分离**：每个动作 PNG 记上游来源、版本、校验值、取帧范围；代码 MIT 与素材许可分开写，旧素材隔离 | dsh-dafeiyu（我读了原文） | `packages/stage-overlay/src/actors/` 旁加 `manifest.json` + `ASSET_LICENSE.md`；README 补素材许可段 | ~1 人日 | **高**。我们 6 个角色是 AI 生成的二创风格，开源发布最大的法律风险就在这；现在完全没有素材许可说明 |
| 2 | **钩子契约最小化写进协议**：只转发事件名/工具名/真实字段，**不保存不转发对话内容、凭据、上游原始错误**；状态只写本机状态目录 | CrossPet（我读了原文） | `packages/dsh-plugin-stage`（字段白名单）+ `docs/PROTOCOL.md` + README 隐私声明 | ~0.5–1 人日 | **高**。我们已经这么做了，但没写死、也没写进文档；写死之后可以理直气壮说「不碰对话内容」 |
| 3 | **事件 id 去重 + 断线回填**：插件给每条事实带单调序号，后端落盘最近 N 条，重连后按序号补齐 | OpenHands（子代理转述） | `dsh-plugin-stage/src/bridge.ts` + `stage-backend/src/bridge` + `server` | ~3–5 人日 | **高**。现在后端重启或断线，dsh 战况直接丢，用户只会看到「突然安静了」 |
| 4 | **动作优先级与打断语义进协议**：现在 `TimelineBeat` 只有 `atMs/durationMs`，剧本被新剧本顶掉时前端各自决定 | dsh-dafeiyu（点击动作播完再回状态、新任务可打断装饰动作）+ Live2D motion 优先级（子代理转述） | `packages/protocol` 加 `interruptible` / `priority` 语义；`timeline-player` 实现 | ~2–3 人日 | **中高**。6 人同台时打断规则不一致会显得乱 |
| 5 | **能力位握手**：`HELLO` 增加 `capabilities`（支持哪些 `StageMode` / `quickAction` / 传感器），前端与插件按能力降级 | MCP + Zed（子代理转述） | `packages/protocol/src/additions.ts` + `server` | ~2 人日 | **中**。dsh 是 nightly，事件改名时靠能力位静默降级而不是崩 |
| 6 | **高危事件审计落盘**：红线触发时写一条不含对话内容的审计记录（时间、事实 id、hazard、剧本 id） | OpenHands（子代理转述） | `stage-backend` 新增 `audit.ts` | ~1–2 人日 | **中**。我们已经有红线判定，但事后查不到「什么时候拦过什么」 |
| 7 | **窗口层按 CrossPet 的细节落地**：命中矩形由 JS 算、30ms 轮询光标切穿透、**不要反复 Hide/Show（改透明度 0 + 穿透）**、置顶被系统降级后定时补 | CrossPet + BongoCat（细节为子代理转述） | Tauri 窗口层 / `slot-manager` | ~5–8 人日 | **高**（前端还没做，这本来就是必做项） |
| 8 | **空闲省电**：空闲 30 秒停特效、电池模式降帧 | CrossPet（我读了原文） | `timeline-player` 停 rAF / 降帧 | ~1–2 人日 | **中**。桌宠常驻，功耗是长期体验 |
| 9 | **两级去重**：先比轻量指纹（`changeCount` 之类）再读全文 | Maccy / CopyQ（子代理转述） | `sensors/clipboard.ts` | ~0.5–1 人日 | **中低**。我们已经是 SHA-256 全文哈希，收益主要是省 CPU |
| 10 | **不要强行杀子进程**：先让它自己退出 | CrossPet #48（我读了原文） | `server.stop()` / 传感器 `stop()` 的宽限逻辑 | ~0.5 人日 | **中**。我们后端 stop 有 800ms 宽限后 terminate，**但绝不能对 dsh 用这套** |

---

## 5. 该避的坑

1. **不要引入全局键鼠低级钩子**（iohook 类）：杀软误报、需要编译、钩子超时会被系统摘除、已停更约 22 个月。我们现在只用只读 Win32（剪贴板/前台窗口/空闲时间），**保持**。
2. **不要引入原生编译型 npm 依赖**（get-windows 类）：Node/Electron 版本升级会崩、打包 `spawn ENOTDIR`。我们的传感器走常驻 PowerShell 子进程，零原生依赖——这是已经避开的一个坑。
3. **不要碰 Live2D Cubism SDK**：Core 闭源专有 + 营收门槛，不是 OSI 开源，打包进开源仓库有合规风险。我们是 PNG 差分图，不需要它。
4. **不要抄 GPL 代码**（CopyQ、Ditto 都是 GPL-3.0），**不要搬非商用/AGPL 素材**（CrossPet 立绘 CC BY-NC-SA 4.0、VPet 内置美术非商用、Mate-Engine AGPL + 素材保留条款）。
5. **不要把 AutoGen 当范式来源**：仓库已归档（archived=true），API 许可证字段是 CC-BY-4.0，代码许可需逐文件核。
6. **不要依赖停滞项目**：Theatre.js 公开仓 2024-08 后无推送、AgentOps 约 5.5 个月未更新且看板在云端、Open-LLM-VTuber 约 7 个月无提交、Mate-Engine 约 11 个月无提交。**时间轴数据模型可以抄，运行时不要绑定**。
7. **Electron/Wayland 上穿透可能 no-op**（Open-LLM-VTuber 的 issue），拖拽/菜单/按下期间要保留交互——我们用 Tauri + Windows，暂不涉及，但跨平台时要重新评估。
8. **多屏混 DPI + 置顶被系统降级**：BongoCat 有混 DPI 漂移 issue，CrossPet 明说多屏混缩放未测，dsh-dafeiyu 专门发了一版做跨显示器拖动。**这是桌宠类项目最集中的一类 bug**。
9. **别学 CrossPet 读别的应用的会话文件**（它为了拿模型名会读 Qoder 会话文件末尾）：与我们「不注入、不 Hook、不读第三方本地库」的边界冲突，**不要跟进**。
10. **事件风暴**：CrewAI 单例总线、OpenHands 损坏事件文件、Goose 慢 hook 阻塞主循环。我们已经有 60 秒去重 + 冷却锁 + 分桶，**继续守住**。

---

## 6. 我们已经比他们强的地方（不凑数）

1. **有剧本/时间轴层 + 导演引擎**：选角、冷却锁、免打扰、去重、高危禁演红线，产出的是 6 人同台的对戏时间轴。CrossPet、VPet、BongoCat、dsh-dafeiyu 都是「状态 → 动作」的映射，**没有一个有剧本层**。
2. **事实底座 + 模板保真**：台词里的文件名/行号/数字只能来自 `FactEvent.fields`，缺字段走中性措辞；grok 造谣是显式设计并带 `isBluff` 标记。别人家的角色台词是自由文本，没有事实约束。
3. **后端是独立进程，dsh 缺席能降级**：dsh-dafeiyu 随 DSH 一起退出；我们 dsh 不在时剧场照常（只是没有 agent 战况）。
4. **协议有 JSON Schema + 运行时 guards + 100 个自动化测试**：桌宠类项目普遍没有协议层和测试。
5. **传感器零原生依赖**：常驻 PowerShell 子进程做只读 Win32 读取，避开了 get-windows 那类 ABI/打包坑。
6. **隐私边界写死在架构里**：不注入、不 Hook、不读第三方客户端内存与数据库、不做自动备份。

**同时也要承认我们比他们弱的地方**（这决定建议的优先级）：
- **美术许可与素材清单完全没有**（CrossPet、dsh-dafeiyu 都做了，我们没有）。
- **只支持 dsh 一家宿主**；CrossPet 已接 8+ 家，且在 Windows 实体机上测过 DeepSeek Harness。
- **事件不落盘、断线不补**；OpenHands 早就解决了。
- **前端还没做**：穿透、贴边、置顶守卫、功耗都还没落地，而这些正是同类项目踩坑最集中的地方。
- **dsh 薄插件未实机验证**（按约束没装进 dsh）。

---

## 7. 建议先做的 3–5 条

1. **补素材清单与许可分离**（~1 人日）：给 `packages/stage-overlay/src/actors/` 加 `manifest.json`（每个 PNG 的来源/生成方式/校验值）和 `ASSET_LICENSE.md`，README 写清代码 MIT 与素材许可分开。**这是开源发布前唯一的硬阻塞项**，而且 CrossPet/dsh-dafeiyu 已经把模板摆在那。
2. **把「不转发对话内容/凭据/原始错误」写死进插件与协议**（~0.5–1 人日）：插件加字段白名单，PROTOCOL 与 README 各加一段。成本极低、对外说服力最高。
3. **事件序号 + 断线回填**（~3–5 人日）：插件带单调序号，后端落盘最近 N 条，重连补齐。这是我们和 OpenHands 差距最大、且用户能直接感知（战况不再突然消失）的一条。
4. **协议补动作打断语义 + `HELLO` 补能力位**（~4–5 人日）：前者让 6 人同台不乱，后者让 dsh 改名时静默降级。
5. **前端窗口层按 CrossPet 的细节做**（~5–8 人日，本来就是必做项）：命中矩形 + 30ms 光标轮询切穿透、**不要反复 Hide/Show**（改透明度 0 + 穿透）、置顶被降级后定时补、多屏 DPI 单独处理。

---

## 8. 未验证 / 未查到

- **未查到**：Zed 的标准 SPDX 许可证（API 为 NOASSERTION）；Ren'Py 的 API license 字段为空（MIT 依据是官方 README 原文）；MCP 规范仓库的 API license 字段为 NOASSERTION（README 称 MIT）。
- **子代理转述、我未逐条复核**：BongoCat 的窗口实现细节、VPet 的 Hook 细节、OpenHands 的事件模型与风险分级、Goose/Cline/codex 的 hook 契约、MCP/Zed 的版本协商细节、OTel GenAI 的命名、Maccy 的 500ms 间隔、CopyQ/Ditto 的事件驱动机制、PowerToys 的 `SetWinEventHook`、Live2D 的营收门槛、Inochi2D/Theatre/Ren'Py 的模型细节。
- **未在本机验证**：任何项目的实际运行行为（只读了 README 与 API 元数据，没有编译或运行它们）。
- **人日成本**：全部为量级估算。
