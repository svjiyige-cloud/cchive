//! 侧栏分组聚合（store 扫描与 subs 拼装共用）：
//! 1. 设备分组——jsonl 所在 munged 目录是项目锚，行内 cwd 与目录名 munge
//!    匹配的归「本机」，不匹配的（remotedev 等异机同步进来的会话）按 cwd
//!    路径风格归异机设备组。组键以目录为锚不再按行内 cwd 拆组，否则同一
//!    物理目录会被异机 cwd 撕成两个并列组（unified-service 82＋4 实录）。
//! 2. 父级目录视图——SubsFile.dir_views 显式配置的父目录：其下已订阅的
//!    直接子目录组聚合为父目录组（不做任何自动判定，未配置一律平铺）。
//!    父组只列子目录条目，点开子目录才列其会话（0..n 条不设假设）。

use crate::store::{munge_cwd, SessionMeta};
use crate::subs::{DelegatedInfo, SideData, SideGroup};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};

/// 组内按设备拆分的子分组（本机恒在首位，异机按最近活跃降序）
#[derive(Serialize, Clone)]
pub struct DeviceGroup {
    /// 设备显示名：「本机」或异机 cwd 推出的可读标识（如 ubuntu）
    pub device: String,
    /// 是否本机（行内 cwd 与所在 munged 目录匹配）
    pub local: bool,
    pub sessions: Vec<SessionMeta>,
}

/// 子目录条目：物理目录视图（dir_views 折叠）与自定义目录（smart 组按
/// 来源项目归类）共用载体——都是「点开才列 0..n 条会话」的下级条目。
/// kind 标成员来源（"dir" 订阅组 / "import" 导入组），前端据此裁剪子条目操作
#[derive(Serialize, Clone)]
pub struct SideChild {
    pub cwd: String,
    pub kind: &'static str,
    pub sessions: Vec<SessionMeta>,
    pub last_active: u64,
}

/// 异机 cwd → 可读设备名：/home/<user>/… 与 /Users/<user>/… 取 <user>，
/// 其余取首段（如 /srv/app → srv）；取不到给「异机」。只做显示名，分组
/// 键仍是真实行内 cwd（munged 反推有歧义，不伪造路径）
fn device_label(cwd: &str) -> String {
    let mut seg = cwd.trim_start_matches('/').split('/');
    match (seg.next(), seg.next()) {
        (Some("home" | "Users"), Some(u)) if !u.is_empty() => u.to_string(),
        (Some(first), _) if !first.is_empty() => first.to_string(),
        _ => "异机".into(),
    }
}

/// cwd 是否属于本机：落在本机 HOME 下才算。异机同步拉回的会话（如 hosta
/// 的 /home/user/…）在任何组里都不能被当成本机——隐式判定目录的锚本身
/// 就是远端路径，只按「与锚相同」判会把云端会话错标成本机
pub fn cwd_is_local(cwd: &str) -> bool {
    let home = crate::paths::home_str();
    if home.is_empty() || cwd.is_empty() {
        return false;
    }
    let home = home.trim_end_matches('/');
    cwd == home || cwd.starts_with(&format!("{home}/"))
}

/// 目录桶内会话按设备拆分：dir_munged 是目录锚（munged 目录名或订阅 cwd
/// 的 munge 结果）。返回按「本机在前、异机最近活跃在前」排好的子分组。
/// 判定口径：cwd 在本机 HOME 下 **或** 与目录锚相同（后者兼容 /tmp 等
/// 非 HOME 项目）；传空锚（""）则只按 HOME 判——隐式判定目录用它。
pub fn split_devices(dir_munged: &str, sessions: &[SessionMeta]) -> Vec<DeviceGroup> {
    let mut local: Vec<SessionMeta> = Vec::new();
    // 异机按显示名聚合（同机多个 cwd 不拆头）：label → (sessions, last)
    let mut foreign: Vec<(String, Vec<SessionMeta>, u64)> = Vec::new();
    for m in sessions {
        if cwd_is_local(&m.cwd) || (!m.cwd.is_empty() && munge_cwd(&m.cwd) == dir_munged) {
            local.push(m.clone());
            continue;
        }
        let label = device_label(&m.cwd);
        match foreign.iter_mut().find(|(l, _, _)| *l == label) {
            Some(slot) => {
                slot.2 = slot.2.max(m.last_active);
                slot.1.push(m.clone());
            }
            None => foreign.push((label, vec![m.clone()], m.last_active)),
        }
    }
    let mut out = Vec::with_capacity(1 + foreign.len());
    if !local.is_empty() {
        local.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        out.push(DeviceGroup {
            device: "本机".into(),
            local: true,
            sessions: local,
        });
    }
    foreign.sort_by(|a, b| b.2.cmp(&a.2));
    for (label, mut ss, _) in foreign {
        ss.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        out.push(DeviceGroup {
            device: label,
            local: false,
            sessions: ss,
        });
    }
    out
}

