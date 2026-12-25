//! 侧栏自定义分组（cchive.json 配置体系，单一数据源在 Rust）：
//! 1. 目录视图（按目录显示）——SubsFile.dir_views：父目录 → 成员子目录。
//!    「按目录显示」＝只把当前目录加进父视图（增量）；「聚合同级」快捷项
//!    ＝父目录全量子目录（未订阅的同级自动订阅＋成员通配，新子目录随订
//!    阅自动进视图）；「解散」＝移除父视图配置。子目录条目点开列其会话
//!    （0..n 条，不设单会话假设）。
//! 2. 自定义目录（虚拟父目录）——用户命名，成员是**目录 cwd 集合**（聚合
//!    单位是目录组；订阅组与独立导入组都可作成员）：成员组整组取入
//!    children（组语义保留，全部会话随组走）。成员目录退订/删除后子条目
//!    自然消失，无残留。

use crate::grouping::SideChild;
use crate::store::SessionMeta;
use crate::subs::{read_subs, write_subs, SideGroup, SubsFile, SUBS_LOCK};
use serde::{Deserialize, Serialize};

/// 自定义目录（虚拟父目录：成员＝目录 cwd 集合）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SmartDir {
    pub name: String,
    /// 成员目录 cwd（订阅组或独立导入组，聚合单位是目录组）
    pub dirs: Vec<String>,
    pub created_at: u64,
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// cwd 的父目录路径（单段路径无父）
fn parent_of(cwd: &str) -> Option<String> {
    let t = cwd.trim_end_matches('/');
    match t.rfind('/') {
        Some(i) if i > 0 => Some(t[..i].to_string()),
        _ => None,
    }
}

/// 「按目录显示」：只把 cwd 这一个目录加进其父目录的视图（增量——已有
/// 成员不覆盖，通配态保持通配不缩窄）
#[tauri::command]
pub fn dir_view_add(cwd: String) -> SubsFile {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    if let Some(parent) = parent_of(&cwd) {
        let members = s.dir_views.entry(parent).or_default();
        // 通配（空表）保持全收；显式成员表去重追加
        if !members.is_empty() && !members.contains(&cwd) {
            members.push(cwd);
        }
        write_subs(&s);
    }
    s
}

/// 解散父目录的目录视图（成员配置移除，子目录组回顶层平铺）
#[tauri::command]
pub fn dir_view_disband(parent: String) -> SubsFile {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    s.dir_views.remove(&parent);
    write_subs(&s);
    s
}

/// 「把同级目录聚合到父目录」快捷项：把与 cwd 同物理父目录的**全部**项目
/// 目录聚合到父目录的目录视图——未订阅的同级自动整组订阅（「聚合同级」
/// 意图＝要看到它们全，白名单随之扩；退订照常可退），成员置通配（此后新
/// 订阅的同级自动进视图）。兄弟发现走全量扫描的真实 cwd 锚（spawn_blocking
/// 跑，一次性动作），不被 munged 歧义干扰
#[tauri::command]
pub async fn aggregate_siblings(cwd: String) -> Result<SubsFile, String> {
    tauri::async_runtime::spawn_blocking(move || aggregate_siblings_inner(cwd))
        .await
        .map_err(|e| e.to_string())?
}

fn aggregate_siblings_inner(cwd: String) -> Result<SubsFile, String> {
    let Some(parent) = parent_of(&cwd) else {
        return Err("该目录没有父目录".into());
    };
    let mut s = read_subs();
    for g in crate::store::scan_groups() {
        if parent_of(&g.cwd).as_deref() != Some(parent.as_str()) {
            continue;
        }
        // 未订阅的同级：整组自动订阅（成员＝该组全部会话）
        if !s.dirs.iter().any(|d| d.cwd == g.cwd) {
            s.dirs.push(crate::subs::SubDir {
                cwd: g.cwd.clone(),
                session_ids: g.sessions.iter().map(|m| m.id.clone()).collect(),
            });
        }
    }
    // 通配成员：父目录下全部已订阅子目录（含后续新订阅的）
    s.dir_views.insert(parent, vec![]);
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    write_subs(&s);
    Ok(s)
}

/// 建自定义目录（聚合目录组）；同名＝并入成员目录（重新聚合的通道）
#[tauri::command]
pub fn smart_create(name: String, dirs: Vec<String>) -> SubsFile {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    let name = name.trim().to_string();
    if name.is_empty() || dirs.is_empty() {
        return s;
    }
    match s.smart_dirs.iter_mut().find(|d| d.name == name) {
        Some(d) => {
            for c in dirs {
                if !d.dirs.contains(&c) {
                    d.dirs.push(c);
                }
            }
        }
        None => s.smart_dirs.push(SmartDir {
            name,
            dirs,
            created_at: now_secs(),
        }),
    }
    write_subs(&s);
    s
}

