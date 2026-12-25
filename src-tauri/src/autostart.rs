//! 开机自启（macOS Login Items，桌面专属）：
//! - LaunchAgent 注册由 tauri-plugin-autostart 承担
//!   （~/Library/LaunchAgents/CCHive.plist），这里只做偏好层与 command 包装
//! - 用户显式开关持久化在 ~/.claude/cchive-autostart.json：缺省（键不存在）
//!   ＝默认开启。只有 LaunchAgent 存在性做真值的话，用户关掉后每次启动会被
//!   「默认开启」重新注册——关不掉，所以偏好必须独立落盘（Option<bool> 三态）
//! - dev 实例只写 cchive-autostart-dev.json 且不碰 LaunchAgent（照抄
//!   port-dev 状态隔离惯例），生产实例启动时把系统状态对齐到偏好

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct AutostartPref {
    /// None＝从未显式选择（默认开启）
    #[serde(default)]
    pub enabled: Option<bool>,
}

fn pref_path() -> PathBuf {
    let home = crate::paths::home_str();
    let name = if tauri::is_dev() {
        "cchive-autostart-dev.json"
    } else {
        "cchive-autostart.json"
    };
    PathBuf::from(home).join(".claude").join(name)
}

fn read_pref() -> AutostartPref {
    std::fs::File::open(pref_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default()
}

fn write_pref(p: &AutostartPref) {
    if let Ok(s) = serde_json::to_string_pretty(p) {
        let _ = std::fs::write(pref_path(), s);
    }
}

/// 期望状态：未显式选择 → 默认开启
fn wanted() -> bool {
    read_pref().enabled.unwrap_or(true)
}

/// 启动对齐（setup 阶段，生产实例）：系统 LaunchAgent 状态 ← 偏好。
/// 系统设置里手动删掉的也会补回——app 开关是唯一真值，要关从 app 里关。
/// dev 不碰系统（防 dev 二进制路径注册进 Login Items 污染生产自启）
#[cfg(desktop)]
pub fn setup(app: &tauri::AppHandle) {
    use tauri_plugin_autostart::ManagerExt;
    if tauri::is_dev() {
        return;
    }
    let m = app.autolaunch();
    if m.is_enabled().unwrap_or(false) != wanted() {
        let _ = if wanted() {
            m.enable()
        } else {
            m.disable()
        };
    }
}

#[cfg(desktop)]
#[tauri::command]
pub fn autostart_status(app: tauri::AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    // dev 下系统状态与偏好脱钩，直接回偏好（设置 UI 可验证）
    if tauri::is_dev() {
        return wanted();
    }
    app.autolaunch().is_enabled().unwrap_or(wanted())
}

#[cfg(desktop)]
#[tauri::command]
pub fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    write_pref(&AutostartPref {
        enabled: Some(enabled),
    });
    if tauri::is_dev() {
        return Ok(());
    }
    let m = app.autolaunch();
    if enabled {
        m.enable()
    } else {
        m.disable()
    }
    .map_err(|e| e.to_string())
}

/// mobile 下同名空壳：开机自启是桌面概念（Android 远程客户端不调，
/// 前端按 desktop 裁剪不渲染该设置项）
#[cfg(mobile)]
#[tauri::command]
pub fn autostart_status() -> bool {
    false
}

#[cfg(mobile)]
#[tauri::command]
pub fn set_autostart(_enabled: bool) {}
