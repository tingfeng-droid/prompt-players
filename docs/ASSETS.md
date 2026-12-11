# 素材清单与许可说明（ASSETS）

> 第二轮任务一交付物（ROUND2-CONTRACT §2）。最近一次刷新：2026-12-11 19:30（UTC+8，对应 manifest `generatedAt = 2026-12-11T11:30:32.147Z`）。
> **素材数量与哈希以 `packages/stage-overlay/src/actors.manifest.json` 为唯一实时来源**；美术目录会持续加帧，本文档 §3 台账只是该时间点的快照，新增/替换动作帧后重跑生成器即可，不必手改本文档数字。
> 本文档只覆盖 `packages/stage-overlay` 的角色素材、清单生成器与角色加载器；
> 窗口层（Tauri）见 `docs/FRONTEND.md`（子代理 D 维护），协议见 `docs/PROTOCOL.md`。

## 0. 一句话结论

- **代码**：根 `package.json` 与 4 个子包 `package.json` 都声明了 `license: "MIT"`（2026-12-11 实查），但**全仓没有任何 LICENSE 文件**（实查 `Get-ChildItem -Recurse -Filter LICENSE*` 排除 node_modules 后为空）。按本轮冻结契约，用户尚未批准添加 LICENSE，本轮**没有也不会**创建它。
- **素材**：`packages/stage-overlay/src/actors/**/*.png` 目前**没有任何独立许可声明**，不能默认随代码按 MIT 授权。在用户拍板素材许可前，这些 PNG 应按「仅内部使用、不随公开仓库分发、不对外授权」对待。
- **清单**：当前盘上 **23 张 PNG**（2026-12-11 19:30 实查，数量会随美术加帧变化）的字节数、SHA-256、尺寸已由扫描生成器写入 `packages/stage-overlay/src/actors.manifest.json`（生成器扫描目录，新增/替换帧后重跑即可，不写封闭清单）。
- **加载器**：`src/stage/actor-loader.ts` 为纯 TS（不碰 `@tauri-apps/api`、不碰 `node:fs`），回退链为「精确动作 → 协议待机帧 → 该角色第一个可用动作 → null」，任何坏输入都不抛异常。

---

## 1. 许可分离：代码 MIT 与素材许可必须分开看

### 1.1 代码许可（MIT 字段已声明，LICENSE 全文缺失）

实查结果（2026-12-11，`package.json` 内 `license` 字段）：

| 位置 | license 字段 |
|---|---|
| 仓库根 `package.json` | MIT |
| `packages/protocol/package.json` | MIT |
| `packages/stage-backend/package.json` | MIT |
| `packages/dsh-plugin-stage/package.json` | MIT |
| `packages/stage-overlay/package.json` | MIT |

但仓库内**不存在 LICENSE / LICENSE.md / COPYING 等任何许可全文文件**（已递归实查，排除 `node_modules`）。`package.json` 里的 `"license": "MIT"` 是 SPDX 标识声明，**不等于**已经附上 MIT 许可证全文；开源发布前需要用户明确批准后，在仓库根补一份 LICENSE 全文（本轮硬约束禁止添加，见 ROUND2-CONTRACT §0）。

### 1.2 素材许可（当前空白，风险最高）

`src/actors/<actorId>/*.png` 是美术定稿目录，**只读**：本轮没有修改、删除或向其中添加任何文件。这些 PNG 与代码是两类客体：

- 代码的 MIT 声明**不自动覆盖**美术素材；素材的版权与授权需要单独说明。
- 现有书面线索只有 `docs/OSS-COMPARISON.md` §4 第 1 行（2026-12-11）的概括：「我们 6 个角色是 **AI 生成的二创风格**」（这里的「6 个」指 6 个角色，不是帧数）。该文档同时把「美术许可与素材清单完全没有」列为开源发布前**唯一的硬阻塞项**（OSS-COMPARISON.md §6、§7.1）。
- 当前 23 张 PNG 文件内**没有任何文本元数据块**（2026-12-11 19:30 用 Node 解析 PNG chunk 全量实查：均无 `tEXt` / `iTXt` / `zTXt`），文件本身不记录生成工具、提示词或上游来源。

**在用户拍板之前**：素材许可状态记为「未声明 / 待确认」，不得在对外发布物中声称素材可自由商用或再分发。建议的分离形态（**仅建议，本轮未创建任何文件**）：

