// 防止 Windows release 构建弹出控制台窗口（Tauri 标准写法）。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    dsh_stage_overlay_lib::run();
}
