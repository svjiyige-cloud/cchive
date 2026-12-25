//! 多设备任务指派：设备注册表 + 自动推荐 + 投递。
//!
//! 「设备」= 跑着 cchive 远程协议接收端的机器（Mac 本机是 CCHive 自身，
//! 远端服务器是 agent/cchive-agent.mjs 同协议服务）。投递 = 对目标设备
//! 跑 start+send 序列（与 mcp create_session 完全同款，只是目标换成设备）。
//!
//! 自动推荐口径（按需求拍板）：正在跑该项目的设备优先（远端活跃 >
//! Mac），多台活跃取最新写入；都不活跃落回 Mac 本机。远端路径由设备的
//! pathMap 前缀映射换算（Mac 视角 cwd → 设备本地路径）。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::AppHandle;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PathMap {
    pub from: String,
    pub to: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Mac 侧调用地址（可以是 ssh 隧道本地口，如 127.0.0.1:27883）
    pub host: String,
    pub port: u16,
    pub token: String,
    /// 手机直连地址（公网 IP:端口；缺省回退 host——Mac 视角的隧道口手机够不着）
    #[serde(default)]
    pub public_host: Option<String>,
    #[serde(default)]
    pub public_port: Option<u16>,
    /// Mac cwd 前缀 → 设备本地路径前缀（投递时换算；无映射则原样传）
    #[serde(default)]
    pub path_map: Vec<PathMap>,
    /// 环境同步排除：MCP 名（等于或前缀匹配不推送）
    #[serde(default)]
    pub mcp_exclude: Vec<String>,
    /// 环境同步排除：skill 目录名（等于或前缀匹配不推送）
    #[serde(default)]
    pub skill_exclude: Vec<String>,
}

fn devices_path() -> PathBuf {
    crate::paths::home_dir()
        .join(".claude")
        .join("cchive-devices.json")
}

pub fn read_devices() -> Vec<Device> {
    std::fs::File::open(devices_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default()
}

fn write_devices(list: &[Device]) {
    if let Ok(s) = serde_json::to_string_pretty(list) {
        let _ = std::fs::write(devices_path(), s);
    }
}

// ---------------- 远端调用（远程通道同协议客户端） ----------------

async fn device_call_async(
    d: &Device,
    op: &str,
    args: Value,
    timeout: std::time::Duration,
) -> Result<Value, String> {
    // 实现（delegate.rs 的委托/回拉也复用）
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(timeout)
        .build()
        .map_err(|e| format!("client: {e}"))?;
    let url = format!("http://{}:{}/", d.host, d.port);
    let body = serde_json::to_string(&json!({ "op": op, "args": args }))
        .map_err(|e| format!("序列化失败: {e}"))?;
    let resp = client
        .post(&url)
        .bearer_auth(&d.token)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("连接 {} 失败: {e}", d.name))?;
    let text = resp.text().await.map_err(|e| format!("读取响应失败: {e}"))?;
    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("响应解析失败: {e}"))?;
    if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
        return Err(v
            .get("error")
            .and_then(|e| e.as_str())
            .unwrap_or("未知错误")
            .to_string());
    }
    Ok(v.get("data").cloned().unwrap_or(Value::Null))
}

/// 设备调用（dispatch_task 与 delegate.rs 的委托/回拉共用）
pub fn device_call(
    d: &Device,
    op: &str,
    args: Value,
    timeout: std::time::Duration,
) -> Result<Value, String> {
    tauri::async_runtime::block_on(device_call_async(d, op, args, timeout))
}

/// 并发探活（conn_info）：在线设备带 agent 版本，离线设备带错误摘要。
/// 每设备一线程（表小、超时 3s，不值得引入 futures 依赖）
fn probe_all(list: &[Device]) -> Vec<(String, bool, Value)> {
    let (tx, rx) = std::sync::mpsc::channel::<(String, Result<Value, String>)>();
    let n = list.len();
    for d in list {
        let (tx, d) = (tx.clone(), d.clone());
        std::thread::spawn(move || {
            let r = device_call(
                &d,
                "conn_info",
                json!({}),
                std::time::Duration::from_secs(3),
            );
            let _ = tx.send((d.id.clone(), r));
        });
    }
    drop(tx);
    let mut out: Vec<(String, bool, Value)> = Vec::with_capacity(n);
    for (id, r) in rx {
        match r {
            Ok(v) => out.push((id, true, v)),
            Err(e) => out.push((id, false, json!({ "error": e }))),
        }
    }
    out
}

// ---------------- 活跃判定（自动推荐的数据面） ----------------

