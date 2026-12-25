//! 订阅管理（性能/数据逻辑全部在 Rust 侧）：
//! 持久化 ~/.claude/cchive.json；导入时直接解析粘贴文本提取会话 ID；
//! side_groups 一次扫描 + 订阅过滤，返回前端可直接渲染的侧栏数据。

use crate::grouping::{merge_imports_into_dirs, split_archived, DeviceGroup, SideChild};
use crate::store::{self, SessionMeta};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct SubDir {
    pub cwd: String,
    pub session_ids: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ImportEntry {
    pub id: String,
    pub file: String,
    pub cwd: String,
    pub title: String,
    pub last_active: u64,
}

/// 会话委托标记：sid → 目标设备（委托后本机冻结，防两头 resume 造成 jsonl 分叉）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DelegatedInfo {
    pub device: String,
    pub device_name: String,
    pub at: u64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct SubsFile {
    pub dirs: Vec<SubDir>,
    pub imports: Vec<ImportEntry>,
    /// 归档的会话 id 集合（协议层单一数据源：UI 与 mcp 都经 set_archived 修改）
    #[serde(default)]
    pub archived: Vec<String>,
    /// 已委托到远端设备的会话（协议层单一数据源：delegate/recall 落库）
    #[serde(default)]
    pub delegated: BTreeMap<String, DelegatedInfo>,
    /// 「按目录显示」：父目录 → 成员子目录 cwd 列表（显式配置，无自动
    /// 判定）。成员空表＝通配（聚合该父目录下全部已订阅子目录）；smartdirs 写
    #[serde(default, deserialize_with = "deserialize_dir_views")]
    pub dir_views: BTreeMap<String, Vec<String>>,
    /// 自定义目录（虚拟目录集合；smartdirs 读写）
    #[serde(default)]
    pub smart_dirs: Vec<crate::smartdirs::SmartDir>,
    /// 完成提醒（2026-11-13）：会话级 sid 集合——这些会话 turn 收尾时
    /// 前端响铃 + 跳转横幅（completion-notify 事件消费）
    #[serde(default)]
    pub watch_sessions: Vec<String>,
    /// 完成提醒：目录级 cwd 集合——该目录下任意会话 turn 收尾都提醒
    #[serde(default)]
    pub watch_dirs: Vec<String>,
}

/// dir_views 兼容反序列化：旧格式（字符串数组＝通配父目录列表）→ 空成员表
fn deserialize_dir_views<'de, D>(d: D) -> Result<BTreeMap<String, Vec<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::Error as _;
    let v = serde_json::Value::deserialize(d)?;
    let mut out = BTreeMap::new();
    match v {
        serde_json::Value::Array(arr) => {
            for x in arr {
                if let Some(s) = x.as_str() {
                    out.insert(s.to_string(), vec![]);
                }
            }
        }
        serde_json::Value::Object(m) => {
            for (k, v) in m {
                let list = v
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                out.insert(k, list);
            }
        }
        _ => return Err(D::Error::custom("dir_views 需为对象或字符串数组")),
    }
    Ok(out)
}

/// 子目录条目类型在 grouping::SideChild（物理目录视图与 smart 组共用）
#[derive(Serialize)]
pub struct SideGroup {
    pub cwd: String,
    pub kind: &'static str, // "dir" | "import" | "smart"
    /// 平铺全集（多设备/折叠组也始终有：搜索过滤、活跃筛选、归档拆分与
    /// 各内部消费方（digest/search/tray）都吃这个口径，嵌套只管展示）
    pub sessions: Vec<SessionMeta>,
    /// 组内设备子分组（仅多设备组携带：本机在前，异机按最近活跃降序）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<DeviceGroup>,
    /// 子目录条目（父级折叠产物；父组 cwd 是父目录，头行操作在子条目上）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<SideChild>,
}

