//! Prompt Players 窗口层 —— Tauri v2 入口。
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
                use tauri::Manager;
                // 官方插件文档推荐的注册方式（见 https://v2.tauri.app/plugin/global-shortcut/）。
                app.handle()
                    .plugin(tauri_plugin_global_shortcut::Builder::new().build())?;

                if let Some(window) = app.get_webview_window("main") {
                    // 配置里的 decorations:false 在这台机器上没落到 Win32 样式：
                    // 实测窗口仍带 WS_CAPTION|WS_BORDER|WS_DLGFRAME，拖动时 Windows 会画一圈白框。
                    // set_decorations(false) 走的是 Tauri 自己的路径，同样没清掉这几个位，
                    // 所以这里直接改窗口样式位，再 SWP_FRAMECHANGED 让系统重算非客户区。
                    let _ = window.set_decorations(false);
                    strip_window_frame(&window);
                }

                #[cfg(debug_assertions)]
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

/// 把顶层窗口改成真正的无边框弹出窗（WS_POPUP），去掉标题栏/边框/系统菜单。
///
/// 为什么要动 Win32 位：`decorations: false` 与 `set_decorations(false)` 都试过，
/// 在这台 Win11 + 透明窗口的组合上样式里仍留着 WS_CAPTION，Windows 就会画一条 1px 白边。
#[cfg(windows)]
fn strip_window_frame(window: &tauri::WebviewWindow) {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: *mut c_void, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: *mut c_void, index: i32, value: isize) -> isize;
        fn SetWindowPos(
            hwnd: *mut c_void,
            after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }

    const GWL_STYLE: i32 = -16;
    const WS_CAPTION: isize = 0x00C0_0000;
    const WS_THICKFRAME: isize = 0x0004_0000;
    const WS_BORDER: isize = 0x0080_0000;
    const WS_DLGFRAME: isize = 0x0040_0000;
    const WS_SYSMENU: isize = 0x0008_0000;
    const WS_MINIMIZEBOX: isize = 0x0002_0000;
    const WS_MAXIMIZEBOX: isize = 0x0001_0000;
    const WS_POPUP: isize = 0x8000_0000u32 as isize;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let h = hwnd.0 as *mut c_void;
    unsafe {
        let style = GetWindowLongPtrW(h, GWL_STYLE);
        let cleaned = (style
            & !(WS_CAPTION
                | WS_THICKFRAME
                | WS_BORDER
                | WS_DLGFRAME
                | WS_SYSMENU
                | WS_MINIMIZEBOX
                | WS_MAXIMIZEBOX))
            | WS_POPUP;
        SetWindowLongPtrW(h, GWL_STYLE, cleaned);
        SetWindowPos(
            h,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}
