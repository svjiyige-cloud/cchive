//! 会话委托/回拉（多设备协同）：devices.rs 注册表之上的编排层。
//!
//! delegate ＝ 本机冻结（interrupt＋mtime 稳定）→ jsonl+memory 传远端 →
//! 远端 resume 续跑＋委托消息 → 本机打 delegated 标记（防两头 resume 分叉）。
//! recall ＝ 远端导出 → 覆盖本机（委托后本机冻结，快照覆盖无冲突）→
//! memory union-merge → 停远端 → 清标记。标记单一数据源在 subs.rs
//! （SubsFile.delegated），ccproc/chatlog 写入口按标记拒绝。

use crate::devices::{device_call, map_cwd, read_devices, Device};
use base64::Engine as _;
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

pub(crate) fn b64_encode(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub(crate) fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| format!("base64 解码失败: {e}"))
}

/// 传输超时按体量：30s 基线＋每 MB 1s（实测最大 jsonl 51MB，云端链路余量）
pub(crate) fn dyn_timeout(bytes: u64) -> Duration {
    Duration::from_secs(30 + bytes / (1024 * 1024))
}

pub(crate) fn find_device(id: &str) -> Result<Device, String> {
    read_devices()
        .into_iter()
        .find(|x| x.id == id)
        .ok_or_else(|| format!("没有设备 {id}"))
}

/// 本机该 sid 的活进程 key（委托前 interrupt / 回拉前冻结用）
pub(crate) async fn local_key_for_sid(app: &AppHandle, sid: &str) -> Option<String> {
    let procs = app.state::<crate::ccproc::Procs>();
    let map = procs.lock().await;
    for (k, h) in map.iter() {
        if *h.live_sid.lock().await == Some(sid.to_string()) {
            return Some(k.clone());
        }
    }
    None
}

/// interrupt 后等 jsonl 落盘稳定：mtime 连续两次相同（500ms 间隔）即稳，
/// 上限 5s。cc 的 interrupt 本轮以 error_during_execution 收尾落盘，一般 1s 内稳。
pub(crate) fn wait_jsonl_stable(file: &Path) {
    let mtime = || {
        std::fs::metadata(file)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
    };
    let mut last = mtime();
    for _ in 0..10 {
        std::thread::sleep(Duration::from_millis(500));
        let now = mtime();
        if now.is_some() && now == last {
            return;
        }
        last = now;
    }
}

/// 项目 memory/ 打包（只带 .md；名字与 agent 端 safeMemName 同口径）
pub(crate) fn memory_bundle(cwd: &str) -> Vec<Value> {
    let dir = crate::store::projects_root()
        .join(crate::store::munge_cwd(cwd))
        .join("memory");
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return out;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("md") {
            continue;
        }
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.len() >= 200 {
            continue;
        }
        if let Ok(data) = std::fs::read(&p) {
            out.push(json!({ "name": name, "b64": b64_encode(&data) }));
        }
    }
    out
}

/// 远端 tail（末 2KB b64）与本机同 offset 段比对——增量传输的前缀一致性校验
fn tail_ok(tail_b64: &str, local: &[u8], rsize: u64) -> bool {
    let tail = match b64_decode(tail_b64) {
        Ok(t) => t,
        Err(_) => return false,
    };
    let ls = local.len() as u64;
    if rsize > ls || tail.len() as u64 > rsize {
        return false;
    }
    let start = (rsize - tail.len() as u64) as usize;
    local.get(start..rsize as usize) == Some(tail.as_slice())
}


/// statuses 里挑该 sid 的**在跑**进程 key：live_sid 匹配且 running=true 才算。
/// agent 的 procs 表不删退出条目（空闲回收 stop 后 handle 仍在、live_sid 仍
/// 挂着，仅 running 变 false）——2026-11-20 collector_72d13ba0 实锤：按旧口径
/// 拿到死 key 去 send，远端报「会话进程未运行」，插话纯失败。
pub(crate) fn pick_live_key(sts: &Value, sid: &str) -> Option<String> {
    sts.as_array()?
        .iter()
        .filter(|st| st.get("live_sid").and_then(|v| v.as_str()) == Some(sid))
        .find(|st| st.get("running").and_then(|v| v.as_bool()) == Some(true))
        .and_then(|st| st.get("key").and_then(|v| v.as_str()))
        .map(String::from)
}

