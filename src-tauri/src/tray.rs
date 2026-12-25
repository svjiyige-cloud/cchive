//! 菜单栏常驻图标（模板风格，深浅自适应）：等待确认的会话置顶直达 + 数字角标。
//! 菜单只列「当前活跃」会话（口径与侧栏 runningKeys 同源：本 UI 进程 ∪ jsonl 活跃，
//! 不列全量订阅）；刷新节拍挂 session_statuses（前端 3s 轮询必经，零新增定时器），
//! 签名不变只动角标，变了才重建菜单（订阅清单扫描 60s 节流缓存）。

use serde_json::json;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

use crate::ccproc::Procs;

/// 前端切会话事件（payload {sid}），与横幅同一入口
pub const TRAY_GOTO: &str = "tray://goto";

/// 订阅会话清单缓存：(时刻, [(id, title, file)])——活跃检测输入 + 标题映射
static SESS_CACHE: Mutex<Option<(Instant, Vec<(String, String, String)>)>> = Mutex::new(None);
/// 上次菜单签名：相同则跳过重建
static LAST_SIG: Mutex<String> = Mutex::new(String::new());

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    // macOS 用单色 template 图标（系统按菜单栏深浅自动反色）；Windows 托盘
    // 不做 template 反色——单色模板在深色任务栏上看不见，用彩色 app 图标
    #[cfg(target_os = "macos")]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    let open = MenuItem::with_id(app, "open", "打开 CCHive", true, None::<&str>)?;
    // webview 卡死时的原生自愈通道（macOS 在菜单栏 Cmd+R；Windows 无应用
    // 菜单，reload 收进托盘右键菜单——同一通道的平台落位）
    let reload = MenuItem::with_id(app, "reload", "重新加载界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 CCHive", true, None::<&str>)?;
    let menu = MenuBuilder::new(app)
        .item(&open)
        .item(&reload)
        .separator()
        .item(&quit)
        .build()?;
    TrayIconBuilder::with_id("cchive")
        .icon(icon)
        // template 仅 macOS（Windows 不反色，彩色图标直接显示）
        .icon_as_template(cfg!(target_os = "macos"))
        // 单击直接打开主窗口，菜单只挂右键（活跃会话/退出走菜单）
        .show_menu_on_left_click(false)
        .menu(&menu)
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle().clone();
                show_main(&app);
            }
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            match id.as_str() {
                "quit" => app.exit(0),
                "reload" => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval("location.reload()");
                    }
                    return;
                }
                "open" => {}
                _ => {
                    if let Some(sid) = id.strip_prefix("goto:") {
                        let _ = app.emit(TRAY_GOTO, json!({ "sid": sid }));
                    }
                }
            }
            show_main(app);
        })
        .build(app)?;
    Ok(())
}

/// 主窗口置前（托盘单击与菜单事件的共同收尾）：统一走 ensure_main——
/// 主窗可能已被闲置回收（隐藏 30min 销毁 WebView），此处负责冷建
fn show_main(app: &AppHandle) {
    crate::winidle::ensure_main(app);
}

/// session_statuses 轮询时顺带刷新（角标必更新；菜单按签名变化重建）
pub async fn refresh(app: &AppHandle, procs: &Procs) {
    let Some(tray) = app.tray_by_id("cchive") else {
        return;
    };
    let mut pend: Vec<String> = Vec::new();
    let mut running: Vec<String> = Vec::new();
    for h in procs.lock().await.values() {
        let alive = h
            .child
            .lock()
            .await
            .try_wait()
            .map(|o| o.is_none())
            .unwrap_or(false);
        if !alive {
            continue;
        }
        // 直达 id 统一 sid 口径：key（resume 会话即 sid）优先，新会话用 init 后的 live_sid
        let sid = h
            .live_sid
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| h.key.clone());
        running.push(sid.clone());
        if !h.perms.lock().await.is_empty() {
            pend.push(sid);
        }
    }
    let n = pend.len();
    let _ = tray.set_title(if n == 0 { None } else { Some(n.to_string()) });
    // 活跃集合（侧栏 runningKeys 同源）：本 UI 进程 ∪ jsonl 活跃（activity 同口径）
    let files: Vec<String> = cached_sessions()
        .await
        .iter()
        .map(|(_, _, f)| f.clone())
        .filter(|f| !f.is_empty())
        .collect();
    let mut active: Vec<String> = running;
    active.extend(crate::activity::active_ids(&files));
    active.sort();
    active.dedup();
    // 签名：等待集合 + 活跃集合（顺序无关）
    let mut pend_sorted = pend.clone();
    pend_sorted.sort();
    let sig = format!("{}|{}", pend_sorted.join(","), active.join(","));
    {
        let last = LAST_SIG.lock().unwrap();
        if *last == sig {
            return;
        }
    }
    rebuild_menu(app, &pend, &active).await;
    *LAST_SIG.lock().unwrap() = sig;
}