/// 移出成员目录（逐个）；成员清空自动解散该目录
#[tauri::command]
pub fn smart_remove(name: String, dirs: Vec<String>) -> SubsFile {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    if let Some(d) = s.smart_dirs.iter_mut().find(|d| d.name == name) {
        d.dirs.retain(|x| !dirs.contains(x));
    }
    s.smart_dirs.retain(|d| !d.dirs.is_empty());
    write_subs(&s);
    s
}

/// 解散自定义目录（成员目录组回到顶层原位显示）
#[tauri::command]
pub fn smart_disband(name: String) -> SubsFile {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    s.smart_dirs.retain(|d| d.name != name);
    write_subs(&s);
    s
}

/// 从分组表里把自定义目录的成员组整组取出为子目录条目（归档拆分之后调用：
/// 归档会话已进归档区、空组已剔除）。成员可以是订阅组或独立导入组（import
/// 记录删除后子条目自然消失）；smart 组不作成员（防自嵌套）。成员组找不到
/// （退订/删除）自然消失；同一目录被多个自定义目录收录时先到先得
fn take_smart_groups(groups: &mut Vec<SideGroup>) -> Vec<SideGroup> {
    take_smart_groups_from(&read_subs().smart_dirs, groups)
}

fn take_smart_groups_from(conf: &[SmartDir], groups: &mut Vec<SideGroup>) -> Vec<SideGroup> {
    if conf.is_empty() {
        return vec![];
    }
    let mut out = Vec::new();
    for conf in conf {
        let mut children: Vec<SideChild> = Vec::new();
        let mut take: Vec<usize> = Vec::new();
        for (i, g) in groups.iter().enumerate() {
            if g.kind != "smart" && conf.dirs.contains(&g.cwd) {
                take.push(i);
            }
        }
        if take.is_empty() {
            continue;
        }
        for &i in &take {
            let g = &groups[i];
            children.push(SideChild {
                cwd: g.cwd.clone(),
                kind: g.kind,
                last_active: g.sessions.first().map(|s| s.last_active).unwrap_or(0),
                sessions: g.sessions.clone(),
            });
        }
        // 逆序移除保下标稳定；子目录按最近活跃降序
        for &i in take.iter().rev() {
            groups.remove(i);
        }
        children.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        let mut sessions: Vec<SessionMeta> = children
            .iter()
            .flat_map(|c| c.sessions.iter().cloned())
            .collect();
        sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        out.push(SideGroup {
            cwd: conf.name.clone(),
            kind: "smart",
            sessions,
            devices: vec![],
            children,
        });
    }
    out
}

/// 侧栏载荷拼装帮手（subs 两条路径共用）：成员组取出后，smart 组插在目录
/// 组与导入组之间
pub fn attach_smart_groups(groups: &mut Vec<SideGroup>) {
    let smart = take_smart_groups(groups);
    if smart.is_empty() {
        return;
    }
    let at = groups
        .iter()
        .position(|g| g.kind == "import")
        .unwrap_or(groups.len());
    groups.splice(at..at, smart);
}

// ---------------- 远程 http op（实现在此，http.rs 只留一行分发） ----------------

/// 应答包装：改完广播 store_changed 让桌面 UI 同步刷新
fn op_reply(app: &tauri::AppHandle, out: &SubsFile) -> Result<serde_json::Value, String> {
    use tauri::Emitter as _;
    let _ = app.emit("store_changed", ());
    serde_json::to_value(out).map_err(|e| e.to_string())
}

pub fn http_dir_view_add(
    a: &serde_json::Value,
    app: &tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    op_reply(app, &dir_view_add(crate::http::s(a, "cwd")))
}

pub fn http_dir_view_disband(
    a: &serde_json::Value,
    app: &tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    op_reply(app, &dir_view_disband(crate::http::s(a, "parent")))
}

pub fn http_aggregate_siblings(
    a: &serde_json::Value,
    app: &tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let cwd = crate::http::s(a, "cwd");
    let out = tauri::async_runtime::block_on(async move { aggregate_siblings(cwd).await })
        .map_err(|e| e.to_string())?;
    op_reply(app, &out)
}

pub fn http_smart_create(
    a: &serde_json::Value,
    app: &tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    op_reply(app, &smart_create(crate::http::s(a, "name"), crate::http::str_vec(a, "dirs")))
}

pub fn http_smart_remove(
    a: &serde_json::Value,
    app: &tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    op_reply(app, &smart_remove(crate::http::s(a, "name"), crate::http::str_vec(a, "dirs")))
}

pub fn http_smart_disband(
    a: &serde_json::Value,
    app: &tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    op_reply(app, &smart_disband(crate::http::s(a, "name")))
}

// 测试体量增长后独立文件维护（与 store/subs 同款 #[path] 模式）
#[cfg(test)]
#[path = "smartdirs_tests.rs"]
mod tests;