/// 主导 cwd：会话数多者胜，平手取最近活跃，再平手按字典序（确定性）
fn dominant(metas: &[&SessionMeta]) -> Option<String> {
    let mut m: BTreeMap<&str, (usize, u64)> = BTreeMap::new();
    for s in metas {
        let e = m.entry(s.cwd.as_str()).or_insert((0, 0));
        e.0 += 1;
        e.1 = e.1.max(s.last_active);
    }
    m.into_iter()
        .max_by(|a, b| a.1.cmp(&b.1))
        .map(|(k, _)| k.to_string())
}

/// 目录桶 → 组键 cwd：本机候选（munge(cwd) == 目录名）里挑主导者；全不
/// 匹配（纯异机同步目录）退回桶内主导 cwd。显示值一律取真实行内 cwd，
/// 不反推目录名（双横线分不清 / 与 .）
pub fn bucket_anchor(dirname: &str, metas: &[SessionMeta]) -> String {
    let local: Vec<&SessionMeta> = metas
        .iter()
        .filter(|m| munge_cwd(&m.cwd) == dirname)
        .collect();
    if !local.is_empty() {
        dominant(&local)
    } else {
        dominant(&metas.iter().collect::<Vec<_>>())
    }
    .unwrap_or_default()
}

/// 目录桶整体归并进分组表（scan_groups_impl 用）：组键以目录为锚，
/// 空 bucket（目录内无有效会话）由空键自然跳过
pub fn merge_bucket(
    groups: &mut BTreeMap<String, Vec<SessionMeta>>,
    dirname: &str,
    bucket: Vec<SessionMeta>,
) {
    let key = bucket_anchor(dirname, &bucket);
    if !key.is_empty() {
        groups.entry(key).or_default().extend(bucket);
    }
}

/// split_devices 的侧栏口径：拆完只剩一个设备就收平铺（不产嵌套字段，
/// 前端平铺渲染；远端旧缓存缺字段同款回落）
pub fn side_devices(dir_munged: &str, sessions: &[SessionMeta]) -> Vec<DeviceGroup> {
    let mut ds = split_devices(dir_munged, sessions);
    if ds.len() <= 1 {
        ds.clear();
    }
    ds
}

/// 已知项目根前缀（桶名剥前缀得裸项目名）：本机 Mac 主根 ＋ 云端同步根
/// （session-sync.sh 的映射约定 -Users-Apple--p-projects-X ↔ -home-ubuntu-projects-X）
const PROJECT_ROOTS: &[&str] = &["-Users-Apple--p-projects-", "-home-ubuntu-projects-"];

fn bare_name(dirname: &str) -> Option<&str> {
    PROJECT_ROOTS.iter().find_map(|r| dirname.strip_prefix(r))
}

/// 同名项目跨目录合并：云端桶（-home-* 前缀）并入本机同名桶。异机会话
/// 的 cwd 与本机目录名 munge 不符，merge_bucket 后自然落进 split_devices
/// 的异机设备段；无本机同名桶的纯云端项目保持独立（桶自身为锚）。
pub fn merge_device_buckets(buckets: &mut BTreeMap<String, Vec<SessionMeta>>) {
    let foreign: Vec<String> = buckets
        .keys()
        .filter(|d| d.starts_with("-home-"))
        .cloned()
        .collect();
    for f in foreign {
        let bare = bare_name(&f).unwrap_or("");
        if bare.is_empty() {
            continue;
        }
        let host = buckets.keys().find_map(|d| {
            if d.starts_with("-home-") {
                return None;
            }
            bare_name(d).filter(|b| *b == bare).map(|_| d.to_string())
        });
        if let Some(h) = host {
            if let Some(bucket) = buckets.remove(&f) {
                buckets.entry(h).or_default().extend(bucket);
            }
        }
    }
}