/// 订阅会话清单（60s 缓存）。guard 不跨 await（否则 future 非 Send）：
/// 命中直接取，miss 先放锁再扫
async fn cached_sessions() -> Vec<(String, String, String)> {
    let cached = {
        let cache = SESS_CACHE.lock().unwrap();
        cache
            .as_ref()
            .filter(|(t, _)| t.elapsed() < Duration::from_secs(60))
            .map(|(_, l)| l.clone())
    };
    if let Some(l) = cached {
        return l;
    }
    let list = tauri::async_runtime::spawn_blocking(crate::subs::side_groups_inner)
        .await
        .map(|gs| {
            gs.into_iter()
                .flat_map(|g| g.sessions)
                // 路由判定会话不进托盘：托盘是快速切工作会话的地方
                .filter(|m| !m.judge)
                .map(|m| (m.id, m.title, m.file))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    *SESS_CACHE.lock().unwrap() = Some((Instant::now(), list.clone()));
    list
}

/// 菜单标题截断：显示宽度预算（ASCII 记 1、CJK/emoji 等宽字符记 2），
/// 超出截断补省略号——NSMenu 项标题过长会把下拉撑到屏幕外
fn ellipsize(s: &str, budget: usize) -> String {
    let mut out = String::new();
    let mut w = 0;
    for ch in s.chars() {
        let cw = if ch.is_ascii() { 1 } else { 2 };
        if w + cw > budget.saturating_sub(1) {
            out.push('…');
            return out;
        }
        out.push(ch);
        w += cw;
    }
    out
}

async fn rebuild_menu(app: &AppHandle, pend: &[String], active: &[String]) {
    let sessions = cached_sessions().await;
    let title_of = |id: &str| {
        sessions
            .iter()
            .find(|(sid, _, _)| sid == id)
            .map(|(_, t, _)| t.clone())
    };
    let mut builder = MenuBuilder::new(app);
    let mut count = 0;
    // 等待中的置顶（全列，● 标记）——菜单直达等待会话是 tray 核心场景
    for key in pend {
        let title = title_of(key).unwrap_or_else(|| "会话".into());
        if let Ok(it) = MenuItem::with_id(
            app,
            format!("goto:{key}"),
            format!("● {}", ellipsize(&title, 40)),
            true,
            None::<&str>,
        ) {
            builder = builder.item(&it);
            count += 1;
        }
    }
    if count > 0 {
        builder = builder.separator();
    }
    // 其余仅列活跃会话（jsonl 活跃的订阅会话 + 本 UI 在跑的；
    // 本 UI 新会话的 uuid key 不可直达，不列——主界面看）
    let mut listed = 0;
    for (sid, title, _) in &sessions {
        if pend.iter().any(|p| p == sid) || !active.iter().any(|a| a == sid) {
            continue;
        }
        if let Ok(it) = MenuItem::with_id(
            app,
            format!("goto:{sid}"),
            ellipsize(title, 44),
            true,
            None::<&str>,
        ) {
            builder = builder.item(&it);
            listed += 1;
        }
    }
    // 本 UI 在跑的会话若因订阅清单 60s 缓存暂未命中（如刚 init 的新会话），按 sid 补列
    for key in active {
        if pend.iter().any(|p| p == key) || sessions.iter().any(|(sid, _, _)| sid == key) {
            continue;
        }
        if let Ok(it) = MenuItem::with_id(
            app,
            format!("goto:{key}"),
            "新会话".to_string(),
            true,
            None::<&str>,
        ) {
            builder = builder.item(&it);
            listed += 1;
        }
    }
    if count == 0 && listed == 0 {
        if let Ok(it) = MenuItem::with_id(app, "empty", "无活跃会话", false, None::<&str>) {
            builder = builder.item(&it);
        }
    }
    builder = builder.separator();
    if let Ok(open) = MenuItem::with_id(app, "open", "打开 CCHive", true, None::<&str>) {
        builder = builder.item(&open);
    }
    if let Ok(reload) = MenuItem::with_id(app, "reload", "重新加载界面", true, None::<&str>) {
        builder = builder.item(&reload);
    }
    if let Ok(sep) = PredefinedMenuItem::separator(app) {
        builder = builder.item(&sep);
    }
    if let Ok(quit) = MenuItem::with_id(app, "quit", "退出 CCHive", true, None::<&str>) {
        builder = builder.item(&quit);
    }
    if let Ok(menu) = builder.build() {
        let _ = app.tray_by_id("cchive").map(|t| t.set_menu(Some(menu)));
    }
}

#[cfg(test)]
mod tests {
    use super::ellipsize;

    #[test]
    fn ellipsize_keeps_short() {
        assert_eq!(ellipsize("短标题", 44), "短标题");
        assert_eq!(ellipsize("a quick task", 44), "a quick task");
        assert_eq!(ellipsize("", 44), "");
    }

    #[test]
    fn ellipsize_truncates_by_display_width() {
        // 22 个全角 = 44 宽，超预算截断补省略号
        let long = "字".repeat(30);
        let out = ellipsize(&long, 44);
        assert!(out.ends_with('…'));
        assert_eq!(out.trim_end_matches('…').chars().count(), 21); // 21 字 + … = 43 ≤ 44
        // 半角按 1 计：44 个字母截到 43 + …
        let en = "x".repeat(60);
        assert_eq!(ellipsize(&en, 44).chars().count(), 44);
        // 预算小到只容省略号也不 panic
        assert_eq!(ellipsize("很长很长很长", 2), "…");
    }
}
