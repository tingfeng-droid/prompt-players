//! DSH 剧场舞台窗口层 —— Tauri v2 入口。
//!
//! 本文件只注册全局快捷键插件；窗口/托盘/穿透/置顶守卫等逻辑都在前端
//! `packages/stage-overlay/src/window/**` 与 `src/main.ts`，Rust 侧不写业务命令。
//!
//! 全局快捷键插件的 JS 调用走 `plugin:global-shortcut|register` IPC + Channel，
//! 因此这里只需 `Builder::new().build()` 注册插件，不需要自定义 command/handler。
//!
//! 排障：设环境变量 `DSH_STAGE_DEBUG=1` 启动，debug 构建会打开 devtools。
//! 舞台是透明无边框窗口，没有可见的右键入口，不设这个开关就只能靠截图猜。
//! 要在 release 产物上排查前端，用 `npm run preview -- --port 1420` 起静态服务，
//! 再跑 debug 版 exe（它按 devUrl 连 1420），即可加载生产 bundle 并带 devtools。

// 只有 debug 构建会用到（release 不带 devtools），加 cfg 避免 dead_code 警告。
#[cfg(debug_assertions)]
fn debug_enabled() -> bool {
    std::env::var("DSH_STAGE_DEBUG").ok().as_deref() == Some("1")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            #[cfg(desktop)]
            {
                // 官方插件文档推荐的注册方式（见 https://v2.tauri.app/plugin/global-shortcut/）。
                app.handle()
                    .plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
            }
            #[cfg(debug_assertions)]
            {
                // trait 只在调试分支用到，放进块内避免 release 构建的 unused import 警告。
                use tauri::Manager;
                if debug_enabled() {
                    if let Some(window) = app.get_webview_window("main") {
                        window.open_devtools();
                    }
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running DSH stage overlay");
}
