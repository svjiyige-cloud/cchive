//! 全局终端窗口（label "term"）＋全局快捷键＋设置持久化：
//! - 独立配置 ~/.claude/cchive-term.json：{ shortcut, dir }——快捷键必须
//!   app 启动即可注册（Rust 单一数据源），不进前端 localStorage
//! - toggle 三态：无窗创建／可见隐藏／隐藏显示聚焦；红灯＝真关闭，
//!   CloseRequested 时先杀该窗口的 PTY 再放行（lib.rs 转发）
//! - 新窗首帧色三层治理与主窗口同款（hidden 创建→设色→show），titleBar
//!   用系统默认（红绿灯原位，内容无需让位 padding）

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// 终端窗口 label（capabilities 已授权）
pub const WIN: &str = "term";
/// 该窗口 PTY 的固定终端 id（与前端 TerminalStandalone 约定一致）
pub const TERM_ID: &str = "termwin";
/// 默认全局快捷键：Ctrl+`（与 VS Code 开终端同款，macOS 无系统冲突）
const DEFAULT_SHORTCUT: &str = "Control+Backquote";

fn default_shortcut() -> String {
    DEFAULT_SHORTCUT.into()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct TermCfg {
    #[serde(default = "default_shortcut")]
    pub shortcut: String,
    /// 全局终端起始目录；空＝默认规则（~/dev 存在用之，否则 $HOME）。
    /// 存用户输入原值（可含 ~ 前缀），resolve_dir 负责展开与兜底
    #[serde(default)]
    pub dir: String,
}

fn cfg_path() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home).join(".claude").join("cchive-term.json")
}

