//! 多设备任务派发记录（单一数据源）：MCP／界面的 dispatch_task、
//! device_send、delegate_session 统一在这里落盘，桌面与手机端只消费。
//!
//! 落盘 ~/.claude/cchive-dispatch.json（dev 实例独立 cchive-dispatch-dev.json，
//! 与 2026-10-20 的状态文件分离纪律同款）；记录上限 200 条，长任务书截断
//! 保留前 8000 字符。
//!
//! 状态口径（拿得到就存）：
//! - 派出即写 sent／delegated；失败写 failed＋错误摘要；
//! - 远端记录在列表时用 agent statuses 机会性校准进程态：key 在跑＝running，
//!   否则超过 60s 仍不在跑＝idle（只能说明进程已退，任务语义上的“完成”远端
//!   不提供——不臆造）；
//! - 设备离线／旧 agent 无 statuses 时保持上次状态。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const MAX_RECORDS: usize = 200;
const MAX_TEXT_CHARS: usize = 8000;
/// 只校准最近一天的记录：更早的远端会话早已滚出 statuses（省调用）
const REFRESH_WINDOW_MS: u64 = 24 * 60 * 60 * 1000;
/// 派出后 60s 内不判 idle：远端进程启动有延迟，避免刚派出就显示“已退”
const IDLE_AFTER_MS: u64 = 60_000;
/// 状态校准超时（设备离线时列表最多等这么久）
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);

/// 记录变化事件（前端弹窗开着时增量刷新）
pub const CHANGED_EVENT: &str = "dispatch_log_changed";

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DispatchRecord {
    pub id: String,
    /// 派出时刻（epoch ms）
    pub at: u64,
    /// 状态/内容最后一次刷新时刻
    #[serde(default)]
    pub updated_at: u64,
    /// dispatch＝任务派发；send＝追加消息；delegate＝会话委托
    pub kind: String,
    /// Mac 视角项目路径（追加消息无 cwd，缺省）
    #[serde(default)]
    pub cwd: Option<String>,
    /// 远端设备 id（本机派发为 None）
    #[serde(default)]
    pub device_id: Option<String>,
    /// 展示名（本机＝「本机 (Mac)」）
    pub device_name: String,
    #[serde(default)]
    pub local: bool,
    #[serde(default)]
    pub session_id: Option<String>,
    /// 远端进程 key（statuses 校准用）
    #[serde(default)]
    pub key: Option<String>,
    /// 任务内容／消息正文
    pub text: String,
    /// sent / delegated / running / idle / failed
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
    /// 设备选择依据（dispatch 的 auto 决策）
    #[serde(default)]
    pub reason: Option<String>,
    /// 发起派发的会话（CCHIVE_SID，MCP 侧带入）
    #[serde(default)]
    pub from_session: Option<String>,
}

/// 写入口载荷（借用形态，调用侧不构造 String）
#[derive(Default)]
pub struct Entry<'a> {
    pub kind: &'a str,
    pub cwd: Option<&'a str>,
    pub device_id: Option<&'a str>,
    pub device_name: &'a str,
    pub local: bool,
    pub session_id: Option<&'a str>,
    pub key: Option<&'a str>,
    pub text: &'a str,
    pub status: &'a str,
    pub error: Option<&'a str>,
    pub reason: Option<&'a str>,
    pub from_session: Option<&'a str>,
}

/// 读-改-写串行锁（MCP 并发派发 + 列表状态校准可能同时落盘）
static LOCK: Mutex<()> = Mutex::new(());

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn store_path() -> PathBuf {
    // dev 实例独立文件（2026-10-20 事故教训：与 cchive-dev.json 同款分离）
    let name = if tauri::is_dev() {
        "cchive-dispatch-dev.json"
    } else {
        "cchive-dispatch.json"
    };
    crate::paths::home_dir()
        .join(".claude")
        .join(name)
}

