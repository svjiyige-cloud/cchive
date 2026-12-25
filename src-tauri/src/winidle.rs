//! 主窗闲置销毁与冷建（内存优化收尾）：关闭只是隐藏的常驻语义下，webview
//! 壳藏着也占 ~160MB——持续隐藏 30 分钟且无生成中会话即销毁回收，托盘/
//! Dock 唤起时冷建（get-or-create）。模式照搬 collector 的 QuickIdle
//! （arm/cancel 计时 + 到点复查双保险），差异在：主窗是唯一窗口，销毁会
//! 触发 app 退出请求——IDLE_KILLED 短命旗标 + ExitRequested 守卫拦下这一
//! 次（prevent 后即清，不挡后续真正的 Cmd+Q 退出）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};

/// 隐藏多久后回收（秒）。期间任一次唤起（show）都会拆掉计时。
/// CCHIVE_IDLE_SECS 可覆盖（验证用，生产默认 30 分钟）。
fn idle_secs() -> u64 {
    std::env::var("CCHIVE_IDLE_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(30 * 60)
}

pub struct MainIdle(Mutex<Option<tauri::async_runtime::JoinHandle<()>>>);

impl Default for MainIdle {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

/// 「主窗刚被闲置销毁」旗标：仅用于拦紧随其后的 ExitRequested（全窗口
/// 销毁触发）。prevent_exit 后立即清掉——之后用户 Cmd+Q 的退出请求放行。
static IDLE_KILLED: AtomicBool = AtomicBool::new(false);

/// 起一轮闲置计时（先拆旧的）：到点复查「窗口存在且不可见且无生成中
/// 会话」才销毁。可见（中途唤起过）绝不销；有进程在管（生成中/休眠倒计
/// 时内）不销——保 UI 与进程的对应关系。
pub fn arm(app: &AppHandle) {
    println!("[cchive] 主窗隐藏，闲置计时起步（{}s）", idle_secs());
    let st = app.state::<MainIdle>();
    let mut g = st.0.lock().unwrap();
    if let Some(h) = g.take() {
        h.abort();
    }
    let handle = app.clone();
    *g = Some(tauri::async_runtime::spawn(async move {
        let secs = idle_secs();
        tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
        let Some(w) = handle.get_webview_window("main") else {
            return;
        };
        if w.is_visible().unwrap_or(false) {
            return;
        }
        // 生成中守卫：进程表非空（运行中或休眠倒计时内）不销
        let procs = handle.state::<crate::ccproc::Procs>();
        if !procs.inner().lock().await.is_empty() {
            println!("[cchive] 主窗闲置到点但有会话进程在管，跳过销毁");
            return;
        }
        IDLE_KILLED.store(true, Ordering::Relaxed);
        println!("[cchive] 主窗隐藏 {secs}s 未用，销毁回收 WebView（唤起时冷建）");
        let _ = w.destroy();
    }));
}

/// 拆计时（任何 show 路径先调——正在用的窗不许被销）
pub fn cancel(app: &AppHandle) {
    if let Some(st) = app.try_state::<MainIdle>() {
        let mut g = st.0.lock().unwrap();
        if let Some(h) = g.take() {
            h.abort();
        }
    }
}

/// ExitRequested 守卫（run 回调里挂）：全窗口销毁触发的退出请求若来自闲置
/// 回收则拦下（app 常驻只剩托盘），返回 true=已拦。非该来源（Cmd+Q／菜单
/// 退出）一律放行。
pub fn guard_exit(api: &tauri::ExitRequestApi) -> bool {
    if IDLE_KILLED.swap(false, Ordering::Relaxed) {
        api.prevent_exit();
        println!("[cchive] 已拦下闲置回收触发的退出请求（托盘常驻）");
        true
    } else {
        false
    }
}

/// 唤起主窗（托盘单击／Dock Reopen／菜单「打开 CCHive」共用）：
/// 存在则置前；不存在（闲置销毁过/启动竞态）则按 tauri.conf 的 main 配置
/// 冷建（含底色预设与 dev 标题）再置前。
pub fn ensure_main(app: &AppHandle) {
    cancel(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let Some(cfg) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
    else {
        eprintln!("[cchive] 配置里没有 main 窗口，无法冷建");
        return;
    };
    let built = tauri::WebviewWindowBuilder::from_config(app, &cfg).and_then(|b| b.build());
    match built {
        Ok(w) => {
            paint_main(&w);
            let _ = w.show();
            let _ = w.set_focus();
            println!("[cchive] 主窗冷建完成");
        }
        Err(e) => eprintln!("[cchive] 主窗冷建失败: {e}"),
    }
}

/// 首帧底色预设（NSWindow 本体色，防 WKWebView 绘制前露系统灰）+ dev 标题。
/// setup 首建与闲置后冷建共用，抽出保证两路一致。
pub fn paint_main(w: &WebviewWindow) {
    let dark = matches!(w.theme(), Ok(tauri::Theme::Dark));
    let (r, g, b) = if dark {
        (12, 12, 13) // #0c0c0d = dark --background oklch(0.155 0.001 285)
    } else {
        (251, 251, 250) // #fbfbfa = light --background oklch(0.988 0.001 106)
    };
    let _ = w.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
    if tauri::is_dev() {
        let _ = w.set_title("CCHive Dev");
    }
    #[cfg(target_os = "macos")]
    if let Ok(ptr) = w.ns_window() {
        use objc2_app_kit::{NSColor, NSWindow};
        let ns_win: &NSWindow = unsafe { &*(ptr as *mut NSWindow) };
        let (fr, fg, fb) = (r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0);
        ns_win.setBackgroundColor(Some(
            &NSColor::colorWithSRGBRed_green_blue_alpha(fr, fg, fb, 1.0),
        ));
    }
}
