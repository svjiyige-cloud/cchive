//! 回拉（服务器→Mac）：远端导出快照/增量覆盖本机＋memory union-merge＋停远端
//! ＋清委托标记；批量按项目串行。增量基线校验不符自动回退全量。

use crate::delegate::{b64_decode, find_device, local_key_for_sid, remote_key_for_sid, wait_jsonl_stable};
use crate::devices::{device_call, map_cwd};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 从远端拉回会话：覆盖本机 jsonl（快照语义）＋memory union-merge＋停远端＋清标记。
/// device 缺省读委托标记；本机无该会话时（云端直建）需给 cwd 落位。
pub fn recall_session_inner(
    app: &AppHandle,
    sid: &str,
    device: Option<String>,
    stop_remote: bool,
    cwd_hint: Option<String>,
) -> Result<Value, String> {
    let meta = crate::store::find_session_by_id_inner(sid.to_string());
    let subs = crate::subs::read_subs();
    let dev_id = device
        .or_else(|| subs.delegated.get(sid).map(|x| x.device.clone()))
        .ok_or_else(|| format!("会话 {sid} 无委托标记，需显式指定 device"))?;
    let d = find_device(&dev_id)?;
    let (file, cwd) = match &meta {
        Some(m) => (m.file.clone(), m.cwd.clone()),
        None => {
            let c = cwd_hint.ok_or("本机无此会话，回拉云端直建会话需给 cwd 落位")?;
            let dir = crate::store::projects_root().join(crate::store::munge_cwd(&c));
            (dir.join(format!("{sid}.jsonl")).to_string_lossy().into_owned(), c)
        }
    };

    // 本机在跑（外部终端 resume 的漏网）→ 冻结再覆盖
    let key = tauri::async_runtime::block_on(local_key_for_sid(app, sid));
    if let Some(k) = &key {
        let st = app.state::<crate::ccproc::Procs>();
        let _ = tauri::async_runtime::block_on(crate::ccproc::interrupt_session(st, k.clone()));
        wait_jsonl_stable(Path::new(&file));
    }

    // 远端导出 → 覆盖/增量追加本机。增量（v3 agent）：本机已有该会话且末 2KB
    // 与远端基线段一致时只拉新增段 append；基线不符（本机被外部改过/分叉）
    // 自动回退全量覆盖。
    let rcwd_export = map_cwd(&d, &cwd);
    let local_size = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
    let mut args = json!({ "cwd": &rcwd_export, "sid": sid });
    if local_size > 0 {
        args["since_offset"] = json!(local_size);
    }
    let mut ex = device_call(&d, "session_export", args, Duration::from_secs(240))?;
    let mut transfer = if local_size > 0 { "full" } else { "new" };
    let write_back = |data: &[u8]| -> Result<(), String> {
        if let Some(parent) = Path::new(&file).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&file, data).map_err(|e| format!("覆盖本机会话失败: {e}"))
    };
    if ex.get("partial").and_then(|v| v.as_bool()) == Some(true) {
        // 基线校验：本机末尾 == 远端 [since-2K, since) 段才 append
        let base_tail = ex
            .get("base_tail_b64")
            .and_then(|v| v.as_str())
            .map(b64_decode)
            .transpose()?
            .unwrap_or_default();
        let local = std::fs::read(&file).unwrap_or_default();
        if base_tail.is_empty() || !local.ends_with(&base_tail) {
            // 基线不符 → 全量重拉
            ex = device_call(
                &d,
                "session_export",
                json!({ "cwd": &rcwd_export, "sid": sid }),
                Duration::from_secs(240),
            )?;
            let b64 = ex.get("jsonl_b64").and_then(|v| v.as_str()).ok_or("远端响应缺 jsonl_b64")?;
            write_back(&b64_decode(b64)?)?;
        } else {
            let b64 = ex.get("jsonl_b64").and_then(|v| v.as_str()).ok_or("远端响应缺 jsonl_b64")?;
            let seg = b64_decode(b64)?;
            let mut merged_local = local;
            merged_local.extend_from_slice(&seg);
            write_back(&merged_local)?;
            transfer = "delta";
        }
    } else {
        let b64 = ex.get("jsonl_b64").and_then(|v| v.as_str()).ok_or("远端响应缺 jsonl_b64")?;
        write_back(&b64_decode(b64)?)?;
    }
    let n = ex.get("size").and_then(|v| v.as_u64()).unwrap_or(local_size);
    let mem = ex
        .get("memory")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let merged = merge_memory(&cwd, &mem);

    // 停远端（防双写分叉；失败仅警告不回滚——数据已回本机）
    let mut remote_stopped = false;
    if stop_remote {
        if let Ok(Some(k)) = remote_key_for_sid(&d, sid) {
            remote_stopped = device_call(&d, "stop", json!({ "key": k }), Duration::from_secs(8)).is_ok();
        } else {
            remote_stopped = true; // 本来就没在跑
        }
    }

    // 清标记＋广播；新拉回的会话补进订阅勾选
    let _ = crate::subs::set_delegated(vec![sid.to_string()], false, None, None);
    crate::subs::ensure_dir_session(&cwd, sid);
    let _ = app.emit("delegated_changed", ());
    let _ = app.emit("store_changed", ());
    Ok(json!({
        "sid": sid,
        "bytes": n,
        "memory_merged": merged,
        "remote_stopped": remote_stopped,
        "transfer": transfer,
    }))
}