fn read_all() -> Vec<DispatchRecord> {
    let mut list: Vec<DispatchRecord> = std::fs::File::open(store_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default();
    // 防御旧文件乱序：展示恒按时间倒序
    list.sort_by(|a, b| b.at.cmp(&a.at));
    list
}

fn write_all(list: &[DispatchRecord]) {
    let Ok(s) = serde_json::to_string_pretty(list) else {
        return;
    };
    let p = store_path();
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = p.with_extension("json.tmp");
    if std::fs::write(&tmp, s).is_ok() {
        let _ = std::fs::rename(&tmp, &p);
    }
}

fn clip_text(s: &str) -> String {
    if s.chars().count() <= MAX_TEXT_CHARS {
        return s.to_string();
    }
    let head: String = s.chars().take(MAX_TEXT_CHARS).collect();
    format!("{head}…（已截断）")
}

/// 写一条记录并广播（app 为 None 时不广播——纯内部调用场景）
pub fn record(app: Option<&AppHandle>, e: Entry<'_>) -> DispatchRecord {
    let now = now_ms();
    let rec = DispatchRecord {
        id: crate::chatline::gen_uuid(),
        at: now,
        updated_at: now,
        kind: e.kind.to_string(),
        cwd: e.cwd.map(String::from),
        device_id: e.device_id.map(String::from),
        device_name: e.device_name.to_string(),
        local: e.local,
        session_id: e.session_id.map(String::from),
        key: e.key.map(String::from),
        text: clip_text(e.text),
        status: e.status.to_string(),
        error: e.error.map(String::from),
        reason: e.reason.map(String::from),
        from_session: e.from_session.map(String::from),
    };
    {
        let _g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut list = read_all();
        list.insert(0, rec.clone());
        list.truncate(MAX_RECORDS);
        write_all(&list);
    }
    if let Some(app) = app {
        let _ = app.emit(CHANGED_EVENT, json!({}));
    }
    rec
}

/// 记录列表（op：dispatch_log）。远端记录做一次机会性进程态校准：
/// 网络调用在锁外完成，只有状态确有变化才回写，避免并发派发被拖慢。
pub fn list_inner() -> Value {
    let mut records = read_all();
    let updates = refresh_plan(&records);
    if !updates.is_empty() {
        apply_updates(&updates);
        for r in records.iter_mut() {
            if let Some((_, s)) = updates.iter().find(|(id, _)| id == &r.id) {
                r.status = s.clone();
                r.updated_at = now_ms();
            }
        }
    }
    json!({ "records": records })
}

/// 需要校准的记录 → (id, 新状态)。远端 statuses 并发拉取（每设备一线程）。
fn refresh_plan(records: &[DispatchRecord]) -> Vec<(String, String)> {
    let now = now_ms();
    let mut device_ids: Vec<String> = records
        .iter()
        .filter(|r| eligible(r, now))
        .filter_map(|r| r.device_id.clone())
        .collect();
    device_ids.sort();
    device_ids.dedup();
    if device_ids.is_empty() {
        return Vec::new();
    }
    let devices = crate::devices::read_devices();
    let (tx, rx) =
        std::sync::mpsc::channel::<(String, Result<Vec<String>, String>)>();
    for id in device_ids {
        let Some(d) = devices.iter().find(|x| x.id == id).cloned() else {
            continue;
        };
        let tx = tx.clone();
        std::thread::spawn(move || {
            let r = crate::devices::device_call(
                &d,
                "statuses",
                json!({}),
                STATUS_TIMEOUT,
            )
            .map(|v| {
                v.as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| {
                                // 旧 agent 缺 running 字段：按在册即运行处理
                                let running = x
                                    .get("running")
                                    .and_then(|b| b.as_bool())
                                    .unwrap_or(true);
                                if !running {
                                    return None;
                                }
                                x.get("key")
                                    .and_then(|k| k.as_str())
                                    .map(String::from)
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            });
            let _ = tx.send((id, r));
        });
    }
    drop(tx);
    let mut running: HashMap<String, HashSet<String>> = HashMap::new();
    for (id, r) in rx {
        if let Ok(keys) = r {
            running.insert(id, keys.into_iter().collect());
        }
    }
    let mut out = Vec::new();
    for r in records {
        let Some(keys) = r.device_id.as_ref().and_then(|id| running.get(id)) else {
            continue; // 设备离线/未注册：保持上次状态
        };
        if let Some(s) = next_status(r, keys, now) {
            out.push((r.id.clone(), s.to_string()));
        }
    }
    out
}

fn eligible(r: &DispatchRecord, now: u64) -> bool {
    !r.local
        && r.status != "failed"
        && r.key.is_some()
        && now.saturating_sub(r.at) <= REFRESH_WINDOW_MS
}

/// 状态跃迁：在跑→running；超过阈值仍不在跑→idle（不臆造“完成”）。
fn next_status(r: &DispatchRecord, running: &HashSet<String>, now: u64) -> Option<&'static str> {
    let key = r.key.as_deref()?;
    if running.contains(key) {
        return (r.status != "running").then_some("running");
    }
    if now.saturating_sub(r.at) > IDLE_AFTER_MS
        && matches!(r.status.as_str(), "sent" | "delegated" | "running")
    {
        return Some("idle");
    }
    None
}

/// 锁内重读后按 id 合并状态（防覆盖锁外期间新写入的记录）
fn apply_updates(updates: &[(String, String)]) {
    let _g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut list = read_all();
    let mut changed = false;
    for r in list.iter_mut() {
        if let Some((_, s)) = updates.iter().find(|(id, _)| id == &r.id) {
            if r.status != *s {
                r.status = s.clone();
                r.updated_at = now_ms();
                changed = true;
            }
        }
    }
    if changed {
        write_all(&list);
    }
}

// ---------------- tauri command（桌面态前端 invoke；远程态/MCP 走 http.rs 同名 op）----------------

#[tauri::command]
pub async fn dispatch_log() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(list_inner)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(status: &str, key: Option<&str>, at: u64) -> DispatchRecord {
        DispatchRecord {
            id: "x".into(),
            at,
            updated_at: at,
            kind: "dispatch".into(),
            cwd: None,
            device_id: Some("d".into()),
            device_name: "云盒".into(),
            local: false,
            session_id: None,
            key: key.map(String::from),
            text: "任务".into(),
            status: status.into(),
            error: None,
            reason: None,
            from_session: None,
        }
    }

    /// 状态校准：在跑→running；刚派出不判 idle；超时不在跑→idle；failed 不动
    #[test]
    fn status_transitions() {
        let now = 1_000_000u64;
        let keys: HashSet<String> = ["k1".to_string()].into_iter().collect();
        assert_eq!(next_status(&rec("sent", Some("k1"), now), &keys, now), Some("running"));
        assert_eq!(next_status(&rec("running", Some("k1"), now), &keys, now), None);
        // 刚派出（<60s）不在跑：不判 idle
        assert_eq!(next_status(&rec("sent", Some("k2"), now - 5_000), &keys, now), None);
        // 超时不在跑：idle
        assert_eq!(next_status(&rec("sent", Some("k2"), now - 120_000), &keys, now), Some("idle"));
        // 无 key：不做判定
        assert_eq!(next_status(&rec("sent", None, 0), &keys, now), None);
    }

    /// 落盘形状：camelCase + 旧记录缺字段可解析（向后兼容）
    #[test]
    fn record_roundtrip() {
        let s = serde_json::to_string(&rec("sent", Some("k"), 1)).unwrap();
        assert!(s.contains("\"deviceName\":\"云盒\""));
        assert!(s.contains("\"updatedAt\":1"));
        let legacy: DispatchRecord = serde_json::from_str(
            r#"{"id":"y","at":2,"kind":"send","deviceName":"d","text":"t","status":"sent"}"#,
        )
        .unwrap();
        assert!(legacy.device_id.is_none() && legacy.key.is_none());
        assert!(!legacy.local);
    }

    /// 长任务书截断在字符边界（不能切坏 UTF-8）
    #[test]
    fn text_clip() {
        let long = "任务".repeat(MAX_TEXT_CHARS);
        let out = clip_text(&long);
        assert!(out.starts_with("任务任务"));
        assert!(out.ends_with("（已截断）"));
        assert_eq!(clip_text("短").as_str(), "短");
    }
}
