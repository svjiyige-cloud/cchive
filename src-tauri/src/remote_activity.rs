//! 异机会话的实时活跃（2026-11-11 用户定案「接实时状态」）。
//!
//! 背景：异机（如 hosta）会话的 jsonl 由 session-sync 每 5 分钟档拉回，mtime 是
//! 脉冲式更新——activity.rs 的 `FOREIGN_ACTIVE_SECS` 宽窗只是滞后兜底，会话在
//! 云端实际跑着时，绿点仍可能整段熄灭，「只看活跃」筛不到人。
//!
//! 这里改为直接问设备 agent：每 `POLL_SECS` 拉一次各注册设备的 `statuses`，
//! 判活口径 = `running && (busy || idle_ms < REMOTE_ACTIVE_IDLE_MS)`：
//! - busy：轮次进行中（send 置位、result 帧复位），覆盖长工具执行期 jsonl
//!   不写盘的静默段；
//! - idle_ms：会话 jsonl 距上次写入（agent 侧同口径），覆盖外部写入/等待输入。
//!
//! 结果存进程内两个集合：`known`（设备认得的所有会话，含已退出）与 `active`
//! （其中在干的）。`activity::active_ids` 据此做「设备权威」判定——认得不亮即
//! 立即判暗，不落回 11 分钟 mtime 宽窗；设备不可达才退回本地启发式。
//! 活跃边界变化经 `watcher::emit_activity` 即时广播（前端事件驱动，无需轮询）。

use serde_json::Value;
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// 活跃窗口：idle_ms 小于它即算活跃。比本机 15s+60s 滞后宽——远端 jsonl 写入
/// 节奏本就比本机稀（会话由 agent 托管、工具执行期静默），过窄会闪断绿点。
const REMOTE_ACTIVE_IDLE_MS: i64 = 120_000;
/// 轮询间隔：10s 一次（设备数少、tail:0 载荷小），远端活跃与本机绿点观感一致
const POLL_SECS: u64 = 10;
/// 单设备调用超时：设备离线时别把整轮拖住（各设备并行）
const CALL_TIMEOUT_SECS: u64 = 4;

static REMOTE_ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
/// 可达设备「认得」的全部会话 id（含已退出条目——agent 的 procs 不删退出项）。
/// 用它与活跃集配合做「设备权威」：认得但不在活跃集 = 刚停/已闲，立即判暗，
/// 不再落回 FOREIGN_ACTIVE_SECS 的 11 分钟 mtime 宽窗。
static REMOTE_KNOWN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn store() -> &'static Mutex<HashSet<String>> {
    REMOTE_ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

fn known_store() -> &'static Mutex<HashSet<String>> {
    REMOTE_KNOWN.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 当前远端活跃会话 id 集合（与 activity::active_ids 的 stem 同口径）。
pub fn active_set() -> HashSet<String> {
    store().lock().unwrap().clone()
}

/// 可达设备认得的会话 id 集合（设备可达即权威，见 REMOTE_KNOWN 注释）
pub fn known_set() -> HashSet<String> {
    known_store().lock().unwrap().clone()
}

/// 从一次 statuses 响应分类：(known, active)。
/// known = 设备认得的所有会话 id（含 running=false）；active = 其中在干的。
/// 会话 id 优先 live_sid（= 本地 synced jsonl 文件名 stem），未回填时用 key。
pub fn classify_statuses(list: &[Value]) -> (HashSet<String>, HashSet<String>) {
    let mut known = HashSet::new();
    let mut active = HashSet::new();
    for s in list {
        let Some(id) = s
            .get("live_sid")
            .and_then(Value::as_str)
            .or_else(|| s.get("key").and_then(Value::as_str))
        else {
            continue;
        };
        known.insert(id.to_string());
        if s.get("running").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let busy = s.get("busy").and_then(Value::as_bool).unwrap_or(false);
        // idle_ms 可能是浮点（agent 侧 Date.now()-mtimeMs 是小数；实测
        // 3926.07 形态）——as_i64 对浮点返回 None，必须回落 as_f64
        let idle = s.get("idle_ms").and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f as i64))
        });
        // 旧版 agent 无 idle_ms/busy → 无从判断，宁可不亮（不误亮僵尸会话）
        let on = match (busy, idle) {
            (true, _) => true,
            (false, Some(ms)) => ms < REMOTE_ACTIVE_IDLE_MS,
            (false, None) => false,
        };
        if on {
            active.insert(id.to_string());
        }
    }
    (known, active)
}