- 代码 LICENSE 全文放仓库根（如 `LICENSE`，MIT）；
- 素材许可单独成文，例如 `packages/stage-overlay/src/actors/ASSET_LICENSE.md`（注意：`src/actors/**` 是只读定稿目录，**不能**把许可文件放进该目录，应放在 `src/actors/` 的上级，如 `packages/stage-overlay/ASSETS-LICENSE.md` 或 `docs/ASSETS-LICENSE.md`）；
- 每个动作帧的来源/生成方式/上游版本通过旁路文件 `src/actors.sources.json` 登记（见 §3），生成器合并进 manifest 的 `source` 字段。

### 1.3 与第三方素材的边界（来自 OSS-COMPARISON.md，非本轮新查）

OSS-COMPARISON.md §5 记录了同类项目的许可雷区：CrossPet 立绘为 CC BY-NC-SA 4.0（非商用 + 相同方式共享）、VPet 内置美术非商用、Mate-Engine 为 AGPL + 素材保留条款、Live2D Cubism Core 为闭源专有许可。结论是：**不拷第三方代码、不搬非商用/AGPL 素材、不引入 Live2D SDK**。本仓库当前 PNG 均为自有目录内的 AI 二创风格定稿，未发现从上述项目拷贝的文件（本轮只做了清单与哈希，未做图像级比对，见 §7）。

---

## 2. 素材清单生成器

### 2.1 文件位置

| 文件 | 性质 | 说明 |
|---|---|---|
| `packages/stage-overlay/scripts/gen-actors-manifest.mjs` | 脚本（本轮新增） | 扫描生成器，ESM，零新增依赖（只用 Node 内置 `node:crypto`/`node:fs` 与已在 workspace 的 `@dsh-stage/protocol`） |
| `packages/stage-overlay/src/actors.manifest.json` | **生成物**（本轮已真跑生成） | 写在 `src/actors/` 目录**之外**，禁止手改；改了素材后重跑脚本覆盖 |
| `packages/stage-overlay/src/actors.sources.json` | 人工旁路文件（**可缺省，当前不存在**） | 登记每帧来源/生成方式/上游版本；生成器合并进 manifest 的 `source` 字段。脚本内不写死任何来源 |

### 2.2 用法

在仓库根 `C:\zgl\2agent\dsh-desktop-stage` 下：

```powershell
# 方式一：package.json 里已有的 npm 脚本（Organizer 预置，未改 package.json）
npm run gen:actors --prefix packages/stage-overlay

# 方式二：直接跑脚本（默认路径相对脚本自身解析，与当前工作目录无关）
node packages/stage-overlay/scripts/gen-actors-manifest.mjs

# 方式三：测试/临时目录用，三个可选位置参数
node packages/stage-overlay/scripts/gen-actors-manifest.mjs [actorsDir] [outFile] [sourcesFile]
```

默认值：`actorsDir = packages/stage-overlay/src/actors`、`outFile = packages/stage-overlay/src/actors.manifest.json`、`sourcesFile = packages/stage-overlay/src/actors.sources.json`。

### 2.3 扫描与输出规则

1. 只扫描 `src/actors/<actorId>/*.png`（一层角色子目录，扩展名大小写不敏感；非 PNG 文件如 `notes.txt` 忽略）。
2. 每个动作帧计算：`file`（相对 manifest 所在目录的 POSIX 路径，如 `actors/claude/idle_saint.png`）、`bytes`、`sha256`、`width`、`height`（直接解析 PNG IHDR；损坏 PNG 宽高记 0，不中断）。
3. `actors.<actorId>.idleAction`：协议内角色取 `IDLE_ACTION_OF[actorId]`（即使对应 PNG 暂缺也如实写协议值，并在 stderr 告警；加载器运行时会回退）；协议外角色取扫描到的第一个动作 id，没有则 `null`。
4. 协议词表来自 `@dsh-stage/protocol` 的 `ACTOR_IDS` / `KNOWN_ACTIONS` / `IDLE_ACTION_OF`，**脚本不维护封闭清单**：
   - 角色目录名不在 `ACTOR_IDS` → 列入 `unknownActors`（字符串数组）与 `unknownActorDetails`（含目录相对路径），**文件照常扫描进 `actors`，不删、不报错退出**；
   - 动作文件名（去 `.png`）不在 `KNOWN_ACTIONS` → 列入 `unknownActions`（去重排序的字符串数组）与 `unknownActionDetails`（含 `actorId/actionId/file`），同样不删不报错。