/// 侧栏一次载荷：未归档分组 + 归档区会话（协议层拆分，前端零过滤——
/// 归档集合是这里的单一数据源，启动快照同样拆好，杜绝「归档会话闪现」）
#[derive(Serialize)]
pub struct SideData {
    pub groups: Vec<SideGroup>,
    pub archived: Vec<SessionMeta>,
    /// 委托标记随载荷带出（delegated 会话留在分组内，仅徽标提示）
    pub delegated: BTreeMap<String, DelegatedInfo>,
    /// 分发关联（子 sid → 主会话快照）：子会话侧「来自主会话」跳转入口用
    pub lineage: BTreeMap<String, crate::lineage::ParentLink>,
    /// 完成提醒集合（前端 completion-notify 消费的判定源；fast 载荷与
    /// split_archived 组装路径无 watch 数据，由 side_data_*_inner 返回前补）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub watch_sessions: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub watch_dirs: Vec<String>,
}

#[derive(Serialize)]
pub struct ImportResult {
    pub ok: u32,
    pub fail: Vec<String>,
    pub subs: SubsFile,
}

pub(crate) fn subs_path() -> PathBuf {
    let home = crate::paths::home_str();
    // dev 实例独立文件（与 port/port-dev 同款分离，2026-10-20 事故：dev 跑
    // 中间态代码与生产共享 cchive.json 写盘，订阅被清空且无法回滚）
    let name = if tauri::is_dev() { "cchive-dev.json" } else { "cchive.json" };
    PathBuf::from(home).join(".claude").join(name)
}

/// 读改写串行锁：set_archived/set_delegated/smartdirs 落库入口共用，防并发丢更新
pub(crate) static SUBS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn read_subs() -> SubsFile {
    fs::File::open(subs_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default()
}

pub(crate) fn write_subs(s: &SubsFile) {
    if let Ok(str) = serde_json::to_string_pretty(s) {
        let path = subs_path();
        // 滚动备份 + 原子写（2026-10-20 事故教训）：写前旧文件让位 .bak——
        // 订阅被误清空/写坏时至少能回滚上一版；tmp+rename 防写一半损坏
        let bak = path.with_extension("json.bak");
        let _ = fs::rename(&path, &bak);
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, str).is_ok() {
            let _ = fs::rename(&tmp, &path);
        } else {
            // tmp 写失败回滚 bak 保住原文件
            let _ = fs::rename(&bak, &path);
        }
    }
}

// ---------------- ID 提取（不引 regex，手写扫描 uuid 形态） ----------------

fn is_hex(b: u8) -> bool {
    b.is_ascii_hexdigit()
}

fn uuid_at(b: &[u8], i: usize) -> bool {
    let seg = |o: usize, n: usize| (0..n).all(|k| is_hex(b[i + o + k]));
    let dash = |o: usize| b[i + o] == b'-';
    seg(0, 8)
        && dash(8)
        && seg(9, 4)
        && dash(13)
        && seg(14, 4)
        && dash(18)
        && seg(19, 4)
        && dash(23)
        && seg(24, 12)
}

pub fn extract_ids(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 36 <= b.len() {
        let left_ok = i == 0 || !is_hex(b[i - 1]);
        let right_ok = i + 36 >= b.len() || !is_hex(b[i + 36]);
        if left_ok && right_ok && uuid_at(b, i) {
            out.push(text[i..i + 36].to_lowercase());
            i += 36;
        } else {
            i += 1;
        }
    }
    out.sort();
    out.dedup();
    out
}

// ---------------- commands ----------------

#[tauri::command]
pub fn get_subs() -> SubsFile {
    read_subs()
}

/// 归档/恢复会话（协议 API：UI 与 mcp 的唯一修改入口）。
/// 返回修改后的全量归档集合；调用方负责 emit 事件让其它入口同步。
#[tauri::command]
pub fn set_archived(ids: Vec<String>, archived: bool) -> Vec<String> {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    if archived {
        for id in ids {
            if !s.archived.contains(&id) {
                s.archived.push(id);
            }
        }
    } else {
        s.archived.retain(|x| !ids.contains(x));
    }
    write_subs(&s);
    s.archived.clone()
}

