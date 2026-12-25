//! 外链打开（2026-11-08）：聊天／总结里的 markdown 链接一律交系统默认
//! 浏览器，绝不在内嵌 WebView 里导航——那样整个应用界面会被网页顶掉。
//!
//! 前端 document 级 click 拦截把 href 送进来（src/lib/openExternal.ts），
//! 桌面走 tauri-plugin-opener 的平台实现（open / start / xdg-open），
//! Android 走插件 Kotlin 侧 Intent.ACTION_VIEW（run_mobile_plugin，绕开
//! 2.5.x command 链路常见的 payload 序列化坑）。

/// 只放行明确的外部协议：file://、javascript: 等不许经此通道打开
#[tauri::command]
pub fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let target = url.trim();
    if !(target.starts_with("http://")
        || target.starts_with("https://")
        || target.starts_with("mailto:"))
    {
        return Err(format!("不支持的链接协议: {target}"));
    }
    // 桌面：插件自由函数直接调系统默认程序；mobile：必须走 AppHandle 的
    // OpenerExt（插件自由函数在 Android 没有可用的系统打开实现）
    #[cfg(desktop)]
    {
        let _ = &app;
        tauri_plugin_opener::open_url(target, None::<&str>).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(target, None::<&str>)
            .map_err(|e| e.to_string())
    }
}
