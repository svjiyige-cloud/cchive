//! 会话存储层：~/.claude/projects/ 的「磁盘上有什么」。
//! 扫描聚合（项目 → 会话）、jsonl 元数据与标题、按 id 查路径、
//! 删除/回收站生命周期。行级判定在 jsonline、磁盘缓存快照在 metacache。

use crate::jsonline::{extract_text, is_meta_line, is_sidechain};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct SessionMeta {
    pub id: String,
    pub file: String,
    pub cwd: String,
    pub title: String,
    pub last_active: u64, // unix 秒
    pub msg_count: u32,   // 0 = 未知（文件太大未全量解析）
    pub size_bytes: u64,
    pub is_empty: bool, // 无任何用户消息与助手回复（可安全清理）
    /// 路由判定会话：collector-router 每批巡检调一次 `claude -p` 做的项目
    /// 判定（cwd 固定在 hosta 的判定目录）。侧栏「路由视图」筛它，普通视图
    /// 里标题前带路由指示；派发出去干活的会话**不是**这一类（见 dispatch）
    #[serde(default, skip_serializing_if = "is_false")]
    pub judge: bool,
    /// 路由派发会话：collector-router 判定后派到目标项目执行的任务会话。
    /// 与 judge 区分开——普通视图照常可见，标题前带专属派发图标（判定用
    /// Route，派发用 Send，绝不共用）。识别＝首条用户消息是派发任务书
    /// （首行前缀约定，见 taskbook 模板）
    #[serde(default, skip_serializing_if = "is_false")]
    pub dispatch: bool,
    /// 外部打开的会话：用户在终端里直接跑 cc（ghostty 里 p 命令等交互式），
    /// 而非本应用/sdk 拉起。判据＝首条用户行的 entrypoint 字段（实测
    /// 2026-11-12：交互式 cli、sdk headless/sdk-cli；老会话无此字段判 false）。
    /// 侧栏「外部」筛选与搜索别名「外部/external/终端」直达
    #[serde(default, skip_serializing_if = "is_false")]
    pub external: bool,
    /// 系统会话：collector 定时任务/统筹发版/通知续做/巡检告警等自动化体系
    /// 派出的会话，任务书首行统一 `【xxx】` 前缀（各系统自定括号内文字，
    /// 无注册表——判据＝显示标题以 `【` 开头，2026-12-13 实测 1327 条全纯）。
    /// 【路由派发】前缀在显示标题里已被剥掉（dispatch 标志另行覆盖），不重。
    /// 最近活跃区「隐藏系统会话」滤它，搜索态放行（别名「系统/定时/system」直达）
    #[serde(default, skip_serializing_if = "is_false")]
    pub system: bool,
}

#[derive(Serialize)]
pub struct ProjectGroup {
    pub cwd: String,
    pub sessions: Vec<SessionMeta>,
    pub last_active: u64,
}

pub fn projects_root() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home).join(".claude").join("projects")
}

// 测试体量增长后独立文件维护（与 chatlog 同款 #[path] 模式）
#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;

fn trunc_title(s: &str, n: usize) -> String {
    let t = s.trim();
    let mut out = String::new();
    for c in t.chars() {
        if out.chars().count() >= n {
            out.push('…');
            break;
        }
        out.push(c);
    }
    // 压掉换行，侧栏单行显示
    out.replace('\n', " ")
}