5. 旁路来源文件存在时合并：`actors.<actorId>.actions.<actionId>.source` = 旁路文件中对应条目（原样保留对象）；不存在则该字段缺省。来源 JSON 损坏时 stderr 告警、按空来源继续，退出码仍为 0。
6. 角色目录缺失、单文件不可读等情况同样告警降级，不中断整体生成；只有输出文件本身无法写入等意外错误才以退出码 1 结束。
7. 每次生成刷新 `generatedAt`（ISO 8601 UTC）与 `schemaVersion: 1`。

### 2.4 新增动作帧的标准流程

1. 把新 PNG 放进 `packages/stage-overlay/src/actors/<actorId>/<actionId>.png`（美术定稿目录，由美术/用户操作；脚本与测试都不往里写）；
2. （可选）在 `src/actors.sources.json` 补该帧来源；
3. 重跑 `npm run gen:actors --prefix packages/stage-overlay`；
4. 检查 stdout 的角色/帧数与 `unknownActors/unknownActions`，确认 manifest 已更新。

不需要改脚本，也不需要改任何封闭列表。

### 2.5 旁路来源文件 `actors.sources.json` 格式（当前可缺省）

推荐形态（嵌套，契约 §2.3）：

```json
{
  "version": 1,
  "actors": {
    "claude": {
      "idle_saint": {
        "source": "来源描述：AI 生成 / 手绘 / 上游项目取帧等",
        "generator": "生成工具与版本，例如 即梦 x.x / Midjourney v? / 手绘软件",
        "upstreamVersion": "上游版本或取帧范围（如适用）",
        "license": "该帧的授权状态与许可名称",
        "note": "其他备注（提示词、重画原因等）"
      }
    }
  }
}
```

生成器也兼容直接以角色 id 为顶层键的扁平形态（`{ "claude": { "idle_saint": { ... } } }`）。**该文件当前不存在**：本轮没有凭印象编造任何来源信息；等用户/美术补录后重跑生成器即可。

---

## 3. 素材台账（快照，非实时）

> **本表是 `manifest.generatedAt = 2026-12-11T11:30:32.147Z`（本地 19:30）的手工快照，共 23 帧。**
> 美术目录持续加帧，**实时数量、bytes、完整 sha256 一律以 `src/actors.manifest.json` 为准**；新增/替换帧后重跑生成器即可，本表可不手工同步。
> 本次快照全部 23 张均为 **256×256、8-bit RGBA（有 alpha 通道）**；下表 sha256 只列前 12 位，完整值在 manifest。

| 角色 | 动作帧（`actors/<角色>/<动作>.png`） | bytes | sha256 前 12 位 | 备注 |
|---|---|---:|---|---|
| claude | `highfive` | 38302 | `f68ebedfe5a2` | |
| claude | `idle_saint` | 37212 | `4a97330e3ed3` | **协议待机帧** |
| claude | `pray_shield` | 37062 | `77ae1f72aac2` | |
| claude | `tea_sip` | 36538 | `6879fbbbdb7e` | |
| deepseek | `idle_rice` | 36687 | `8dda65bbfff4` | **协议待机帧** |
| deepseek | `peek` | 37584 | `392b4fef4044` | |
| deepseek | `rice_alert` | 36473 | `c06239a9bc9a` | |
| deepseek | `swallow_gulp` | 37425 | `45a2f126ddbc` | |
| deepseek | `wave_bye` | 37035 | `842bec6cf4ae` | |
| gemini | `idle_excited` | 47736 | `45ae4358a94d` | **协议待机帧** |
| gemini | `swallow_gulp` | 46818 | `4ad3be1d1154` | |
| gemini | `tail_wag_cheer` | 47905 | `ed453e2ec213` | |
| gpt | `clipboard_calm` | 35696 | `3b9a1d4de76b` | |
| gpt | `clipboard_compare` | 35866 | `4a2f3d8b11c9` | |
| gpt | `idle_clipboard` | 36050 | `1caebe01ecf2` | **协议待机帧** |
| grok | `axe_smirk` | 49463 | `b11afdd9e83b` | |
| grok | `bluff_axe` | 48297 | `95d1062660de` | **协议待机帧**（grok 无 `idle_*`，待机即此动作） |
| grok | `retreat` | 50819 | `2559a83e6ecc` | |
| grok | `sign_mock` | 48058 | `34993094ef1d` | |
| grok | `stick_tongue` | 48388 | `abe08a40d99c` | |
| qwen | `fan_giggle` | 38078 | `aa8bc43ba091` | |
| qwen | `fan_nag` | 38748 | `8f7da0007352` | |
| qwen | `idle_fan` | 37700 | `bd47a4a94cf1` | **协议待机帧** |