/// 委托标记打/清（协议 API：devices.rs 的 delegate/recall 落库入口，
/// UI/mcp 修正标记也走这里）。on=true 需给 device/device_name。
/// 返回修改后的全量标记表；调用方负责 emit delegated_changed。
#[tauri::command]
pub fn set_delegated(
    ids: Vec<String>,
    delegated: bool,
    device: Option<String>,
    device_name: Option<String>,
) -> BTreeMap<String, DelegatedInfo> {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    if delegated {
        let dev = device.unwrap_or_default();
        let name = device_name.unwrap_or_default();
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        for id in ids {
            s.delegated.insert(
                id,
                DelegatedInfo {
                    device: dev.clone(),
                    device_name: name.clone(),
                    at,
                },
            );
        }
    } else {
        for id in ids {
            s.delegated.remove(&id);
        }
    }
    write_subs(&s);
    s.delegated.clone()
}

/// 会话是否已委托（ccproc/chatlog 写入口拦截用）
pub fn delegated_of(sid: &str) -> Option<DelegatedInfo> {
    read_subs().delegated.get(sid).cloned()
}

/// 完成提醒集合（set_watch 的返回形状）
#[derive(Serialize, Clone)]
pub struct WatchSets {
    pub sessions: Vec<String>,
    pub dirs: Vec<String>,
}

/// 完成提醒打/清（协议 API：UI 会话右键菜单/组头目录菜单的唯一修改入口）。
/// kind="session" 时 value=sid，kind="dir" 时 value=cwd。返回修改后的全量
/// 集合，前端据此校准本地态（单数据源在 cchive.json，与 archived/delegated 同款）
#[tauri::command]
pub fn set_watch(kind: String, value: String, on: bool) -> WatchSets {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    let list = if kind == "dir" {
        &mut s.watch_dirs
    } else {
        &mut s.watch_sessions
    };
    if on {
        if !list.contains(&value) {
            list.push(value);
        }
    } else {
        list.retain(|x| *x != value);
    }
    write_subs(&s);
    WatchSets {
        sessions: s.watch_sessions.clone(),
        dirs: s.watch_dirs.clone(),
    }
}

#[tauri::command]
pub fn save_dir_sub(cwd: String, session_ids: Vec<String>) -> SubsFile {
    // 与 ensure/reconcile 同一把锁：并发写会互相覆盖（丢勾选＝会话隐身）
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    s.dirs.retain(|d| d.cwd != cwd);
    s.dirs.push(SubDir { cwd, session_ids });
    write_subs(&s);
    s
}

#[tauri::command]
pub fn remove_dir_sub(cwd: String) -> SubsFile {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    s.dirs.retain(|d| d.cwd != cwd);
    write_subs(&s);
    s
}


/// 目录已订阅时把会话追加进勾选（幂等）；未订阅则自动新增该目录订阅。
/// cchive 内新起的会话（UI 点＋／mcp create_session 同路径）在 init 拿到
/// session_id 后调用。未订阅不动会让 mcp 派发到新 cwd 的会话隐身：进程与
/// jsonl 写入都活跃（角标涨）但白名单扫描不进，活跃筛选永远看不到。
pub fn ensure_dir_session(cwd: &str, id: &str) {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    if let Some(d) = s.dirs.iter_mut().find(|d| d.cwd == cwd) {
        if !d.session_ids.iter().any(|x| x == id) {
            d.session_ids.push(id.to_string());
            write_subs(&s);
        }
    } else {
        s.dirs.push(SubDir {
            cwd: cwd.to_string(),
            session_ids: vec![id.to_string()],
        });
        write_subs(&s);
    }
}

#[tauri::command]
pub fn remove_import_sub(id: String) -> SubsFile {
    let mut s = read_subs();
    s.imports.retain(|i| i.id != id);
    write_subs(&s);
    s
}

/// 整组移除某目录下的全部导入条目（import 分组的 × 用；目录转正订阅后清残留也用）
#[tauri::command]
pub fn remove_import_group(cwd: String) -> SubsFile {
    let mut s = read_subs();
    s.imports.retain(|i| i.cwd != cwd);
    write_subs(&s);
    s
}

/// 粘贴任意文本 → 提取 ID → 逐个定位 jsonl → 存入 imports
#[tauri::command]
pub async fn import_sessions(text: String) -> Result<ImportResult, String> {
    tauri::async_runtime::spawn_blocking(move || import_sessions_inner(text))
        .await
        .map_err(|e| e.to_string())
}

