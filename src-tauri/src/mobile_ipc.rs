//! 移动端文件 IPC 与更新下载（Android 应用内更新的 Rust 侧，2026-10-13
//! 自 unified-collector 移植——协议与坑见其 lib.rs 原注释）。
//!
//! 链路：前端 fetch manifest 比版本 → `download_to_cache` 流式下载 APK
//! 直写 cacheDir（reqwest chunk 流 + Channel 进度节流，不经 WebView 内存）
//! → `write_cache_flag` 写 install-apk.flag（APK 绝对路径）→ Kotlin
//! MainActivity 1s 轮询消费 flag，FileProvider + ACTION_VIEW 唤系统安装器。
//! 走文件 IPC 而非 opener 插件：其 mobile open_path 有 payload 序列化 bug
//! （2.5.5 Jackson 构造 OpenArgs 必炸，collector 真机实测）。
//!
//! 路径口径：tauri path resolver 的 cache_dir 在 Android 是 external
//! （/storage/emulated/0/...），Kotlin Context.cacheDir 是 internal——两端
//! 错位坑（collector 悬浮球实锤），Kotlin 侧 external 权威 + internal 兜底
//! 双读（见 gen/android IpcFlags.kt），本模块只写 tauri cache_dir。

use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub loaded: u64,
    pub total: u64,
}

/// 流式下载直写 cacheDir：dest 已存在直接复用（幂等，前端免 exists 预检）；
/// 失败删 .part 半成品（下次重下）；写完原子 rename（半成品不会被安装链
/// 拿到）。进度 ≥128KB/次节流 + 末帧兜底。
#[cfg(mobile)]
#[tauri::command]
pub async fn download_to_cache(
    app: tauri::AppHandle,
    url: String,
    filename: String,
    on_progress: tauri::ipc::Channel<DownloadProgress>,
) -> Result<String, String> {
    use std::io::Write;
    use tauri::Manager;

    let dir = app
        .path()
        .cache_dir()
        .map_err(|e| format!("cache 目录不可用: {e}"))?;
    let dest = dir.join(&filename);
    if dest.exists() {
        return Ok(dest.to_string_lossy().into_owned());
    }
    let tmp = dir.join(format!("{filename}.part"));
    let r = async {
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| format!("client: {e}"))?;
        let mut res = client
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("下载请求: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("下载 HTTP {}", res.status()));
        }
        let total = res.content_length().unwrap_or(0);
        let mut file = std::fs::File::create(&tmp).map_err(|e| format!("创建临时文件: {e}"))?;
        let mut loaded: u64 = 0;
        let mut last_sent: u64 = 0;
        while let Some(chunk) = res.chunk().await.map_err(|e| format!("下载中断: {e}"))? {
            file.write_all(&chunk).map_err(|e| format!("写盘: {e}"))?;
            loaded += chunk.len() as u64;
            if loaded - last_sent >= 128 * 1024 || (total > 0 && loaded >= total) {
                last_sent = loaded;
                let _ = on_progress.send(DownloadProgress { loaded, total });
            }
        }
        drop(file);
        std::fs::rename(&tmp, &dest).map_err(|e| format!("落盘: {e}"))?;
        Ok(dest.to_string_lossy().into_owned())
    }
    .await;
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r
}

/// 前端 → Kotlin 的标记文件写（cacheDir）。名字白名单防路径穿越。
#[cfg(mobile)]
#[tauri::command]
pub fn write_cache_flag(
    app: tauri::AppHandle,
    name: String,
    content: String,
) -> Result<(), String> {
    use tauri::Manager;
    // install-apk.flag＝应用内更新；link-params.json＝断连铃声看护的连接参数；
    // link-sound.flag＝断连提示音选择（soft/alert/chime/low/off）；
    // remote-conn.json＝配对连接配置（WebView localStorage 落盘延迟会在紧随
    // 的 reload 前丢配置——2026-10-14 配对实测，Rust 文件写同步落盘兜底）
    if !["install-apk.flag", "link-params.json", "link-sound.flag", "remote-conn.json", "pair-params.json"]
        .contains(&name.as_str())
    {
        return Err(format!("不允许的标记文件名: {name}"));
    }
    let dir = app
        .path()
        .cache_dir()
        .map_err(|e| format!("cache 目录不可用: {e}"))?;
    std::fs::write(dir.join(&name), content).map_err(|e| format!("写入 {name} 失败: {e}"))
}

/// 读 cacheDir 标记文件（initIpc 的 remote-conn.json 恢复读）。无文件/IO 错
/// 一律空串——调用方按「无配置」处理，不区分失败形态。
#[tauri::command]
pub fn read_cache_flag(app: tauri::AppHandle, name: String) -> String {
    use tauri::Manager;
    if !["remote-conn.json", "link-params.json", "link-sound.flag", "pair-params.json"]
        .contains(&name.as_str())
    {
        return String::new();
    }
    let Ok(dir) = app.path().cache_dir() else {
        return String::new();
    };
    std::fs::read_to_string(dir.join(&name)).unwrap_or_default()
}

/// 清理 cacheDir 里更新遗留的旧安装包（多版本累积占空间）：启动时清一次
/// （此刻不可能有安装器在读）。口径：比当前运行版本旧的删、新的保留
/// （可能刚下好在等装），.part 半成品一律删。
#[cfg(mobile)]
pub fn cleanup_old_update_apks(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Ok(dir) = app.path().cache_dir() else {
        return;
    };
    let cur = app.package_info().version.to_string();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.starts_with("cchive-update-") {
            continue;
        }
        if name.ends_with(".part") {
            let _ = std::fs::remove_file(e.path());
            continue;
        }
        // cchive-update-<version>.apk
        let ver = name
            .trim_start_matches("cchive-update-")
            .trim_end_matches(".apk");
        if ver < cur.as_str() {
            let _ = std::fs::remove_file(e.path());
        }
    }
}