/// 远端该 sid 的活进程 key（send/interrupt/stop 定位用；未运行返回 None）
pub(crate) fn remote_key_for_sid(d: &Device, sid: &str) -> Result<Option<String>, String> {
    // tail:0——只要进程表，不读各会话 jsonl 尾窗（agent 默认每条读 256KB）
    let sts = device_call(d, "statuses", json!({ "tail": 0 }), Duration::from_secs(8))?;
    Ok(pick_live_key(&sts, sid))
}

// ---------------- 增量传输（委托与项目同步共用） ----------------

pub(crate) struct TrStat {
    pub transfer: &'static str, // full / delta / skipped / identical
    pub delta_bytes: u64,
    pub total_bytes: u64,
}

/// 单会话增量传输（v3 agent；旧 v2 无 stat 降级全量）。判定：
/// 远端超前 → skipped 不覆盖；等长 tail 一致 → 免传；等长 tail 不一致 → 分叉
/// 覆盖（修「回拉后本机更新再委托」丢新增的场景）；远端落后且前缀一致 → 只
/// 追加增量段；前缀分叉 → 覆盖。
pub(crate) fn transfer_session(
    d: &Device,
    rcwd: &str,
    sid: &str,
    file: &Path,
    memory: &[Value],
) -> Result<TrStat, String> {
    let bytes = std::fs::read(file).map_err(|e| format!("读会话文件失败: {e}"))?;
    let lsize = bytes.len() as u64;
    let stat = device_call(
        d,
        "session_stat",
        json!({ "cwd": rcwd, "sid": sid }),
        Duration::from_secs(8),
    )
    .ok()
    .filter(|v| v.get("exists").and_then(|x| x.as_bool()) == Some(true));
    enum Mode {
        Full,
        Delta(u64),
        Skip,
        Identical,
    }
    let mode = match &stat {
        Some(s) => {
            let rsize = s.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            let tail = s.get("tail_b64").and_then(|v| v.as_str()).unwrap_or("");
            if rsize > lsize {
                Mode::Skip // 远端更超前（上次委托后远端又跑）——不覆盖，历史保留
            } else if rsize == lsize {
                if tail_ok(tail, &bytes, rsize) {
                    Mode::Identical
                } else {
                    Mode::Full
                }
            } else if tail_ok(tail, &bytes, rsize) {
                Mode::Delta(rsize)
            } else {
                Mode::Full // 前缀分叉（远端旧版 ≠ 本机超集的祖先）
            }
        }
        None => Mode::Full,
    };
    let send = |overwrite: bool, append: Option<u64>, data: &[u8], mem: &[Value]| {
        device_call(
            d,
            "session_import",
            json!({
                "cwd": rcwd, "sid": sid,
                "jsonl_b64": b64_encode(data), "memory": mem,
                "overwrite": overwrite, "append": append,
            }),
            dyn_timeout(data.len() as u64 + 65536),
        )
    };
    Ok(match mode {
        Mode::Skip => TrStat { transfer: "skipped", delta_bytes: 0, total_bytes: lsize },
        Mode::Identical => TrStat { transfer: "identical", delta_bytes: 0, total_bytes: lsize },
        Mode::Delta(off) => {
            let seg = &bytes[off as usize..];
            send(false, Some(off), seg, memory)?;
            TrStat { transfer: "delta", delta_bytes: seg.len() as u64, total_bytes: lsize }
        }
        Mode::Full => {
            send(true, None, &bytes, memory)?;
            TrStat { transfer: "full", delta_bytes: lsize, total_bytes: lsize }
        }
    })
}