/// 全量分组按归档集合拆分：归档的不进分组、单独聚成归档区（最新在前）。
/// 空组（整组归档）剔除。组内同样最新在前——两条路径（快照/全量扫描）
/// 的会话原始顺序都是订阅存储序，这里统一按 last_active 收口。
/// 设备子分组/子目录条目同步拆（归档会话只留归档区，防双显）；设备拆完
/// 只剩一个就收平铺口径（前端不再画设备头）。
pub fn split_archived(
    groups: Vec<SideGroup>,
    arch: &std::collections::HashSet<&str>,
    delegated: BTreeMap<String, DelegatedInfo>,
) -> SideData {
    let mut kept = Vec::with_capacity(groups.len());
    let mut archived = Vec::new();
    for g in groups {
        let SideGroup {
            cwd,
            kind,
            sessions,
            devices,
            children,
        } = g;
        let mut keep = Vec::new();
        for s in sessions {
            if arch.contains(s.id.as_str()) {
                archived.push(s);
            } else {
                keep.push(s);
            }
        }
        keep.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        let (devices, children) = split_archived_nested(devices, children, arch);
        if !keep.is_empty() {
            kept.push(SideGroup {
                cwd,
                kind,
                sessions: keep,
                devices,
                children,
            });
        }
    }
    archived.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    SideData {
        groups: kept,
        archived,
        delegated,
        lineage: crate::lineage::lineage_map(),
        // 完成提醒集合由 side_data_*_inner 返回前补（此处无 SubsFile）
        watch_sessions: vec![],
        watch_dirs: vec![],
    }
}

/// 侧栏归档拆分的嵌套部分（split_archived 用）：设备子分组/子目录
/// 条目按归档集合同步滤，归档会话只留归档区防双显；设备拆完只剩一个
/// 就收平铺口径
pub fn split_archived_nested(
    mut devices: Vec<DeviceGroup>,
    mut children: Vec<SideChild>,
    arch: &std::collections::HashSet<&str>,
) -> (Vec<DeviceGroup>, Vec<SideChild>) {
    devices.retain_mut(|d| {
        d.sessions.retain(|s| !arch.contains(s.id.as_str()));
        !d.sessions.is_empty()
    });
    if devices.len() <= 1 {
        devices.clear();
    }
    children.retain_mut(|c| {
        c.sessions.retain(|s| !arch.contains(s.id.as_str()));
        !c.sessions.is_empty()
    });
    (devices, children)
}

fn parent_cwd(cwd: &str) -> Option<String> {
    let t = cwd.trim_end_matches('/');
    match t.rfind('/') {
        Some(i) if i > 0 => Some(t[..i].to_string()),
        _ => None, // 单段路径（/x）没有可挂的父目录
    }
}

