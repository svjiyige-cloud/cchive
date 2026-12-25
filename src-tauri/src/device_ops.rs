//! 远端会话跟进（MCP/UI 桥接层）：sessions_list × statuses 合并、围栏版
//! session_tail、按 sid 定位进程的 send/interrupt——纯透传，编排语义在
//! delegate.rs。

use crate::delegate::{find_device, remote_key_for_sid};
use crate::devices::{device_call, map_cwd};
use serde_json::{json, Value};
use std::time::Duration;

// ---------------- 远端跟进（MCP/UI 桥接） ----------------

/// 远端会话清单＋运行态合并（sessions_list × statuses）
pub fn device_sessions_inner(device: &str, cwd: Option<String>) -> Result<Value, String> {
    let d = find_device(device)?;
    let rcwd = cwd.as_ref().map(|c| map_cwd(&d, c));
    let lst = device_call(
        &d,
        "sessions_list",
        json!({ "cwd": rcwd }),
        Duration::from_secs(30),
    )?;
    // tail:0——只取 live_sid，不读各会话 jsonl 尾窗（agent 默认每条读 256KB）
    let running: Vec<String> = device_call(&d, "statuses", json!({ "tail": 0 }), Duration::from_secs(8))
        .ok()
        .and_then(|v| {
            v.as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.get("live_sid").and_then(|s| s.as_str()))
                        .map(String::from)
                        .collect()
                })
        })
        .unwrap_or_default();
    // 每会话附 running 标记；项目 cwd 反查回 Mac 视角（纯展示）
    let mut projects = Vec::new();
    for p in lst
        .get("projects")
        .and_then(|v| v.as_array())
        .map(|x| x.as_slice())
        .unwrap_or(&[])
    {
        let rc = p.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
        let mut sessions = Vec::new();
        for s in p.get("sessions").and_then(|v| v.as_array()).map(|x| x.as_slice()).unwrap_or(&[]) {
            let mut s = s.clone();
            let sid = s.get("sid").and_then(|v| v.as_str()).unwrap_or("").to_string();
            s["running"] = json!(running.contains(&sid));
            sessions.push(s);
        }
        projects.push(json!({
            "dir_enc": p.get("dir_enc"),
            "cwd": crate::devices::unmap_cwd(&d, rc),
            "remote_cwd": rc,
            "sessions": sessions,
            "memory_files": p.get("memory_files"),
        }));
    }
    Ok(json!({ "device": { "id": d.id, "name": d.name }, "projects": projects }))
}

/// 远端会话尾部速读（agent session_tail 围栏版）
pub fn device_session_tail_inner(
    device: &str,
    cwd: &str,
    sid: &str,
    n: u64,
) -> Result<Value, String> {
    let d = find_device(device)?;
    device_call(
        &d,
        "session_tail",
        json!({ "cwd": map_cwd(&d, cwd), "sid": sid, "n": n }),
        Duration::from_secs(15),
    )
}

/// 向远端运行中的会话发消息（委托跟进；未运行报错引导）。
/// 派发记录（dispatch_log）在同一点落盘：MCP 与界面走同一实现，单一数据源。
pub fn device_send_inner(
    app: Option<&tauri::AppHandle>,
    device: &str,
    sid: &str,
    text: &str,
) -> Result<Value, String> {
    let d = match find_device(device) {
        Ok(d) => d,
        Err(e) => {
            log_send(app, device, device, sid, text, None, Some(&e));
            return Err(e);
        }
    };
    let sent = remote_key_for_sid(&d, sid)
        .and_then(|opt| opt.ok_or_else(|| "远端会话未运行（先 delegate 或 device 面板启动）".to_string()))
        .and_then(|key| {
            device_call(&d, "send", json!({ "key": key, "text": text }), Duration::from_secs(10))
                .map(|v| (key, v))
        });
    log_send(
        app,
        &d.id,
        &d.name,
        sid,
        text,
        sent.as_ref().ok().map(|(k, _)| k.as_str()),
        sent.as_ref().err().map(String::as_str),
    );
    sent.map(|(_, v)| v)
}

/// 追加消息的派发记录（kind=send）：成功带进程 key（留言无 key），失败带错误
/// 摘要。MCP device_send 与桌面异机直发（remote_route）共用，单一数据源
pub(crate) fn log_send(
    app: Option<&tauri::AppHandle>,
    device_id: &str,
    device_name: &str,
    sid: &str,
    text: &str,
    key: Option<&str>,
    error: Option<&str>,
) {
    crate::dispatch_log::record(
        app,
        crate::dispatch_log::Entry {
            kind: "send",
            device_id: Some(device_id),
            device_name,
            session_id: Some(sid),
            key,
            text,
            status: if error.is_some() { "failed" } else { "sent" },
            error,
            ..Default::default()
        },
    );
}

/// 中断远端会话当前轮（保状态）
pub fn device_interrupt_inner(device: &str, sid: &str) -> Result<Value, String> {
    let d = find_device(device)?;
    let key = remote_key_for_sid(&d, sid)?.ok_or("远端会话未运行")?;
    device_call(&d, "interrupt", json!({ "key": key }), Duration::from_secs(8))
}

// ---------------- tauri command（桌面态前端 invoke；远程态/MCP 走 http.rs dispatch 同名 op）----------------

#[tauri::command]
pub async fn device_sessions(device: String, cwd: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || device_sessions_inner(&device, cwd))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn device_session_tail(
    device: String,
    cwd: String,
    sid: String,
    n: Option<u64>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        device_session_tail_inner(&device, &cwd, &sid, n.unwrap_or(20))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn device_send(
    app: tauri::AppHandle,
    device: String,
    sid: String,
    text: String,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        device_send_inner(Some(&app), &device, &sid, &text)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn device_interrupt(device: String, sid: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || device_interrupt_inner(&device, &sid))
        .await
        .map_err(|e| e.to_string())?
}