/// 完全同步（Mac→服务器方向）：项目全部会话增量推送（纯数据同步——不 resume
/// 不标记，与委托的续跑语义解耦；只把第一个会话附带 memory，agent 端覆盖写）。
pub fn sync_project_inner(device: &str, cwd: &str) -> Result<Value, String> {
    let d = find_device(device)?;
    let dir = crate::store::projects_root().join(crate::store::munge_cwd(cwd));
    let rcwd = map_cwd(&d, cwd);
    let ents = std::fs::read_dir(&dir).map_err(|e| format!("读项目目录失败: {e}"))?;
    let mut jsonls: Vec<std::path::PathBuf> = ents
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("jsonl"))
        .collect();
    jsonls.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
    let memory = memory_bundle(cwd);
    let (mut full, mut delta, mut identical, mut skipped) = (0u32, 0u32, 0u32, 0u32);
    let mut fail: Vec<Value> = Vec::new();
    for (i, p) in jsonls.iter().enumerate() {
        let sid = p.file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_string();
        if sid.is_empty() {
            continue;
        }
        // memory 只随首个会话传一次（agent 覆盖写，重复纯浪费）
        let mem: &[Value] = if i == 0 { &memory } else { &[] };
        match transfer_session(&d, &rcwd, &sid, p, mem) {
            Ok(t) => match t.transfer {
                "full" => full += 1,
                "delta" => delta += 1,
                "identical" => identical += 1,
                _ => skipped += 1,
            },
            Err(e) => fail.push(json!({ "sid": sid, "error": e })),
        }
    }
    Ok(json!({
        "project": cwd, "sessions": jsonls.len(),
        "full": full, "delta": delta, "identical": identical, "skipped": skipped,
        "fail": fail,
    }))
}

// ---------------- 委托 ----------------

/// 把本机进行中的会话委托给远端设备续跑。全链任一步失败即回滚（不设标记，
/// 本机无损）；唯一例外：session_import 已落远端文件（幂等，下次复用）。
/// 委托入口：结果统一落派发记录（dispatch_log），再原样返回。
pub fn delegate_session_inner(
    app: &AppHandle,
    sid: &str,
    device: &str,
    message: Option<String>,
) -> Result<Value, String> {
    let text = message
        .clone()
        .unwrap_or_else(|| "（继续当前任务）".to_string());
    let res = delegate_session_core(app, sid, device, message);
    let (key, status, err) = match &res {
        Ok(v) => (v.get("key").and_then(|k| k.as_str()), "delegated", None),
        Err(e) => (None, "failed", Some(e.clone())),
    };
    // 设备名仅作展示；设备不存在时退回 id（失败记录也能看出派给了谁）
    let name = find_device(device)
        .map(|d| d.name)
        .unwrap_or_else(|_| device.to_string());
    crate::dispatch_log::record(
        Some(app),
        crate::dispatch_log::Entry {
            kind: "delegate",
            device_id: Some(device),
            device_name: &name,
            session_id: Some(sid),
            key,
            text: &text,
            status,
            error: err.as_deref(),
            ..Default::default()
        },
    );
    res
}

