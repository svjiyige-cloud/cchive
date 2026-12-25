//! 会话分发关联（子→主）：dispatch_task／create_session 拉起子会话时
//! 快照主会话，子会话侧显示「来自主会话」入口、点击跳转打开。
//! 存储是独立小文件 ~/.claude/cchive-lineage.json（本模块独占＝单一数据源），
//! 键＝子会话 id；主会话侧快照 id＋标题（后续改名/归档不影响按 id 打开）。
//! 新会话 spawn 时还没有 sid：先以 spawn 键挂 pending，cc init 拿到真 sid
//! 后晋升落盘（进程内态，app 重启丢失可接受——分发即 init 几乎同刻）。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// 主会话快照（分发时刻）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ParentLink {
    pub sid: String,
    /// 分发时刻标题（仅展示；打开一律按 sid 解析）
    pub title: String,
    pub at: u64,
}

fn lineage_file() -> PathBuf {
    let home = crate::paths::home_str();
    // dev 实例独立文件（2026-10-20 事故教训，与 cchive-dev.json 同款分离）
    let name = if tauri::is_dev() { "cchive-lineage-dev.json" } else { "cchive-lineage.json" };
    PathBuf::from(home).join(".claude").join(name)
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 磁盘表读写（路径参数化给测试；损坏按空表处理）
fn load(p: &std::path::Path) -> BTreeMap<String, ParentLink> {
    std::fs::read(p)
        .ok()
        .and_then(|d| serde_json::from_slice(&d).ok())
        .unwrap_or_default()
}

fn save(p: &std::path::Path, m: &BTreeMap<String, ParentLink>) {
    if let Ok(j) = serde_json::to_vec(m) {
        let _ = std::fs::write(p, j);
    }
}

/// 载荷用：全量关联表（子 sid → 主会话快照）
pub fn lineage_map() -> BTreeMap<String, ParentLink> {
    load(&lineage_file())
}

// pending：spawn 键 → 主会话 id（init 前新会话还没有 sid）
fn pending() -> &'static Mutex<BTreeMap<String, String>> {
    static P: std::sync::OnceLock<Mutex<BTreeMap<String, String>>> = std::sync::OnceLock::new();
    P.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// 分发时刻登记（start 拿到 spawn 键与主会话 id 时）
pub fn note_pending(spawn_key: &str, parent_sid: &str) {
    if spawn_key.is_empty() || parent_sid.is_empty() {
        return;
    }
    pending()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(spawn_key.to_string(), parent_sid.to_string());
}

/// 快照主会话（找得到 jsonl 取最新标题；找不到存空串——展示时回退 id 前缀）
fn snapshot_parent(parent_sid: &str) -> ParentLink {
    let title = crate::store::find_session_by_id_inner(parent_sid.to_string())
        .map(|m| m.title)
        .unwrap_or_default();
    ParentLink {
        sid: parent_sid.to_string(),
        title,
        at: now_millis(),
    }
}

/// 落一条关联（路径参数化核心，测试用临时路径不碰真实 HOME）
fn record_at(p: &std::path::Path, child_sid: &str, parent_sid: &str) {
    if child_sid.is_empty() || parent_sid.is_empty() || child_sid == parent_sid {
        return;
    }
    let mut m = load(p);
    m.insert(child_sid.to_string(), snapshot_parent(parent_sid));
    save(p, &m);
}

/// 落一条关联（子 sid 已知时：晋升或 dispatch 直接记录）
pub fn record(child_sid: &str, parent_sid: &str) {
    record_at(&lineage_file(), child_sid, parent_sid);
}

/// cc init 拿到真 sid：把 spawn 键上的 pending 晋升为 sid 关联
fn promote_into(p: &std::path::Path, spawn_key: &str, child_sid: &str) {
    let parent = pending()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(spawn_key);
    if let Some(par) = parent {
        record_at(p, child_sid, &par);
    }
}

pub fn promote(spawn_key: &str, child_sid: &str) {
    promote_into(&lineage_file(), spawn_key, child_sid);
}

// 测试体量增长后独立文件维护（与 store/subs 同款 #[path] 模式）
#[cfg(test)]
#[path = "lineage_tests.rs"]
mod tests;
