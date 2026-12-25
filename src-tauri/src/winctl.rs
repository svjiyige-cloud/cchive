//! 窗口控制命令（从 lib.rs 拆出，2026-11-02 Windows 适配期行数守卫触发）：
//! 前端 invoke 的窗口外观/缩放/Dock 隐藏三件＋js 日志落盘。平台分支都在
//! 各命令的 cfg 上（mobile 空壳保留命令名，防误 invoke 报 unknown）。

use tauri::Manager;

/// 前端错误上报落 dev 日志（黑屏类问题的唯一线索来源）
#[tauri::command]
pub fn js_log(level: String, msg: String) {
    println!("[js:{level}] {msg}");
}

/// 原生窗口外观（titlebar 红绿灯/标题颜色）跟随 app 主题。
/// dark=None 时把窗口 appearance 交还系统——这点至关重要：Some(Light/Dark)
/// 会把 NSWindow appearance 钉死，WKWebView 的 prefers-color-scheme 随之
/// 冻结，系统主题切换时 matchMedia change 不再触发（「开着不跟随」的根因）。
/// 前端跟随系统模式必须传 null 保持 appearance 为 nil
#[tauri::command]
pub fn set_window_theme(app: tauri::AppHandle, dark: Option<bool>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_theme(dark.map(|d| {
            if d {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            }
        }));
    }
}

/// 双击窗口头部（侧栏顶部条）时的最大化/还原。主窗口是 titleBarStyle
/// Overlay（标题栏由前端让位模拟），macOS 系统级的「双击标题栏缩放」
/// 不会落到 web 内容上——由前端显式接手。toggleMaximize 在 macOS 即
/// zoom 语义（充满屏幕但不含菜单栏与 Dock），正是双击标题栏的系统效果
#[cfg(desktop)]
#[tauri::command]
pub fn toggle_maximize(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        // Tauri 2 无 toggle_maximize，按当前态手动切换
        let maxed = w.is_maximized().unwrap_or(false);
        let _ = if maxed { w.unmaximize() } else { w.maximize() };
    }
}

/// mobile 下同名空壳：窗口缩放是桌面概念（maximize 系 API 不在 mobile target）
#[cfg(mobile)]
#[tauri::command]
pub fn toggle_maximize() {}

/// 隐藏 Dock 图标（Accessory）/ 恢复（Regular）。隐藏后菜单栏图标是常驻入口
/// （主窗口点 X 一律隐藏不退出，见 lib.rs 的 on_window_event）。
/// ActivationPolicy 是 macOS 概念——Windows/Linux 空实现（设置项也不渲染，
/// 见前端 platform gate）
#[cfg(all(desktop, target_os = "macos"))]
#[tauri::command]
pub fn set_dock_hidden(app: tauri::AppHandle, hidden: bool) {
    use tauri::ActivationPolicy;
    let _ = app.set_activation_policy(if hidden {
        ActivationPolicy::Accessory
    } else {
        ActivationPolicy::Regular
    });
}

/// 非 macOS 桌面：Dock/ActivationPolicy 不存在（空壳保留命令名，前端不调）
#[cfg(all(desktop, not(target_os = "macos")))]
#[tauri::command]
pub fn set_dock_hidden(_app: tauri::AppHandle, _hidden: bool) {}

/// mobile 下同名空壳：Dock/ActivationPolicy 是 macOS 概念（远程模式前端也不会调它）
#[cfg(mobile)]
#[tauri::command]
pub fn set_dock_hidden() {}