pub fn import_sessions_inner(text: String) -> ImportResult {
    let ids = extract_ids(&text);
    let mut s = read_subs();
    let mut ok = 0u32;
    let mut fail = Vec::new();
    let known: std::collections::HashSet<String> = s.imports.iter().map(|i| i.id.clone()).collect();
    for id in ids {
        if known.contains(&id) {
            ok += 1; // 已导入过，视为成功
            continue;
        }
        match store::find_session_by_id_inner(id.clone()) {
            Some(meta) => {
                ok += 1;
                s.imports.push(ImportEntry {
                    id: meta.id,
                    file: meta.file,
                    cwd: meta.cwd,
                    title: meta.title,
                    last_active: meta.last_active,
                });
            }
            None => fail.push(id),
        }
    }
    write_subs(&s);
    ImportResult { ok, fail, subs: s }
}

/// 一次调用组装侧栏：全量扫描 + 订阅过滤 + 归档拆分（前端零计算）
#[tauri::command]
pub async fn side_groups() -> Result<SideData, String> {
    tauri::async_runtime::spawn_blocking(side_data_inner)
        .await
        .map_err(|e| e.to_string())
}

/// 快路径：纯内存快照（磁盘 meta 缓存 + 订阅结构），零文件 IO——启动秒渲染侧栏；
/// 新鲜度由 side_groups（白名单扫描校准）在后台跟上。缓存为空（首启）返回空
#[tauri::command]
pub async fn side_groups_fast() -> Result<SideData, String> {
    Ok(side_data_fast_inner())
}

pub fn side_data_fast_inner() -> SideData {
    let s = read_subs();
    let arch: std::collections::HashSet<&str> = s.archived.iter().map(|x| x.as_str()).collect();
    // 死条目校验：meta 缓存只增不清，外部删掉的 jsonl 会残留在快照里——
    // 启动先显示旧数目、全量扫描后才缩回（「70 几变 68」）。stat 一下文件
    // 还在才进快照（几十次 syscall，仍是零解析零扫目录，秒开不受影响）
    let metas = crate::metacache::cached_metas()
        .into_iter()
        .filter(|m| std::path::Path::new(&m.file).exists())
        .map(|mut m| {
            // 老缓存条目没有 judge 字段：按 cwd／所在桶补判（零额外 IO）
            if !m.judge {
                m.judge = crate::store::is_route_judge(std::path::Path::new(&m.file), &m.cwd);
            }
            // 旧版本缓存条目（v < META_V）的标题可能带派发前缀：快路径零解析
            // 兜底剥离——升级后首帧也不闪【路由派发】，全量扫描重解析后归位。
            // 只动显示标题，初始 prompt（jsonl 原文）不碰
            let t = crate::store::strip_dispatch_prefix(&m.title);
            if t.len() != m.title.len() {
                m.title = t.to_string();
            }
            m
        })
        .collect::<Vec<_>>();
    let by_id: BTreeMap<&str, &SessionMeta> = metas.iter().map(|m| (m.id.as_str(), m)).collect();
    let mut out: Vec<SideGroup> = Vec::new();
    // 路由判定目录：隐式订阅（同全量路径口径），判定会话全量纳入
    if !s
        .dirs
        .iter()
        .any(|d| d.cwd.trim_end_matches('/') == store::ROUTE_JUDGE_CWD)
    {
        let mut sessions: Vec<SessionMeta> =
            metas.iter().filter(|m| m.judge).cloned().collect();
        sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        if !sessions.is_empty() {
            let devices = crate::grouping::side_devices("", &sessions);
            out.push(SideGroup {
                cwd: store::ROUTE_JUDGE_CWD.to_string(),
                kind: "dir",
                sessions,
                devices,
                children: vec![],
            });
        }
    }
    for d in &s.dirs {
        let sessions: Vec<SessionMeta> = d
            .session_ids
            .iter()
            .filter_map(|id| by_id.get(id.as_str()).map(|m| (*m).clone()))
            .collect();
        if !sessions.is_empty() {
            // 设备拆分与全量扫描同口径（订阅 cwd 的 munge 即目录锚）
            let devices = crate::grouping::side_devices(&store::munge_cwd(&d.cwd), &sessions);
            out.push(SideGroup {
                cwd: d.cwd.clone(),
                kind: "dir",
                sessions,
                devices,
                children: vec![],
            });
        }
    }
    if !s.imports.is_empty() {
        // imports 在 cchive.json 里自带 title/cwd 兜底，无缓存也能显示
        let mut by_cwd: Vec<(String, Vec<SessionMeta>)> = Vec::new();
        for im in &s.imports {
            let meta = by_id
                .get(im.id.as_str())
                .map(|m| (*m).clone())
                .unwrap_or_else(|| SessionMeta {
                    id: im.id.clone(),
                    file: im.file.clone(),
                    cwd: im.cwd.clone(),
                    title: im.title.clone(),
                    last_active: im.last_active,
                    msg_count: 0,
                    size_bytes: 0,
                    is_empty: false,
                    ..Default::default()
                });
            match by_cwd.iter_mut().find(|(c, _)| *c == im.cwd) {
                Some(slot) => slot.1.push(meta),
                None => by_cwd.push((im.cwd.clone(), vec![meta])),
            }
        }
        for (cwd, sessions) in merge_imports_into_dirs(&mut out, by_cwd) {
            out.push(SideGroup {
                cwd,
                kind: "import",
                sessions,
                devices: vec![],
                children: vec![],
            });
        }
    }
    let mut data = split_archived(out, &arch, s.delegated);
    // 自定义目录（成员＝目录组）：成员组整组取入 children（归档已拆、空组
    // 已剔），再进父级目录视图折叠——同全量扫描路径同口径
    crate::smartdirs::attach_smart_groups(&mut data.groups);
    data.groups = crate::grouping::fold_dir_views(data.groups, &s.dir_views);
    data.watch_sessions = s.watch_sessions.clone();
    data.watch_dirs = s.watch_dirs.clone();
    data
}