/// 远端设备在该 cwd（已映射）的活跃会话：有则返回最新写入的 (sid, mtime_ms)。
/// 当前自动推荐链路只查本机（local_project_latest），远端分支暂未接线——
/// 保留数据面实现（op 契约与远端 agent 已定型），接线时直接调用
#[allow(dead_code)]
fn remote_project_latest(d: &Device, cwd: &str) -> Option<(String, u64)> {
    let v = device_call(
        d,
        "project_active",
        json!({ "cwd": cwd }),
        std::time::Duration::from_secs(4),
    )
    .ok()?;
    v.get("active")
        .and_then(|a| a.as_array())?
        .iter()
        .filter_map(|x| {
            let id = x.get("id").and_then(|i| i.as_str())?;
            // mtime 兼容整数/浮点（agent 端已取整，这里兜底旧 agent 的浮点形态）
            let m = x
                .get("mtime")
                .and_then(|i| i.as_u64().or_else(|| i.as_f64().map(|f| f as u64)))?;
            Some((id.to_string(), m))
        })
        .max_by_key(|(_, m)| *m)
}

/// 本机（Mac）在该 cwd 的活跃会话（15 分钟窗口，与远端判定同口径）
fn local_project_latest(cwd: &str) -> Option<(String, u64)> {
    let dir = crate::store::projects_root().join(crate::store::munge_cwd(cwd));
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    let mut best: Option<(String, u64)> = None;
    for e in std::fs::read_dir(&dir).ok()?.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(md) = std::fs::metadata(&p) else { continue };
        let m = md
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_millis() as u64;
        if now.saturating_sub(m) > 15 * 60_000 {
            continue;
        }
        let id = p.file_stem()?.to_string_lossy().into_owned();
        if best.as_ref().map(|(_, bm)| m > *bm).unwrap_or(true) {
            best = Some((id, m));
        }
    }
    best
}

/// Mac cwd → 设备本地路径（pathMap 前缀换算；无命中返回原样——信任调用方
/// 已给出设备本地路径）
pub fn map_cwd(d: &Device, cwd: &str) -> String {
    for m in &d.path_map {
        if let Some(rest) = cwd.strip_prefix(&m.from) {
            return format!("{}{}", m.to, rest);
        }
    }
    cwd.to_string()
}

/// 设备本地路径 → Mac cwd（反向换算，云端项目展示/回拉落位用；无命中原样）
pub fn unmap_cwd(d: &Device, rcwd: &str) -> String {
    for m in &d.path_map {
        if let Some(rest) = rcwd.strip_prefix(&m.to) {
            return format!("{}{}", m.from, rest);
        }
    }
    rcwd.to_string()
}

// ---------------- op 实现（http.rs dispatch 挂载） ----------------

/// 设备列表 + 并发探活（在线/离线、agent 版本）。本机不占表——它是缺省目标。
pub fn device_list_inner() -> Value {
    let list = read_devices();
    let probes = probe_all(&list);
    let devs: Vec<Value> = list
        .iter()
        .map(|d| {
            let (on, info) = match probes.iter().find(|(id, _, _)| id == &d.id) {
                Some((_, online, v)) => (*online, v.clone()),
                None => (false, json!({ "error": "未探活" })),
            };
            json!({
                "id": d.id, "name": d.name, "host": d.host, "port": d.port,
                "publicHost": d.public_host, "publicPort": d.public_port,
                "pathMap": d.path_map,
                "mcpExclude": d.mcp_exclude,
                "skillExclude": d.skill_exclude,
                "online": on,
                "info": info,
            })
        })
        .collect();
    json!({ "devices": devs })
}

pub fn device_save_inner(a: &Value) -> Result<Value, String> {
    let d: Device = serde_json::from_value(a.clone()).map_err(|e| format!("设备字段不合法: {e}"))?;
    if d.name.is_empty() || d.host.is_empty() || d.token.is_empty() {
        return Err("name/host/token 不能为空".into());
    }
    let mut list = read_devices();
    match list.iter().position(|x| x.id == d.id) {
        Some(i) => list[i] = d.clone(),
        None => list.push(d.clone()),
    }
    write_devices(&list);
    Ok(json!({ "saved": d.id }))
}

pub fn device_remove_inner(id: &str) -> Result<Value, String> {
    let mut list = read_devices();
    let before = list.len();
    list.retain(|x| x.id != id);
    if list.len() == before {
        return Err(format!("没有设备 {id}"));
    }
    write_devices(&list);
    Ok(Value::Null)
}