fn read_cfg() -> TermCfg {
    std::fs::File::open(cfg_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or(TermCfg {
            shortcut: default_shortcut(),
            dir: String::new(),
        })
}

fn write_cfg(c: &TermCfg) {
    if let Ok(s) = serde_json::to_string_pretty(c) {
        let _ = std::fs::write(cfg_path(), s);
    }
}

fn expand_tilde(p: &str) -> PathBuf {
    crate::paths::expand_tilde(p)
}

/// 全局终端实际生效目录：配置值存在用之，否则 ~/dev 存在用之，最后 $HOME
pub fn resolve_dir() -> String {
    let c = read_cfg();
    if !c.dir.is_empty() {
        let d = expand_tilde(&c.dir);
        if d.is_dir() {
            return d.to_string_lossy().into_owned();
        }
    }
    let dev = expand_tilde("~/dev");
    if dev.is_dir() {
        return dev.to_string_lossy().into_owned();
    }
    crate::paths::home_str()
}

/// setup 阶段注册配置里的快捷键；失败不崩（println 留线索，设置里可改）
#[cfg(desktop)]
pub fn init(app: &AppHandle) {
    if let Err(e) = register(app, &read_cfg().shortcut) {
        println!("[termwin] 全局快捷键注册失败（{e}），可在设置中重配");
    }
}

#[cfg(desktop)]
fn register(app: &AppHandle, s: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let sc: tauri_plugin_global_shortcut::Shortcut = s
        .try_into()
        .map_err(|_| format!("快捷键字符串无法解析：{s}"))?;
    app.global_shortcut()
        .register(sc)
        .map_err(|e| format!("{e}"))
}

/// 快捷键三态：无窗创建／可见隐藏／隐藏显示聚焦
#[cfg(desktop)]
pub fn toggle(app: &AppHandle) {
    match app.get_webview_window(WIN) {
        Some(w) => {
            if w.is_visible().unwrap_or(false) {
                let _ = w.hide();
            } else {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
        None => {
            if let Err(e) = create_window(app) {
                println!("[termwin] 终端窗口创建失败：{e}");
            }
        }
    }
}

#[cfg(desktop)]
#[cfg(desktop)]
fn create_window(app: &AppHandle) -> tauri::Result<()> {
    use tauri::webview::WebviewWindowBuilder;
    use tauri::WebviewUrl;
    let w = WebviewWindowBuilder::new(app, WIN, WebviewUrl::App("index.html#/term".into()))
        .title("CCHive 终端")
        .inner_size(880.0, 540.0)
        .min_inner_size(420.0, 240.0)
        // 首帧灰屏治理：hidden 创建，设完三层底色才 show（同 lib.rs 主窗口块）
        .visible(false)
        // 未聚焦窗口首击透传（主窗同款 tauri.conf acceptFirstMouse，修首击被吃）
        .accept_first_mouse(true)
        .build()?;
    let dark = matches!(w.theme(), Ok(tauri::Theme::Dark));
    let (r, g, b) = if dark {
        (12, 12, 13) // #0c0c0d = dark --background
    } else {
        (251, 251, 250) // #fbfbfa = light --background
    };
    let _ = w.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
    #[cfg(target_os = "macos")]
    if let Ok(ptr) = w.ns_window() {
        use objc2_app_kit::{NSColor, NSWindow};
        let ns_win: &NSWindow = unsafe { &*(ptr as *mut NSWindow) };
        let (fr, fg, fb) = (r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0);
        ns_win.setBackgroundColor(Some(&NSColor::colorWithSRGBRed_green_blue_alpha(
            fr, fg, fb, 1.0,
        )));
    }
    // fragment 兜底：Tauri 对 App url 的 hash 处理若有差异，JS 侧纠正一次
    let _ = w.eval("if(!location.hash.startsWith('#/term')) location.hash='#/term'");
    w.show()?;
    let _ = w.set_focus();
    Ok(())
}

/// 红灯关闭前杀该窗口的终端（不 prevent_close，放行真关闭——窗口销毁
/// 时 webview 一起没，exit 事件无监听者＝无操作）
#[cfg(desktop)]
pub fn on_close(app: &AppHandle) {
    if let Some(terms) = app.try_state::<crate::term::Terms>() {
        crate::term::kill_by_id(&terms, TERM_ID);
    }
}

#[tauri::command]
pub fn term_get_settings() -> Value {
    let c = read_cfg();
    json!({
        "shortcut": c.shortcut,
        "dir": c.dir,
        "effectiveDir": resolve_dir(),
    })
}

/// 改设置：目录非空时校验存在；快捷键先注册新值、成功才注销旧值（天然
/// 原子——新值注册失败时旧键未动，配置不落盘）
#[cfg(desktop)]
#[tauri::command]
pub fn term_set_settings(
    app: AppHandle,
    shortcut: Option<String>,
    dir: Option<String>,
) -> Result<Value, String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let mut c = read_cfg();
    if let Some(d) = dir {
        if !d.is_empty() && !expand_tilde(&d).is_dir() {
            return Err(format!("目录不存在：{d}"));
        }
        c.dir = d;
    }
    if let Some(s) = shortcut {
        if !s.is_empty() && s != c.shortcut {
            let new_sc: tauri_plugin_global_shortcut::Shortcut = s
                .as_str()
                .try_into()
                .map_err(|_| format!("快捷键字符串无法解析：{s}"))?;
            app.global_shortcut()
                .register(new_sc)
                .map_err(|e| format!("注册失败（可能被其他应用占用）：{e}"))?;
            let old_sc: tauri_plugin_global_shortcut::Shortcut = c
                .shortcut
                .as_str()
                .try_into()
                .map_err(|_| format!("旧快捷键无法解析：{}", c.shortcut))?;
            let _ = app.global_shortcut().unregister(old_sc);
            c.shortcut = s;
        }
    }
    write_cfg(&c);
    Ok(json!({
        "shortcut": c.shortcut,
        "dir": c.dir,
        "effectiveDir": resolve_dir(),
    }))
}

// ==================== mobile 空壳（Android 远程客户端） ====================
// 全局快捷键与终端窗口是桌面能力；命令名保留注册以免 invoke 报 unknown。

#[cfg(mobile)]
#[tauri::command]
pub fn term_set_settings(shortcut: Option<String>, dir: Option<String>) -> Result<Value, String> {
    Err("全局终端仅桌面端支持".into())
}