fn delegate_session_core(
    app: &AppHandle,
    sid: &str,
    device: &str,
    message: Option<String>,
) -> Result<Value, String> {
    if crate::execution::Execution::saved(sid).is_some_and(|e| e.agent == "codex") {
        return Err("Codex 会话仅能在本机 Mac 上继续".into());
    }
    let Some(meta) = crate::store::find_session_by_id_inner(sid.to_string()) else {
        return Err(format!("会话 {sid} 不存在"));
    };
    let d = find_device(device)?;
    // 能力预检：旧 agent 无文件面
    let info = device_call(&d, "conn_info", json!({}), Duration::from_secs(6))?;
    if info.get("file_ops").and_then(|v| v.as_bool()) != Some(true) {
        return Err("远端 agent 需升级（scp agent/cchive-agent.mjs && pm2 restart）".into());
    }

    // ① 本机冻结：在跑则 interrupt（保状态）＋等 jsonl 落盘稳定
    let key = tauri::async_runtime::block_on(local_key_for_sid(app, sid));
    let mut interrupted = false;
    if let Some(k) = &key {
        let st = app.state::<crate::ccproc::Procs>();
        let _ = tauri::async_runtime::block_on(crate::ccproc::interrupt_session(st, k.clone()));
        interrupted = true;
        wait_jsonl_stable(Path::new(&meta.file));
    }

    // ② 打包传输（增量判定详见 transfer_session）
    let memory = memory_bundle(&meta.cwd);
    let tr = transfer_session(&d, &map_cwd(&d, &meta.cwd), sid, Path::new(&meta.file), &memory)?;
    let skipped = tr.transfer == "skipped";

    // ③ 远端起跑（cwd 不存在/agent 异常在此报错——回滚，无标记残留）
    let rcwd = map_cwd(&d, &meta.cwd);
    let nkey = crate::chatline::gen_uuid();
    let st = device_call(
        &d,
        "start",
        json!({ "key": nkey, "cwd": rcwd, "resume": sid }),
        Duration::from_secs(20),
    )?;
    let real_key = st
        .get("key")
        .and_then(|k| k.as_str())
        .unwrap_or(&nkey)
        .to_string();
    let msg = message.unwrap_or_else(|| {
        format!(
            "[CCHive 委托] 本会话已从 Mac 委托到 {} 继续执行（上一轮若被中断，以中断前上下文为准）。请继续当前任务。",
            d.name
        )
    });
    device_call(
        &d,
        "send",
        json!({ "key": real_key, "text": msg }),
        Duration::from_secs(10),
    )?;

    // ④ 本机冻结标记＋广播（侧栏徽标/入口态切换）
    let _ = crate::subs::set_delegated(
        vec![sid.to_string()],
        true,
        Some(d.id.clone()),
        Some(d.name.clone()),
    );
    let _ = app.emit("delegated_changed", ());
    let _ = app.emit("store_changed", ());
    Ok(json!({
        "device": { "id": d.id, "name": d.name },
        "key": real_key,
        "skipped_import": skipped,
        "interrupted_local": interrupted,
        // 传输形态（增量优化的可见性）：full / delta / skipped / identical
        "transfer": tr.transfer,
        "delta_bytes": tr.delta_bytes,
        "total_bytes": tr.total_bytes,
    }))
}

// ---------------- tauri command（桌面态前端 invoke；远程态/MCP 走 http.rs dispatch 同名 op）----------------
// 均含网络传输（委托 30s+），async command＋spawn_blocking，不卡主线程

#[tauri::command]
pub async fn delegate_session(
    app: AppHandle,
    sid: String,
    device: String,
    message: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        delegate_session_inner(&app, &sid, &device, message)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sync_project(cwd: String, device: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || sync_project_inner(&device, &cwd))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::pick_live_key;
    use serde_json::json;

    #[test]
    fn dead_entry_is_skipped() {
        // 空闲回收 stop 后 procs 表残留：live_sid 仍挂、running=false —— 不算在跑
        let sts = json!([
            { "key": "k1", "live_sid": "sid-a", "running": false }
        ]);
        assert_eq!(pick_live_key(&sts, "sid-a"), None);
    }

    #[test]
    fn running_entry_wins_over_stale() {
        // 同 sid 旧死条目在前、新进程在后：挑 running 的那条
        let sts = json!([
            { "key": "k1", "live_sid": "sid-a", "running": false },
            { "key": "k2", "live_sid": "sid-a", "running": true }
        ]);
        assert_eq!(pick_live_key(&sts, "sid-a"), Some("k2".into()));
    }

    #[test]
    fn other_sid_and_missing_running_do_not_match() {
        // sid 不匹配；running 字段缺失（旧版 agent）按不在跑处理
        let sts = json!([
            { "key": "k1", "live_sid": "sid-b", "running": true },
            { "key": "k2", "live_sid": "sid-a" }
        ]);
        assert_eq!(pick_live_key(&sts, "sid-a"), None);
        assert_eq!(pick_live_key(&sts, "sid-b"), Some("k1".into()));
    }
}