// 桌面态前端 invoke（此前只有 http op 分发——RecallDialog/SyncDialog 桌面
// invoke 报 Command not found 被静默 catch，设备列表恒空；探活是网络 IO，
// spawn_blocking 包一层）
#[tauri::command]
pub async fn device_list() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(device_list_inner)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn device_save(device: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || device_save_inner(&device))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn device_remove(id: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || device_remove_inner(&id))
        .await
        .map_err(|e| e.to_string())?
}

/// 任务指派：cwd 恒为 Mac 视角路径（远端经 pathMap 换算）。
/// device 语义（2026-10-28 用户定案移除 auto）：缺省/local/mac/本机 = 本机；
/// 显式设备 id = 该设备（不存在报错）；"auto" 一律报错（旧「活跃设备优先」
/// 曾被远端刚停会话的 15 分钟活跃窗口吸走，把任务派到无 git 裸树）。
#[tauri::command]
pub async fn dispatch_task(app: AppHandle, cwd: String, text: String, device: String,
    execution: Option<crate::execution::Execution>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        dispatch_task_inner(&app, &cwd, &text, &device, None, None, execution)
    }).await.map_err(|e| e.to_string())?
}

pub fn dispatch_task_inner(
    app: &AppHandle,
    cwd: &str,
    text: &str,
    device: &str,
    resume: Option<String>,
    from: Option<&str>,
    execution: Option<crate::execution::Execution>,
) -> Result<Value, String> {
    if let Some(e) = &execution { e.validate()?; }
    let list = read_devices();
    let key = crate::chatline::gen_uuid();

    // 目标决策：缺省/本机别名 = 本机；auto 报错；其余 = 设备表查找
    enum Target {
        Local,
        Remote(usize),
    }
    let dev = device.trim().to_lowercase();
    let (target, reason) = if dev == "auto" {
        return Err(
            "device=\"auto\" 已移除（2026-10-28）：缺省即本机 Mac，派远端显式传设备 id".into(),
        );
    } else if dev.is_empty() || dev == "local" || dev == "mac" || dev == "本机" {
        let why = if let Some((sid, _)) = local_project_latest(cwd) {
            format!("本机（项目会话 {sid} 在跑）")
        } else {
            "缺省/显式本机（auto 已移除，2026-10-28）".to_string()
        };
        (Target::Local, why)
    } else {
        if execution.as_ref().is_some_and(|e| e.agent == "codex") {
            return Err("Codex 仅在本机 Mac 上运行，远端仅支持 Claude Code".into());
        }
        let Some(i) = list.iter().position(|x| x.id == dev) else {
            let e = format!("没有设备 {device}");
            // 失败也留痕：用户能看到「派给谁失败了、为什么」
            crate::dispatch_log::record(
                Some(app),
                crate::dispatch_log::Entry {
                    kind: "dispatch",
                    cwd: Some(cwd),
                    device_id: Some(device),
                    device_name: device,
                    text,
                    status: "failed",
                    error: Some(&e),
                    from_session: from,
                    ..Default::default()
                },
            );
            return Err(e);
        };
        (Target::Remote(i), format!("手动指定 {}", list[i].name))
    };

    match target {
        Target::Local => {
            let out = (|| -> Result<Value, String> {
                if !std::path::Path::new(cwd).is_dir() {
                    return Err(format!("本机没有目录 {cwd}（项目只在远端设备？请指定 device）"));
                }
                let st = crate::http::dispatch(
                    app,
                    "start",
                    &json!({ "key": key, "cwd": cwd, "resume": resume, "from": from, "execution": execution }),
                )?;
                let real_key = st
                    .get("key")
                    .and_then(|k| k.as_str())
                    .unwrap_or(&key)
                    .to_string();
                crate::http::dispatch(app, "send", &json!({ "key": real_key, "text": text }))?;
                // resume 降级标记透传（start 返回体，2026-11-06）：上游能警示
                Ok(json!({
                    "device": { "local": true, "name": "本机 (Mac)" },
                    "key": real_key, "live_sid": st.get("liveSid"), "reason": reason,
                    "resumeDropped": st.get("resumeDropped"),
                    "resumeDroppedReason": st.get("resumeDroppedReason"),
                }))
            })();
            log_dispatch(app, &out, None, "本机 (Mac)", true, cwd, text, &reason, from);
            out
        }
        Target::Remote(i) => {
            let d = &list[i];
            let rcwd = map_cwd(d, cwd);
            // 代码自动同步（v5）：远端缺目录/本地更新（远端未被动过）→ 先推
            // 再 start；远端被 agent 改过/老 agent → 只记录原因不阻塞
            let code_sync = crate::project_sync::auto_sync_for_dispatch(d, cwd);
            let out = (|| -> Result<Value, String> {
                let st = device_call(
                    d,
                    if execution.is_some() { "start_configured" } else { "start" },
                    json!({ "key": key, "cwd": rcwd, "resume": resume, "execution": execution, "from": from }),
                    std::time::Duration::from_secs(15),
                )?;
                let real_key = st
                    .get("key")
                    .and_then(|k| k.as_str())
                    .unwrap_or(&key)
                    .to_string();
                device_call(
                    d,
                    "send",
                    json!({ "key": real_key, "text": text }),
                    std::time::Duration::from_secs(10),
                )?;
                // 远端子会话的 sid 只有远端 init 后才有：响应里带了就机会性记录
                // （分发时刻快照主会话；本地关联表在子会话 jsonl 同步回来后生效）
                if let (Some(cs), Some(pf)) = (
                    st.get("live_sid").and_then(|v| v.as_str()),
                    from,
                ) {
                    crate::lineage::record(cs, pf);
                }
                Ok(json!({
                    "device": { "local": false, "id": d.id, "name": d.name, "host": d.host },
                    "key": real_key, "live_sid": st.get("live_sid"), "reason": reason,
                    "code_sync": code_sync,
                    // resume 降级标记透传（远端 agent start 返回体，2026-11-06）
                    "resumeDropped": st.get("resumeDropped"),
                    "resumeDroppedReason": st.get("resumeDroppedReason"),
                }))
            })();
            log_dispatch(app, &out, Some(&d.id), &d.name, false, cwd, text, &reason, from);
            out
        }
    }
}