/// 父级目录视图（显式配置，无自动判定）：dir_views 是父目录 → 成员子目录
/// 列表，成员空表＝通配（聚合该父目录下全部已订阅子目录）。成员命中的
/// 已订阅直接子目录组（kind "dir"）聚合为一个父目录组，子目录降为
/// children；父目录本身已订阅（有同 cwd 组）则并入该组 children。import/
/// smart 组不参与；父组占据首个子组的位置，子组平铺会话随 children 走
/// （父组只列子目录，不直接铺会话）。收过 children 的组不再上折（防嵌套
/// 配置丢层级）
pub fn fold_dir_views(
    mut groups: Vec<SideGroup>,
    dir_views: &BTreeMap<String, Vec<String>>,
) -> Vec<SideGroup> {
    if dir_views.is_empty() {
        return groups;
    }
    let mut drop: HashSet<usize> = HashSet::new();
    for (parent, members) in dir_views {
        // 候选：已订阅的直接子目录组且在成员表里（空表＝通配全收）
        let idxs: Vec<usize> = groups
            .iter()
            .enumerate()
            .filter(|(_, g)| {
                g.kind == "dir"
                    && g.children.is_empty()
                    && parent_cwd(&g.cwd).as_deref() == Some(parent.as_str())
                    && (members.is_empty() || members.contains(&g.cwd))
            })
            .map(|(i, _)| i)
            .collect();
        if idxs.is_empty() {
            continue;
        }
        let mut children: Vec<SideChild> = idxs
            .iter()
            .map(|&i| {
                let g = &groups[i];
                SideChild {
                    cwd: g.cwd.clone(),
                    kind: "dir",
                    sessions: g.sessions.clone(),
                    last_active: g.sessions.first().map(|s| s.last_active).unwrap_or(0),
                }
            })
            .collect();
        children.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        // 父目录本身也订阅过（或已是目录视图组）：children 与平铺会话并入
        // 既有组，避免同 cwd 双组
        match groups.iter().position(|g| g.kind == "dir" && g.cwd == *parent) {
            Some(ei) => {
                let ex = &mut groups[ei];
                ex.children.extend(children);
                ex.children.sort_by(|a, b| b.last_active.cmp(&a.last_active));
                for s in ex.children.iter().flat_map(|c| c.sessions.iter()) {
                    if !ex.sessions.iter().any(|x| x.id == s.id) {
                        ex.sessions.push(s.clone());
                    }
                }
                ex.sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
                drop.extend(idxs);
            }
            // 首个子组位升格为父组（父目录本身未订阅）
            None => {
                let first = idxs[0];
                drop.extend(&idxs[1..]);
                let sessions: Vec<SessionMeta> = children
                    .iter()
                    .flat_map(|c| c.sessions.iter().cloned())
                    .collect();
                let g = &mut groups[first];
                g.cwd = parent.clone();
                g.devices.clear();
                g.sessions = sessions;
                g.children = children;
            }
        }
    }
    if drop.is_empty() {
        return groups;
    }
    groups
        .into_iter()
        .enumerate()
        .filter_map(|(i, g)| if drop.contains(&i) { None } else { Some(g) })
        .collect()
}

/// 路径 basename（去尾斜杠后取末段；空路径返回空串）
fn base_of(p: &str) -> &str {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

/// import 成员并流：与某订阅 dir 组「同项目」的成员并进该组——判定先按
/// munge 同物理目录（最强信号），再按 basename 同名（unified-service ↔
/// /home/user/projects/unified-service 这类异机同步会话）。并入后重算
/// 设备段：成员 cwd 与订阅锚不符，天然落异机设备组（如「ubuntu」）；平铺
/// 全集同步扩充。判不上的成员保持 import 组独立显示，不强行归并。
/// 返回仍需独立成组的 (cwd, sessions)
pub fn merge_imports_into_dirs(
    dirs: &mut [SideGroup],
    imports: Vec<(String, Vec<SessionMeta>)>,
) -> Vec<(String, Vec<SessionMeta>)> {
    let mut rest: Vec<(String, Vec<SessionMeta>)> = Vec::new();
    let mut touched: Vec<usize> = Vec::new();
    for (cwd, metas) in imports {
        let mut stay = Vec::new();
        for meta in metas {
            let base = base_of(&meta.cwd);
            let hit = dirs.iter().position(|g| {
                !base.is_empty()
                    && g.kind == "dir"
                    && (munge_cwd(&g.cwd) == munge_cwd(&meta.cwd) || base_of(&g.cwd) == base)
            });
            match hit {
                Some(i) => {
                    dirs[i].sessions.push(meta);
                    if !touched.contains(&i) {
                        touched.push(i);
                    }
                }
                None => stay.push(meta),
            }
        }
        if !stay.is_empty() {
            rest.push((cwd, stay));
        }
    }
    for i in touched {
        let g = &mut dirs[i];
        g.sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        g.devices = side_devices(&munge_cwd(&g.cwd), &g.sessions);
    }
    rest
}

// 测试体量增长后独立文件维护（与 store/subs 同款 #[path] 模式）
#[cfg(test)]
#[path = "grouping_tests.rs"]
mod tests;
