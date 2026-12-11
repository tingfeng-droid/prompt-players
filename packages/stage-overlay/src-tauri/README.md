# src-tauri — Tauri v2 窗口层 Rust 壳（第二轮任务五）

> 本目录由「窗口层」子代理交付。**本机没有 rustc/cargo（已实查），这里的 Rust/配置只写代码，
> 未 `cargo fetch`、未编译、未运行。** 下面把「要真正跑起来还缺什么」如实列清。

## 已写内容

| 文件 | 作用 |
|---|---|
| `Cargo.toml` | tauri 2（开 `tray-icon`/`image-png`/`image-ico`）+ `tauri-plugin-global-shortcut` 2 + serde |
| `build.rs` | 标准 `tauri_build::build()` |
| `src/main.rs` | Windows release 隐藏控制台，调用 `dsh_stage_overlay_lib::run()` |
| `src/lib.rs` | 仅注册 `tauri-plugin-global-shortcut` 插件；无自定义 command |
| `tauri.conf.json` | 透明、无边框、置顶、跳过任务栏的 `main` 窗口；`frontendDist: ../dist` |
| `capabilities/default.json` | `core:default` + 显式 window 写权限 + global-shortcut 三权限 |

## 权限为什么这样配（已核对官方 ACL 文档）

- `core:default` 已包含 `core:window:default`（**只读** getter：`scale-factor` /
  `inner-position` / `cursor-position` / `available-monitors` / `current-monitor` /
  `primary-monitor` 等）以及 `core:menu:default`、`core:tray:default`、`core:app:default`。
- 下列**写操作不在** `core:window:default`，必须显式授权，否则 IPC 被 ACL 拒绝：
  - `core:window:allow-set-ignore-cursor-events`（点击穿透，契约点名）
  - `core:window:allow-set-always-on-top` / `allow-is-always-on-top`（置顶守卫）
  - `core:window:allow-set-position` / `allow-set-size`（贴边吸附、底部条布局）
  - `core:window:allow-close`（托盘「退出舞台」）
- 全局快捷键插件默认**全部拒绝**，显式给 `global-shortcut:allow-register/unregister/is-registered`。
- 说明：第三方资料对 `allow-is-always-on-top` 是否在 default 内说法不一；这里**显式列出**，
  即使已在 default 中也只是冗余、不会报错。

## 全局快捷键为什么没装 npm 包

`@tauri-apps/api@2.13.0` 已移除 `global-shortcut` 模块（迁到独立插件
`@tauri-apps/plugin-global-shortcut`），而本轮**不许新增 npm 依赖、不许 npm install**。
因此 `src/window/tauri-hotkey.ts` 直接用已装的 `@tauri-apps/api/core` 的 `invoke` + `Channel`
调插件 IPC：

```
invoke('plugin:global-shortcut|register', { shortcuts: ['Control+Alt+Shift+P'], handler: Channel })
invoke('plugin:global-shortcut|unregister', { shortcuts: ['Control+Alt+Shift+P'] })
```

Rust 侧只需在 `lib.rs` 注册插件（已写），不需要自定义 command。

## 要真正 `tauri dev/build` 还缺什么（本轮无法无人值守补齐）

1. **Rust 工具链**：需安装 rustup + MSVC Build Tools（本机无 rustc/cargo，安装属系统变更且可能要 UAC，未做）。
   官方插件页注明 `tauri-plugin-global-shortcut` 要求较新 Rust（页面写 ≥1.94，以实际 `cargo add` 解析为准）。
2. **Tauri CLI**：`node_modules/.bin/tauri` 与 `@tauri-apps/cli` 当前**不存在**（未装、且不许加依赖）。
3. **前端打包链与入口**：`packages/stage-overlay` 目前**没有 `index.html`、没有 vite 配置、没有 `dist/`**，
   `package.json` 也没有 `dev/build` 脚本。`tauri.conf.json` 的 `frontendDist: "../dist"` 指向尚不存在的目录。
   需要 MainAgent/Organizer 决定用 Vite（需新增 devDependency，需用户批准）还是其它方式把
   `src/main.ts` 打包成 `dist/index.html`。
4. **应用图标二进制**：`icons/` 目录当前为空，但 `tauri.conf.json` 的 `bundle.icon` 引用了
   `icons/32x32.png`、`128x128.png`、`128x128@2x.png`、`icon.icns`、`icon.ico`。
   需准备一张源图后用 `tauri icon <源图>` 生成（`defaultWindowIcon()` 与托盘图标也依赖它）。
5. 以上齐备后，在 `packages/stage-overlay/src-tauri` 执行 `cargo tauri dev`（或仓库根 `npx tauri dev`，
   取决于 CLI 安装位置）才能实测：透明/穿透、托盘菜单、`Ctrl+Alt+Shift+P` 注册与触发、多屏缩放、置顶守卫。

## 未验证清单（如实声明）

- Rust 代码未编译（无 cargo）；`Cargo.toml` 版本号未经过 `cargo resolve` 校验。
- Tauri 窗口未运行；透明、点击穿透、托盘、热键、多屏/缩放、贴边滑动、置顶守卫均**未实机验证**。
- 已验证的只有：纯 TS 逻辑的 vitest 单测（`test/window-*.test.ts`，70 用例）与
  `npx tsc --noEmit -p packages/stage-overlay/tsconfig.json` 类型检查通过。