/// 拉一轮所有设备的会话状态（设备并行、各自超时，任一失败静默跳过）
fn poll_once() -> (HashSet<String>, HashSet<String>) {
    let devs = crate::devices::read_devices();
    let mut known = HashSet::new();
    let mut active = HashSet::new();
    if devs.is_empty() {
        return (known, active);
    }
    let (tx, rx) = std::sync::mpsc::channel::<(HashSet<String>, HashSet<String>)>();
    for d in devs {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let r = crate::devices::device_call(
                &d,
                "statuses",
                serde_json::json!({ "tail": 0 }),
                Duration::from_secs(CALL_TIMEOUT_SECS),
            );
            if let Ok(Value::Array(arr)) = r {
                let _ = tx.send(classify_statuses(&arr));
            }
        });
    }
    drop(tx);
    for (k, a) in rx {
        known.extend(k);
        active.extend(a);
    }
    (known, active)
}

/// 发布一轮结果：更新两集合 + 对活跃边界变化发 activity_changed（即时点亮/熄灭）
fn publish(known: HashSet<String>, next: HashSet<String>) {
    {
        let mut s = known_store().lock().unwrap();
        *s = known;
    }
    let prev = {
        let mut s = store().lock().unwrap();
        let prev = s.clone();
        *s = next.clone();
        prev
    };
    for id in next.difference(&prev) {
        crate::watcher::emit_activity(id, true);
    }
    for id in prev.difference(&next) {
        crate::watcher::emit_activity(id, false);
    }
}

/// 启动轮询线程（lib.rs setup 调用，须在 watcher::set_app 之后；设备表为空安全空转）
pub fn start() {
    std::thread::spawn(move || loop {
        let (known, next) = poll_once();
        publish(known, next);
        std::thread::sleep(Duration::from_secs(POLL_SECS));
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn active_of(v: &Value) -> HashSet<String> {
        classify_statuses(v.as_array().unwrap()).1
    }
    fn known_of(v: &Value) -> HashSet<String> {
        classify_statuses(v.as_array().unwrap()).0
    }

    #[test]
    fn busy_session_is_active() {
        let v = json!([{"running": true, "busy": true, "idle_ms": 999_999, "live_sid": "a"}]);
        assert!(active_of(&v).contains("a"));
    }

    #[test]
    fn fresh_write_is_active() {
        let v = json!([{"running": true, "busy": false, "idle_ms": 30_000, "live_sid": "b"}]);
        assert!(active_of(&v).contains("b"));
    }

    #[test]
    fn float_idle_ms_is_parsed() {
        // agent 实测返回小数（3926.070556640625）；as_i64 对浮点返 None 的坑
        let v = json!([{"running": true, "busy": false, "idle_ms": 3926.07, "live_sid": "bf"}]);
        assert!(active_of(&v).contains("bf"));
    }

    #[test]
    fn stale_idle_is_known_but_not_active() {
        let v = json!([{"running": true, "busy": false, "idle_ms": 3_600_000, "live_sid": "c"}]);
        assert!(known_of(&v).contains("c"));
        assert!(!active_of(&v).contains("c"));
    }

    #[test]
    fn dead_process_is_known_but_not_active() {
        let v = json!([{"running": false, "busy": true, "idle_ms": 10, "live_sid": "d"}]);
        assert!(known_of(&v).contains("d"));
        assert!(!active_of(&v).contains("d"));
    }

    #[test]
    fn legacy_agent_without_idle_is_not_active() {
        let v = json!([{"running": true, "live_sid": "e"}]);
        assert!(known_of(&v).contains("e"));
        assert!(!active_of(&v).contains("e"));
    }

    #[test]
    fn falls_back_to_key_when_live_sid_missing() {
        let v = json!([{"running": true, "busy": true, "key": "k1"}]);
        assert!(active_of(&v).contains("k1"));
    }
}