### 3.1 来源与生成方式（如实记录：目前查不到逐帧来源）

- **仓库内没有逐帧来源记录**：全仓检索 `素材/来源/生成方式/即梦/Midjourney/手绘/定稿` 等关键词，除本文档与契约外，只有 `docs/OSS-COMPARISON.md` §4 第 1 行的概括「6 个角色是 AI 生成的二创风格」，**没有**记录具体生成工具、提示词、模型版本、上游素材或授权条款。
- **PNG 元数据为空**：23 张文件均无 `tEXt/iTXt/zTXt` 文本块（2026-12-11 19:30 全量实查），无法从文件本身反推生成器。
- **grok 帧的时间线索**：`grok/bluff_axe.png` 修改时间为 18:40:30，比首批 5 张待机帧（18:20:34）晚约 20 分钟，与任务交接中「grok 那张刚重画过但文件名没变」的说法一致；19:10–19:12 又新增了其余 17 张动作帧（本地时间）。重画/新增所用工具与来源均无记录。
- **协议动作覆盖情况（快照，按协议 `ACTOR_ACTIONS` 逐角色比对 manifest）**：
  - claude 已有 4：`idle_saint`/`highfive`/`pray_shield`/`tea_sip`；缺 `wave_bye`/`peek`/`retreat`；
  - deepseek 已有 5：`idle_rice`/`peek`/`rice_alert`/`swallow_gulp`/`wave_bye`；缺 `smoke_think`/`highfive`/`retreat`；
  - gemini 已有 3：`idle_excited`/`swallow_gulp`/`tail_wag_cheer`；缺 `wave_bye`/`peek`/`retreat`；
  - gpt 已有 3：`idle_clipboard`/`clipboard_calm`/`clipboard_compare`；缺 `sign_skip`/`wave_bye`/`peek`/`retreat`；
  - grok 已有 5：`bluff_axe`/`axe_smirk`/`sign_mock`/`stick_tongue`/`retreat`；缺 `wave_bye`/`peek`；
  - qwen 已有 3：`idle_fan`/`fan_giggle`/`fan_nag`；缺 `wave_bye`/`peek`/`retreat`。
  - 注意 `wave_bye`/`peek`/`retreat` 是多角色共享动作 id，目前只在部分角色目录落盘；缺帧时加载器按 §4.2 回退，不会崩。
- 补录方式：按 §2.5 建 `src/actors.sources.json` 后重跑生成器，来源会进入 manifest 每个动作条目的 `source` 字段。

### 3.2 本次刷新核对（2026-12-11 19:30，对比 19:06 旧 manifest）

- 生成器实跑输出：`角色 6 个，动作帧 23 张`，`unknownActors=[]`、`unknownActions=[]`——**新增 17 个动作 id 全部在协议词表内，没有需要进 unknownActions 的帧**。
- 与刷新前 manifest（6 帧）逐键比对：**新增 17、删除 0、同名文件 sha256/bytes 变化 0**，即没有同名文件被替换；首批 6 张待机帧哈希全部不变。
- `IDLE_ACTION_OF` 的 6 个待机帧（claude `idle_saint`、deepseek `idle_rice`、gpt `idle_clipboard`、gemini `idle_excited`、qwen `idle_fan`、grok `bluff_axe`）**全部仍在且哈希与旧 manifest 一致**，前端回退链的第一跳有保障。
- 全量 PNG 实查：23 张均为 256×256、8-bit RGBA、无文本元数据块。

---

## 4. 角色加载器 `src/stage/actor-loader.ts`

### 4.1 边界与约束

- **纯 TS**：只 import `@dsh-stage/protocol`（常量与类型）和生成器产物 `../actors.manifest.json`（JSON import，由打包器内联）；**不 import `@tauri-apps/api`，也不 import `node:fs`**。测试里有静态守卫断言（`test/actor-loader.test.ts`）。
- Node 侧读文件的 helper 单独放在 `src/stage/actor-manifest-file.ts`（`node:fs` 只出现在这个文件，**不要**被 Tauri webview 入口直接打包）；Tauri 侧可由窗口 glue 用 fs 插件读取后注入 `createActorLoader({ readManifest })`。
- 任何输入（`null`/`undefined`/损坏 JSON 文本/未知 actor/未知 action/畸形条目）都**不抛异常**，最坏返回 `null`，由调用方显示占位。