/// cwd → cc 的 munged 目录名（~/.claude/projects 下）：非 ASCII 字母数字一律 '-'
pub fn munge_cwd(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// 解析单个 jsonl 的元数据。文件小于 full_read_below 才统计精确 msg_count。
pub(crate) fn parse_meta(path: &std::path::Path, full_read_below: u64) -> SessionMeta {
    let id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_string();
    let mut meta = SessionMeta {
        id,
        file: path.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let Ok(md) = fs::metadata(path) else {
        return meta;
    };
    meta.size_bytes = md.len();
    meta.last_active = md
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let full = md.len() <= full_read_below;
    let data = if full {
        fs::read_to_string(path).unwrap_or_default()
    } else {
        // 大文件只读头部：拿 cwd + title（aiTitle / summary / 首条用户消息）
        let mut f = fs::File::open(path).ok();
        use std::io::Read;
        let mut buf = vec![0u8; 512 * 1024];
        let n = f.as_mut().and_then(|f| f.read(&mut buf).ok()).unwrap_or(0);
        buf.truncate(n);
        // 读取边界可能切断多字节 UTF-8 字符（中文等），回退到最后一个合法边界，
        // 否则整段解析失败、cwd 丢失、会话被误标 (unknown)
        let valid = match std::str::from_utf8(&buf) {
            Ok(_) => buf.len(),
            Err(e) => e.valid_up_to(),
        };
        buf.truncate(valid);
        // 丢弃最后一个可能不完整的行
        match String::from_utf8(buf) {
            Ok(s) => match s.rfind('\n') {
                Some(i) => s[..=i].to_string(),
                None => s,
            },
            Err(_) => String::new(),
        }
    };

    let mut ai_title: Option<String> = None;
    let mut summary_title: Option<String> = None;
    let mut first_user: Option<String> = None;
    let mut has_user_line = false; // 存在任何非 meta 非 tool_result 的用户输入行
    for line in data.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if meta.cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(|c| c.as_str()) {
                meta.cwd = c.to_string();
            }
        }
        match v.get("type").and_then(|t| t.as_str()) {
            // cc 自动生成的会话标题，最好的标题来源
            Some("ai-title") => {
                if let Some(t) = v.get("aiTitle").and_then(|t| t.as_str()) {
                    if !t.trim().is_empty() {
                        ai_title = Some(t.to_string());
                    }
                }
            }
            Some("summary") => {
                if let Some(s) = v.get("summary").and_then(|s| s.as_str()) {
                    summary_title = Some(s.to_string());
                }
            }
            Some("user") => {
                if !is_meta_line(&v) && !is_sidechain(&v) {
                    if let Some(msg) = v.get("message") {
                        // 跳过 tool_result 回写行（content 是 tool_result 数组）
                        let is_tool_result = msg
                            .get("content")
                            .and_then(|c| c.as_array())
                            .map(|a| {
                                a.iter().all(|it| {
                                    it.get("type").and_then(|t| t.as_str()) == Some("tool_result")
                                })
                            })
                            .unwrap_or(false);
                        if !is_tool_result {
                            has_user_line = true;
                            if full {
                                meta.msg_count += 1;
                            }
                            // 外部打开判据：首条真用户输入行的 entrypoint（cli＝终端
                            // 交互式，sdk-cli＝本应用/sdk headless）；只取首条，同会话一致
                            if !meta.external {
                                if let Some(ep) = v.get("entrypoint").and_then(|e| e.as_str()) {
                                    meta.external = ep == "cli";
                                }
                            }
                            if first_user.is_none() {
                                if let Some(t) =
                                    extract_text(msg.get("content").unwrap_or(&Value::Null))
                                {
                                    if let Some(clean) = clean_first_user(&t) {
                                        first_user = Some(clean);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Some("assistant") => {
                if full && !is_sidechain(&v) {
                    meta.msg_count += 1;
                }
            }
            _ => {}
        }
    }

    // 路由判定会话（cwd 命中判定目录，或文件就落在该桶）
    meta.judge = is_route_judge(path, &meta.cwd);
    // 路由派发会话（首条消息＝派发任务书）
    meta.dispatch = is_route_dispatch(first_user.as_deref());
    // 显示标题剥掉派发任务书前缀（只改显示，first_user 原样参与上面的
    // dispatch 判定——用户 2026-10-26：「标题不要带【路由派发】，初始 prompt 无所谓」）
    meta.title = match (&ai_title, &summary_title, &first_user) {
        (Some(t), _, _) => trunc_title(strip_dispatch_prefix(t), 80),
        (None, Some(t), _) => trunc_title(strip_dispatch_prefix(t), 80),
        // 任务书兜底：只取剥前缀后的首行（后接的条目/目标项目是给 Agent 的元信息）
        (None, None, Some(t)) => trunc_title(
            dispatch_title(t).unwrap_or_else(|| strip_dispatch_prefix(t)),
            80,
        ),
        (None, None, None) => "(空会话)".into(),
    };
    // 系统会话判定：显示标题以 `【` 开头（任务书首行前缀约定，见字段注释）。
    // 放 title 生成之后——【路由派发】前缀已剥、80 字截断不碰首字符
    meta.system = meta.title.starts_with('【');
    // 空会话判定：无标题来源、无任何用户输入行，且（小文件时）没有任何消息行；
    // 大文件用体积兜底——大于 4KB 一定写过内容，不视为空。
    meta.is_empty = ai_title.is_none()
        && summary_title.is_none()
        && !has_user_line
        && if full {
            meta.msg_count == 0
        } else {
            meta.size_bytes < 4096
        };
    meta
}

/// 路由判定会话的 cwd：hosta 上 collector-router 的判定器目录。Mac 没有
/// 这个路径——会话经 session-sync 落到 `-home-ubuntu-collector-router` 桶
pub(crate) const ROUTE_JUDGE_CWD: &str = "/home/user/collector-router";

/// 会话是否属于路由判定会话：行内 cwd 命中判定目录，或文件就落在该桶
/// （cwd 字段缺失时按桶名兜底）。派发出去干活的任务会话不在此列
pub(crate) fn is_route_judge(path: &std::path::Path, cwd: &str) -> bool {
    if !cwd.is_empty() {
        return cwd.trim_end_matches('/') == ROUTE_JUDGE_CWD;
    }
    path.parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .map(|n| n == munge_cwd(ROUTE_JUDGE_CWD).as_str())
        .unwrap_or(false)
}

/// 路由派发任务书的首行前缀。unified-collector 的派发器
/// （`scripts/collector-router/lib/taskbook.mjs`）按
/// `【路由派发】<项目>｜<一句话要点>` 生成首行，CCHive 据此认派发会话——
/// 两侧是约定关系，改模板必须同步这里
pub(crate) const ROUTE_DISPATCH_PREFIX: &str = "【路由派发】";

/// 会话是否属于路由派发会话：首条用户消息以任务书首行前缀开头。
/// 与 is_route_judge 分开：判定会话是统筹 Agent 自己的，派发会话是执行方
pub(crate) fn is_route_dispatch(first_user: Option<&str>) -> bool {
    first_user
        .map(|t| t.trim_start().starts_with(ROUTE_DISPATCH_PREFIX))
        .unwrap_or(false)
}

/// 显示标题剥派发前缀：`【路由派发】cchive｜修 x` → `cchive｜修 x`。
/// 判定用的 first_user 不动（is_route_dispatch 仍按原串认），只清显示
pub(crate) fn strip_dispatch_prefix(s: &str) -> &str {
    match s.trim_start().strip_prefix(ROUTE_DISPATCH_PREFIX) {
        Some(rest) => rest.trim_start(),
        None => s,
    }
}

/// 派发任务书的显示标题：剥前缀后**只取首行**——任务书首行是
/// `<项目>｜<一句话要点>`，后面的「条目／目标项目／工作目录／处理约定」
/// 是写给执行 Agent 的元信息，不进侧栏标题（前端标题与初始 prompt 分离）
pub(crate) fn dispatch_title(first_user: &str) -> Option<&str> {
    let rest = first_user
        .trim_start()
        .strip_prefix(ROUTE_DISPATCH_PREFIX)?
        .trim_start();
    let head = rest.lines().next().unwrap_or("").trim();
    if head.is_empty() {
        None
    } else {
        Some(head)
    }
}

/// serde 跳过 false（judge 字段）
fn is_false(b: &bool) -> bool {
    !*b
}

/// 把首条用户消息净化成可读标题：
/// - `<bash-input>ls</bash-input>` → `$ ls`
/// - `<pasted_content id=..>正文` → `[粘贴] 正文前 60 字`
/// - cc 内部命令行（<command-*> 等）跳过，继续找下一条
fn clean_first_user(t: &str) -> Option<String> {
    let s = t.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(rest) = s.strip_prefix("<bash-input>") {
        if let Some(inner) = rest.strip_suffix("</bash-input>") {
            let inner = inner.trim();
            return if inner.is_empty() {
                None
            } else {
                Some(format!("$ {inner}"))
            };
        }
    }
    for p in [
        "<command-name>",
        "<command-message>",
        "<local-command",
        "<task-",
    ] {
        if s.starts_with(p) {
            return None;
        }
    }
    if s.starts_with('<') {
        if let Some(gt) = s.find('>') {
            let rest = s[gt + 1..].trim();
            if rest.is_empty() {
                return None;
            }
            let head: String = rest.chars().take(60).collect();
            return Some(format!("[粘贴] {head}"));
        }
        return None;
    }
    Some(s.to_string())
}

#[tauri::command]
pub async fn list_projects() -> Result<Vec<ProjectGroup>, String> {
    // 全量扫描 jsonl 可达数百 ms，必须挪出主线程，否则 UI 冻结
    tauri::async_runtime::spawn_blocking(scan_groups)
        .await
        .map_err(|e| e.to_string())
}

/// 全量扫描 ~/.claude/projects，按 cwd 聚合（list_projects 用）
pub fn scan_groups() -> Vec<ProjectGroup> {
    scan_groups_impl(None)
}

/// 白名单扫描：只进订阅 cwd 对应的 munged 目录（side_groups 用——
/// 全量 555 文件/1.5GB 级的解析在订阅只占少数时全是浪费）
pub fn scan_groups_in<'a>(cwds: impl Iterator<Item = &'a str>) -> Vec<ProjectGroup> {
    let munged: std::collections::HashSet<String> = cwds.map(munge_cwd).collect();
    scan_groups_impl(Some(&munged))
}

fn scan_groups_impl(only: Option<&std::collections::HashSet<String>>) -> Vec<ProjectGroup> {
    let root = projects_root();
    let mut groups: BTreeMap<String, Vec<SessionMeta>> = BTreeMap::new();
    let mut buckets: BTreeMap<String, Vec<SessionMeta>> = BTreeMap::new();
    let Ok(entries) = fs::read_dir(&root) else {
        return vec![];
    };

    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        if let Some(set) = only {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !set.contains(&name) {
                continue;
            }
        }
        let Ok(files) = fs::read_dir(entry.path()) else {
            continue;
        };
        // 目录桶：jsonl 所在 munged 目录是项目锚——行内 cwd 与目录名不符的
        // （异机同步会话，如 remotedev 的 /home/user/…）也归本目录，组键由
        // grouping 从桶内真实 cwd 挑主导者，不再按行内 cwd 拆组
        let mut bucket: Vec<SessionMeta> = Vec::new();
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let meta = crate::metacache::parse_session_meta(&p);
            if meta.cwd.is_empty() {
                // 老/损坏文件兜底：用 munged 目录名反推一个可读路径
                meta_clone_fallback(&mut groups, &entry, &meta);
                continue;
            }
            // cc 后台任务的私有 cwd（/tmp/claude-*）不是用户项目：不进目录树
            if is_cc_private_cwd(&meta.cwd) {
                continue;
            }
            bucket.push(meta);
        }
        let dirname = entry.file_name().to_string_lossy().into_owned();
        buckets.insert(dirname, bucket);
    }

    // 同名项目跨目录合并：云端同步桶（-home-ubuntu-projects-X，session-sync
    // 约定）并入本机同名桶（-Users-Apple--p-projects-X）——异机会话 cwd 与
    // 本机目录 munge 不符，自然落 split_devices 的异机设备段（混排图标/分组）
    crate::grouping::merge_device_buckets(&mut buckets);
    for (dirname, bucket) in buckets {
        crate::grouping::merge_bucket(&mut groups, &dirname, bucket);
    }

    let mut out: Vec<ProjectGroup> = groups
        .into_iter()
        .map(|(cwd, mut sessions)| {
            sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
            let last_active = sessions.first().map(|s| s.last_active).unwrap_or(0);
            ProjectGroup {
                cwd,
                sessions,
                last_active,
            }
        })
        .collect();
    out.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    out
}

fn valid_sid(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// cc 后台任务（Agent 工具等）的私有工作目录：/tmp/claude-*（macOS 实为
/// /private/tmp，两种形态都判）。不是用户项目，不进目录树也不可订阅
fn is_cc_private_cwd(cwd: &str) -> bool {
    let p = cwd.trim_end_matches('/');
    p.starts_with("/tmp/claude-") || p.starts_with("/private/tmp/claude-")
}

/// 按会话 id 全局查 jsonl 路径（只查存在性不解析；ccproc 的 resume 降级与注册表回填复用）
pub fn session_jsonl_path(id: &str) -> Option<String> {
    if !valid_sid(id) {
        return None;
    }
    let Ok(entries) = fs::read_dir(projects_root()) else {
        return None;
    };
    for e in entries.flatten() {
        let p = e.path().join(format!("{id}.jsonl"));
        if p.exists() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}

/// 会话 jsonl 是否存在（resume 降级判断）
pub fn session_jsonl_exists(id: &str) -> bool {
    session_jsonl_path(id).is_some()
}

/// 按会话 id 全局查找（用于「导入会话 ID」恢复）
#[tauri::command]
pub async fn find_session_by_id(id: String) -> Result<Option<SessionMeta>, String> {
    tauri::async_runtime::spawn_blocking(move || find_session_by_id_inner(id))
        .await
        .map_err(|e| e.to_string())
}

pub fn find_session_by_id_inner(id: String) -> Option<SessionMeta> {
    if !valid_sid(&id) {
        return None;
    }
    let Ok(entries) = fs::read_dir(projects_root()) else {
        return None;
    };
    for e in entries.flatten() {
        let p = e.path().join(format!("{id}.jsonl"));
        if p.exists() {
            return Some(parse_meta(&p, 1024 * 1024));
        }
    }
    None
}

// ---------------- 删除 / 回收站生命周期 ----------------

/// 回收站目录（Finder 的废纸篓里可见 cchive 文件夹，可手动恢复）
fn trash_dir() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home).join(".Trash").join("cchive")
}

/// 全文备份进回收站（编辑截断的恢复通道：把备份覆盖回原路径即可）。7 天随 sweep 清除。
pub fn backup_file_to_trash(p: &std::path::Path) -> Result<(), String> {
    let tdir = trash_dir();
    fs::create_dir_all(&tdir).map_err(|e| e.to_string())?;
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("s");
    let mut dest = tdir.join(format!("{stem}-edit.jsonl"));
    for i in 1.. {
        if !dest.exists() {
            break;
        }
        dest = tdir.join(format!("{stem}-edit-{i}.jsonl"));
        if i > 999 {
            break;
        }
    }
    fs::copy(p, dest)
        .map(|_| ())
        .map_err(|e| format!("备份失败: {e}"))
}

/// 删除会话 → 移入回收站（mtime 重置为删除时刻，供 7 天清扫判定）
#[tauri::command]
pub async fn trash_sessions(files: Vec<String>) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || trash_sessions_inner(files))
        .await
        .map_err(|e| e.to_string())?
}

pub fn trash_sessions_inner(files: Vec<String>) -> Result<u32, String> {
    let root = projects_root();
    let tdir = trash_dir();
    std::fs::create_dir_all(&tdir).map_err(|e| e.to_string())?;
    let now = std::time::SystemTime::now();
    let mut n = 0;
    for f in files {
        let p = std::path::Path::new(&f);
        if !p.starts_with(&root) || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        if name.is_empty() {
            continue;
        }
        // 重名加序号
        let mut dest = tdir.join(&name);
        for i in 1.. {
            if !dest.exists() {
                break;
            }
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("s");
            dest = tdir.join(format!("{stem}-{i}.jsonl"));
            if i > 999 {
                break;
            }
        }
        if fs::rename(p, &dest).is_ok() {
            // mtime = 删除时刻（mv 保留原 mtime，必须重置）
            if let Ok(f) = fs::File::options().write(true).open(&dest) {
                let _ = f.set_modified(now);
            }
            n += 1;
        }
    }
    Ok(n)
}

/// 回收站清扫：超过 7 天的会话连同数据彻底删除（启动时 + 每小时）
pub fn sweep_trash() {
    let Ok(entries) = fs::read_dir(trash_dir()) else {
        return;
    };
    let cutoff = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() - 7 * 86400)
        .unwrap_or(0);
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
            continue;
        }
        let old = e
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() <= cutoff)
            .unwrap_or(false);
        if old {
            let _ = fs::remove_file(&p);
        }
    }
}