/// 内部消费口径（tray/digest/search）：只看未归档会话
pub fn side_groups_inner() -> Vec<SideGroup> {
    side_data_inner().groups
}

pub fn side_data_inner() -> SideData {
    let s = read_subs();
    // 白名单扫描：只进订阅目录（imports 的 file 单点补扫），解析结果顺手落盘快照。
    // 路由判定目录是隐式订阅（不在用户的 cchive.json 里）：判定会话是「路由视图」
    // 的唯一数据源，文件由 session-sync 从 hosta 拉回
    let mut scan_cwds: Vec<&str> = s.dirs.iter().map(|d| d.cwd.as_str()).collect();
    let judge_subscribed = s
        .dirs
        .iter()
        .any(|d| d.cwd.trim_end_matches('/') == store::ROUTE_JUDGE_CWD);
    if !judge_subscribed {
        scan_cwds.push(store::ROUTE_JUDGE_CWD);
    }
    let groups = store::scan_groups_in(scan_cwds.into_iter());
    let mut meta_by_dir: BTreeMap<String, BTreeMap<String, SessionMeta>> = groups
        .into_iter()
        .map(|g| {
            (
                g.cwd,
                g.sessions.into_iter().map(|m| (m.id.clone(), m)).collect(),
            )
        })
        .collect();
    for im in &s.imports {
        // 导入的会话可在任意目录：按存储的 file 路径单点解析（缓存内命中零成本）
        if im.file.is_empty() {
            continue;
        }
        let meta = crate::metacache::parse_session_meta(std::path::Path::new(&im.file));
        if !meta.cwd.is_empty() {
            meta_by_dir
                .entry(meta.cwd.clone())
                .or_default()
                .insert(meta.id.clone(), meta);
        }
    }
    crate::metacache::persist_meta_cache();
    // 路由判定会话标记：全量扫描走 parse_meta 已填好，这里只兜底缓存里
    // 早期落盘、字段缺失的条目（cwd 判定，零额外 IO）
    for m in meta_by_dir.values_mut() {
        for meta in m.values_mut() {
            if !meta.judge {
                meta.judge =
                    crate::store::is_route_judge(std::path::Path::new(&meta.file), &meta.cwd);
            }
        }
    }
    let meta_by_dir: BTreeMap<&str, BTreeMap<&str, &SessionMeta>> = meta_by_dir
        .iter()
        .map(|(c, m)| (c.as_str(), m.iter().map(|(i, x)| (i.as_str(), x)).collect()))
        .collect();

    let mut out: Vec<SideGroup> = Vec::new();
    // 隐式判定组排在订阅组之前：它不属于任何用户项目，独立成组
    if !judge_subscribed {
        if let Some(m) = meta_by_dir.get(store::ROUTE_JUDGE_CWD) {
            let mut sessions: Vec<SessionMeta> = m.values().map(|x| (*x).clone()).collect();
            sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
            if !sessions.is_empty() {
                // 设备段按 HOME 判（空锚）：判定会话在 hosta 上，必须显示云端图标
                let devices = crate::grouping::side_devices("", &sessions);
                out.push(SideGroup {
                    cwd: store::ROUTE_JUDGE_CWD.to_string(),
                    kind: "dir",
                    sessions,
                    devices,
                    children: vec![],
                });
            }
        }
    }
    for d in &s.dirs {
        if let Some(m) = meta_by_dir.get(d.cwd.as_str()) {
            let sessions: Vec<SessionMeta> = d
                .session_ids
                .iter()
                .filter_map(|id| m.get(id.as_str()).map(|r| (*r).clone()))
                .collect();
            if !sessions.is_empty() {
                // 设备拆分与快照路径同口径：订阅 cwd 的 munge 即目录锚，
                // 行内 cwd 与之不符的会话（异机同步）归异机设备组
                let devices = crate::grouping::side_devices(&store::munge_cwd(&d.cwd), &sessions);
                out.push(SideGroup {
                    cwd: d.cwd.clone(),
                    kind: "dir",
                    sessions,
                    devices,
                    children: vec![],
                });
            }
        }
    }
    if !s.imports.is_empty() {
        // 优先取实时扫描的 meta（title/时间都会更新）；文件已不在时退存储值
        let fallback = |im: &ImportEntry| SessionMeta {
            id: im.id.clone(),
            file: im.file.clone(),
            cwd: im.cwd.clone(),
            title: im.title.clone(),
            last_active: im.last_active,
            msg_count: 0,
            size_bytes: 0,
            is_empty: false,
            ..Default::default()
        };
        let mut by_cwd: Vec<(String, Vec<SessionMeta>)> = Vec::new();
        for im in &s.imports {
            let meta = meta_by_dir
                .get(im.cwd.as_str())
                .and_then(|m| m.get(im.id.as_str()))
                .map(|r| (*r).clone())
                .unwrap_or_else(|| fallback(im));
            match by_cwd.iter_mut().find(|(c, _)| *c == im.cwd) {
                Some(slot) => slot.1.push(meta),
                None => by_cwd.push((im.cwd.clone(), vec![meta])),
            }
        }
        // 同项目 import 成员并流进订阅组设备段，判不上的独立成组
        for (cwd, sessions) in merge_imports_into_dirs(&mut out, by_cwd) {
            out.push(SideGroup {
                cwd,
                kind: "import",
                sessions,
                devices: vec![],
                children: vec![],
            });
        }
    }
    let arch: std::collections::HashSet<&str> = s.archived.iter().map(|x| x.as_str()).collect();
    let mut data = split_archived(out, &arch, s.delegated);
    // 自定义目录（成员＝目录组，整组取入）；父级目录视图（显式配置聚合）
    crate::smartdirs::attach_smart_groups(&mut data.groups);
    data.groups = crate::grouping::fold_dir_views(data.groups, &s.dir_views);
    data.watch_sessions = s.watch_sessions.clone();
    data.watch_dirs = s.watch_dirs.clone();
    data
}

/// 给 ccproc 用的空 JSON 帮手（保持 json! 引用局部）
#[allow(dead_code)]
fn _unused() -> serde_json::Value {
    json!({})
}

#[cfg(test)]
#[path = "subs_tests.rs"]
mod subs_tests;