### 4.2 回退链（顺序不可变，契约 §2.4）

1. **精确动作**：`manifest.actors[actorId].actions[actionId]` 存在且 `file` 非空 → `reason: 'exact'`；
2. **协议待机帧**：该角色在 `IDLE_ACTION_OF[actorId]` 中的动作（如 claude→`idle_saint`、grok→`bluff_axe`）在 manifest 中存在 → `reason: 'idle'`；
3. **第一个可用动作**：manifest 中该角色按键顺序（生成器按文件名排序）第一个有合法 `file` 的动作 → `reason: 'first-available'`；
4. **`null`**：以上都不满足（manifest 缺失/损坏、角色不存在、无任何可用帧）→ 调用方显示占位。

未知 actor（不在协议 `ACTOR_IDS`）跳过第 2 步：若 manifest 里有该角色数据，仍可走精确/首个动作；`resolveActorSlot` 对未知 actor 返回 `null`。

### 4.3 导出 API

```ts
// 冻结常量，不要改数值
export const DEFAULT_RENDER_SIZE_PX = 110;

// 站位槽位：内部直接用协议 DEFAULT_SLOT_OF（1 Claude … 6 Grok），未知返回 null
resolveActorSlot(actorId: unknown): 1|2|3|4|5|6 | null;

// 三种等价调用形态（实现做了参数形态兼容）：
resolveActorFrame(actorId, actionId): ResolvedActorFrame | null;              // 用内联默认 manifest
resolveActorFrame(actorId, actionId, manifest): ResolvedActorFrame | null;      // 第三参覆盖；显式 null=缺失
resolveActorFrame(manifest, actorId, actionId): ResolvedActorFrame | null;     // manifest 在前
resolveFrame(manifest, actorId, actionId): ResolvedActorFrame | null;          // 显式核心

// 可注入来源的加载器（Tauri fs / Node 文件 / 测试都可用）
createActorLoader({ manifest?, readManifest? }): {
  resolve(actorId, actionId): ResolvedActorFrame | null;
  resolveSlot(actorId): 1|2|3|4|5|6 | null;
  getManifest(): ActorManifest | null;
  reload(): ActorManifest | null;   // readManifest 抛错时降级为 null，不抛
};

// Node/测试侧文件读取（actor-manifest-file.ts）
readManifestFile(filePath): ActorManifest | null;   // 不存在/损坏 → null
createFileActorLoader(filePath?): ActorLoader;       // 缺省读 src/actors.manifest.json
```

`ResolvedActorFrame` 关键字段：`actorId`、`requestedActionId`、实际命中的 `actionId`、`file`（相对 manifest 的 POSIX 路径）、`entry`（含 bytes/sha256/宽高/source）、`fallback`、`reason`、`slot`。

### 4.4 前端/Tauri 侧接入注意

- manifest 经 JSON import 内联进 bundle，webview 不需要 fs 即可拿到清单；`file` 是相对路径字符串（如 `actors/claude/idle_saint.png`），**不是**可直接 `<img src>` 的 URL。Tauri 窗口层（子代理 D）需要把它映射为可访问的素材 URL（如 `convertFileSrc` 配合 asset 协议，或构建期把 PNG 复制到 dist），这属于窗口/打包层职责，本模块不做。
- 角色定位必须用 `beat.slot`（协议 `DEFAULT_SLOT_OF`），不要在前端自己排位；`resolveActorSlot(actorId)` 是同一映射的导出。
- 渲染尺寸常量 `DEFAULT_RENDER_SIZE_PX = 110` 为契约冻结值，用户尚未拍板修改，本轮未动。

---

## 5. 测试（只跑本任务自己的文件）

测试文件：