/// 批量回拉：远端该项目（Mac 视角 cwd 经 pathMap 映射）全部会话，串行逐个。
/// 会话本机不存在时以 cwd 落位新建（云端直建会话的主路径）。
pub fn recall_project_inner(
    app: &AppHandle,
    cwd: &str,
    device: &str,
) -> Result<Value, String> {
    let d = find_device(device)?;
    let rcwd = map_cwd(&d, cwd);
    let lst = device_call(
        &d,
        "sessions_list",
        json!({ "cwd": rcwd }),
        Duration::from_secs(30),
    )?;
    let mut ok = 0u32;
    let mut fail: Vec<Value> = Vec::new();
    let mut added = 0u32;
    for p in lst
        .get("projects")
        .and_then(|v| v.as_array())
        .map(|x| x.as_slice())
        .unwrap_or(&[])
    {
        for s in p.get("sessions").and_then(|v| v.as_array()).map(|x| x.as_slice()).unwrap_or(&[]) {
            let Some(sid) = s.get("sid").and_then(|v| v.as_str()) else { continue };
            let known = crate::store::find_session_by_id_inner(sid.to_string()).is_some();
            match recall_session_inner(app, sid, Some(device.to_string()), true, Some(cwd.to_string())) {
                Ok(_) => {
                    ok += 1;
                    if !known {
                        added += 1;
                    }
                }
                Err(e) => fail.push(json!({ "sid": sid, "error": e })),
            }
        }
    }
    Ok(json!({ "ok": ok, "added": added, "fail": fail }))
}



/// memory union-merge 落盘：同名覆盖、异名保留（memory 项目级共享，不清目录）
fn merge_memory(cwd: &str, files: &[Value]) -> usize {
    let dir = crate::store::projects_root()
        .join(crate::store::munge_cwd(cwd))
        .join("memory");
    let mut n = 0;
    for f in files {
        let (Some(name), Some(b64)) = (
            f.get("name").and_then(|v| v.as_str()),
            f.get("b64").and_then(|v| v.as_str()),
        ) else {
            continue;
        };
        if !name.ends_with(".md") || name.contains('/') || name.len() >= 200 {
            continue;
        }
        if let Ok(data) = b64_decode(b64) {
            let _ = std::fs::create_dir_all(&dir);
            if std::fs::write(dir.join(name), data).is_ok() {
                n += 1;
            }
        }
    }
    n
}

#[tauri::command]
pub async fn recall_session(
    app: AppHandle,
    sid: String,
    device: Option<String>,
    stop_remote: Option<bool>,
    cwd: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        recall_session_inner(&app, &sid, device, stop_remote.unwrap_or(true), cwd)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn recall_project(
    app: AppHandle,
    cwd: String,
    device: String,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || recall_project_inner(&app, &cwd, &device))
        .await
        .map_err(|e| e.to_string())?
}