/// 删除指定会话文件（用户明确操作，不做空复核；仍限定在 ~/.claude/projects 下的 jsonl）
#[tauri::command]
pub async fn delete_sessions(files: Vec<String>) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || delete_sessions_inner(files))
        .await
        .map_err(|e| e.to_string())?
}

pub fn delete_sessions_inner(files: Vec<String>) -> Result<u32, String> {
    let root = projects_root();
    let mut n = 0;
    for f in files {
        let p = std::path::Path::new(&f);
        if !p.starts_with(&root) || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if std::fs::remove_file(p).is_ok() {
            n += 1;
        }
    }
    Ok(n)
}

/// 一键清理空会话：前端传候选文件列表，Rust 端逐个复核 is_empty 后删除，返回删除数。
#[tauri::command]
pub async fn clean_empty_sessions(files: Vec<String>) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || clean_empty_sessions_inner(files))
        .await
        .map_err(|e| e.to_string())?
}

pub fn clean_empty_sessions_inner(files: Vec<String>) -> Result<u32, String> {
    let root = projects_root();
    let mut n = 0;
    for f in files {
        let p = std::path::Path::new(&f);
        // 安全校验：必须在 ~/.claude/projects 下且是 jsonl
        if !p.starts_with(&root) || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let meta = parse_meta(p, 1024 * 1024);
        if meta.is_empty && std::fs::remove_file(p).is_ok() {
            n += 1;
        }
    }
    Ok(n)
}

fn meta_clone_fallback(
    groups: &mut BTreeMap<String, Vec<SessionMeta>>,
    entry: &std::fs::DirEntry,
    meta: &SessionMeta,
) {
    let dir = entry.file_name().to_string_lossy().into_owned();
    let guess = format!("~/{}/{}", dir.strip_prefix('-').unwrap_or(&dir), meta.id);
    let key = format!("(unknown) {}", dir);
    let m = SessionMeta {
        cwd: guess,
        ..meta.clone()
    };
    groups.entry(key).or_default().push(m);
}