- `packages/stage-overlay/test/actor-loader.test.ts`（30 个用例）：常量与 slot 映射、回退链四级、未知 actor/action、manifest 缺失/损坏/畸形条目、三种调用形态、注入式 loader 与 reload、临时目录文件读取、纯模块 import 守卫。其中默认 manifest 相关断言只绑定契约保证长期存在的 6 个待机帧与一个不可能被美术新增的占位动作 id，**不依赖「某动作当前是否已落盘」**，美术目录加帧不会让测试过期。
- `packages/stage-overlay/test/actor-manifest-generator.test.ts`（8 个用例）：在 `os.tmpdir()` 临时目录里用子进程真实执行生成器，覆盖扫描元数据/哈希/宽高、非 PNG 忽略、unknown 只列出不报错、新增帧重跑即生效、sources 嵌套/扁平合并、sources 损坏降级、角色目录缺失降级、待机帧缺 PNG 告警。**没有向 `src/actors/` 写任何测试文件。**

实跑命令（2026-12-11 19:32，仓库根；素材刷新后复跑）：

```powershell
npx tsc --noEmit -p packages/stage-overlay/tsconfig.json
# tsc exit=0

npx vitest run packages/stage-overlay/test/actor-loader.test.ts packages/stage-overlay/test/actor-manifest-generator.test.ts
#  ✓ packages/stage-overlay/test/actor-loader.test.ts (30 tests)
#  ✓ packages/stage-overlay/test/actor-manifest-generator.test.ts (8 tests)
#  Test Files  2 passed (2)
#       Tests  38 passed (38)
```

未跑根目录全量 `npx vitest run`：后端测试此刻因协议新增 `capabilities` 字段为红（归后端子代理修），与本任务无关，避免污染结论。`src/window/**` 由窗口层子代理并行编写；本次 tsc 未报窗口层错误（若后续其文件引入类型错误，归窗口层，不影响本任务的 `src/stage/**` 与测试）。

---

## 6. 需要用户拍板的事项

1. **是否添加代码 LICENSE 全文**：当前 5 个 `package.json` 都写了 MIT 字段但全仓无 LICENSE 文件。本轮按契约不许加；开源发布前需要用户明确批准后补仓库根 `LICENSE`（MIT 全文）。
2. **素材许可与分发范围**：当前 23 张（持续增加中）AI 二创风格 PNG 目前无任何许可声明。需要用户决定：(a) 是否允许随公开仓库开源分发；(b) 是否允许商用；(c) 是否需要核查生成工具（如即梦等）服务条款对生成内容商用/开源的约束；(d) 是否需要补一份独立素材许可文件（建议放 `packages/stage-overlay/ASSETS-LICENSE.md`，不能放进只读的 `src/actors/`）。在拍板前建议按「仅内部使用」对待。
3. **逐帧来源补录**：请美术/用户提供每张图的生成工具、模型版本、提示词或上游来源，填入 `src/actors.sources.json`（模板见 §2.5）后重跑生成器；尤其 `grok/bluff_axe.png` 重画版本的来源与时间。
4. **README 旧表述与现状矛盾（需 Organizer 协调，非本任务改）**：`README.md` 第 37 行与第 184 行仍写「前端 Tauri 舞台代码、角色美术/音效资源不在本仓库」「本仓库不含任何前端代码、立绘、音效」，但 `packages/stage-overlay/src/actors/` 下已有 23 张定稿 PNG（持续增加中）、本轮又新增了 stage-overlay 源码。README 归后端子代理（ROUND2-CONTRACT §4.6），本轮未改，建议由其在 README 隐私/资产段一并更新。

## 7. 未验证 / 没把握的部分

- **Tauri webview 实际打包与运行未验证**：本机没有 rustc/cargo（ROUND2-CONTRACT §0 已实查），无法编译 `src-tauri`，也无法在真实 webview 里验证 JSON import、`file` 路径到 asset URL 的映射与透明窗口渲染；加载器只在 Node/vitest 环境验证。
- **素材版权归属无法从文件本身判定**：本文档只陈述实查事实（无元数据、无来源记录、AI 二创风格的书面概括），不构成法律意见；AI 生成内容的可版权性与平台条款需用户自行核查。
- **透明底只验证到通道层面**：2026-12-11 19:30 全量实查 23 张均为 8-bit RGBA（color type 6，存在 alpha 通道），但没有逐像素检查 alpha 分布与边缘抠图质量；「透明底」的视觉效果以美术定稿为准。
- **未做图像级相似度比对**：没有把 PNG 与 OSS-COMPARISON 提到的第三方素材做像素/感知哈希比对，「未拷贝第三方素材」目前是基于目录来源与人工交接的判断，不是图像比对结论。
- **manifest 哈希是内容哈希**：`sha256` 用于检测素材是否被改动，不代表版权或来源认证。