/// 派发结果落派发记录（成功记 key/live_sid，失败记错误摘要）。
#[allow(clippy::too_many_arguments)]
fn log_dispatch(
    app: &AppHandle,
    out: &Result<Value, String>,
    device_id: Option<&str>,
    device_name: &str,
    local: bool,
    cwd: &str,
    text: &str,
    reason: &str,
    from: Option<&str>,
) {
    let (key, sid, status, err) = match out {
        Ok(v) => (
            v.get("key").and_then(|k| k.as_str()),
            v.get("live_sid").and_then(|s| s.as_str()),
            "sent",
            None,
        ),
        Err(e) => (None, None, "failed", Some(e.clone())),
    };
    crate::dispatch_log::record(
        Some(app),
        crate::dispatch_log::Entry {
            kind: "dispatch",
            cwd: Some(cwd),
            device_id,
            device_name,
            local,
            session_id: sid,
            key,
            text,
            status,
            error: err.as_deref(),
            reason: Some(reason),
            from_session: from,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// pathMap 前缀换算：命中换前缀、不命中原样（信任调用方给的设备本地路径）
    #[test]
    fn path_map_prefix_swap() {
        let d = Device {
            id: "t".into(),
            name: "t".into(),
            host: "h".into(),
            port: 1,
            token: "k".into(),
            path_map: vec![PathMap {
                from: "/Users/user/.p/projects/".into(),
                to: "/home/user/dev/".into(),
            }],
            public_host: None,
            public_port: None,
            mcp_exclude: vec![],
            skill_exclude: vec![],
        };
        assert_eq!(
            map_cwd(&d, "/Users/user/.p/projects/cchive"),
            "/home/user/dev/cchive"
        );
        assert_eq!(map_cwd(&d, "/tmp/elsewhere"), "/tmp/elsewhere");
    }

    /// devices.json 的序列化回合（camelCase 字段；旧记录缺 pathMap/排除字段可解析）
    #[test]
    fn device_roundtrip() {
        let d = Device {
            id: "x".into(),
            name: "云盒".into(),
            host: "1.2.3.4".into(),
            port: 17883,
            token: "abc".into(),
            path_map: vec![],
            public_host: Some("1.2.3.4".into()),
            public_port: Some(17883),
            mcp_exclude: vec!["beui".into()],
            skill_exclude: vec![],
        };
        let s = serde_json::to_string(&d).unwrap();
        assert!(s.contains("\"pathMap\":[]"));
        let back: Device = serde_json::from_str(&s).unwrap();
        assert!(back.path_map.is_empty());
        assert_eq!(back.mcp_exclude, vec!["beui".to_string()]);
        let legacy: Device =
            serde_json::from_str(r#"{"id":"y","name":"n","host":"h","port":1,"token":"t"}"#)
                .unwrap();
        assert!(legacy.path_map.is_empty());
        assert!(legacy.mcp_exclude.is_empty() && legacy.skill_exclude.is_empty());
    }
}
