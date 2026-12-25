//! 会话总结段提取（digest）：按项目分组集中阅读的单一数据源。
//! 从会话活跃分支识别「回合收尾的总结性文本」——cc 在任务收尾常写一段
//! 完成情况／结论／下一步，多轮迭代的会话中间轮次也有。
//!
//! 提取模型：一条真实用户输入开启一个回合；回合内 assistant 的收尾纯文本
//! （其后不再有工具调用）是总结候选；候选要过启发式（长度或 markdown 结构）
//! 才成为总结段。中断轮（硬中断后的半截话）、纯工具轮（进行中）、短收尾
//! （「好的」类寒暄）一律不算。分支回溯复用 chatlog（废弃轮次不读），
//! meta 复用 metacache，提取结果自带 mtime＋size 磁盘缓存（口径同 metacache）。

use crate::chatline::{active_branch_set, parse_lines};
use crate::jsonline::{
    extract_text, is_command_msg, is_cross_session_text, is_interrupt_text, is_meta_line,
    is_sidechain, is_task_notice,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

// ---------------- 数据模型 ----------------

/// 一条总结段（阅读卡片）；会话定位信息在 DigestSession 层，不逐条重复
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DigestItem {
    pub uuid: String,       // assistant 消息行 uuid（稳定去重键）
    pub ts: Option<String>, // 消息 ISO 时间戳（原始串，展示用）
    pub ts_unix: u64,       // 排序键（消息时间，缺省回会话 mtime）
    pub turn: u32,          // 第几轮（按真实用户输入计，１起）
    pub reason: String,     // 命中原因：len＝长度达标／structure＝结构化
    pub text: String,
}

/// 会话分组：一个会话的全部总结段（轮次升序——顺着读一个会话的演进）
#[derive(Serialize, Clone, Debug)]
pub struct DigestSession {
    pub session_id: String,
    pub title: String,
    pub file: String,
    pub last_active: u64, // 会话最新一段的 ts_unix（缺省回侧栏口径）
    pub items: Vec<DigestItem>,
}

/// 项目分组（会话按最新降序，项目组间也按最新降序——新的在前）
#[derive(Serialize)]
pub struct DigestGroup {
    pub cwd: String,
    pub last_active: u64,
    pub sessions: Vec<DigestSession>,
}

// ---------------- 启发式参数 ----------------

/// 纯长度达标线（按去掉代码围栏后的正文字符数计）：低于它的收尾不算总结
const LEN_MIN: usize = 200;
/// 结构化（标题／列表／表格／加粗）时的下限：太短的结构化收尾多半也只是条说明
const STRUCT_MIN: usize = 80;
/// 单段正文缓存上限（防超长输出撑爆缓存文件与 IPC 载荷）
const SEG_TEXT_CAP: usize = 24_000;

/// 去掉围栏代码块（``` 与 ~~~，含行首缩进）：长度与结构判定只看散文部分，
/// 纯代码倾倒不算总结。保留行但去掉围栏内容，不引入多余换行（阈值是精确边界）
fn strip_fenced(text: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    let mut fence: Option<&str> = None;
    for line in text.lines() {
        let t = line.trim_start();
        let opens = if t.starts_with("```") {
            Some("```")
        } else if t.starts_with("~~~") {
            Some("~~~")
        } else {
            None
        };
        match (fence, opens) {
            (None, Some(mark)) => fence = Some(mark),
            (Some(open), Some(_)) if t.starts_with(open) => fence = None,
            (Some(_), _) => {}
            (None, None) => kept.push(line),
        }
    }
    kept.join("\n")
}

/// 散文是否带 markdown 结构信号（标题／列表／有序列表／表格行／加粗）
fn has_structure(prose: &str) -> bool {
    prose.lines().any(|l| {
        let t = l.trim_start();
        if t.is_empty() {
            return false;
        }
        if t.starts_with('#') || t.starts_with("**") || t.starts_with('|') {
            return true;
        }
        if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") {
            return true;
        }
        // 有序列表：数字＋「.」或「、」（１. xxx／1. xxx）
        let digits = t
            .chars()
            .take_while(|c| c.is_ascii_digit() || c.is_numeric())
            .count();
        if digits > 0 {
            let after = t[digits..].chars().next();
            return matches!(after, Some('.') | Some('、') | Some('．'));
        }
        false
    })
}

/// 回合收尾文本是否算总结段：返回命中原因（None＝不算）。
/// 规则：去围栏后正文 ≥２００字符直接算；≥８０字符且带结构信号也算；
/// 更短的一律不算（寒暄与简短答复没有集中阅读价值）。
fn summary_reason(text: &str) -> Option<&'static str> {
    let prose = strip_fenced(text);
    let n = prose.chars().count();
    if n < STRUCT_MIN {
        return None;
    }
    if n >= LEN_MIN {
        return Some("len");
    }
    if has_structure(&prose) {
        return Some("structure");
    }
    None
}

// ---------------- 回合状态机（提取核心） ----------------

struct Pending {
    uuid: String,
    ts: Option<String>,
    ts_unix: u64,
    text: String,
}

fn cap_text(s: String) -> String {
    if s.chars().count() <= SEG_TEXT_CAP {
        return s;
    }
    let t: String = s.chars().take(SEG_TEXT_CAP).collect();
    format!("{t}\n\n…（超长已截断）")
}

/// 硬中断判定：「[Request interrupted by user]」砍掉了生成，其前的文本是半截话；
/// 「…for tool use」变体是用户回应工具（拒绝／放行），回合会继续，不算硬中断。
fn is_hard_interrupt(t: &str) -> bool {
    is_interrupt_text(t) && !t.contains("for tool use")
}

fn flush_turn(
    out: &mut Vec<DigestItem>,
    pending: Option<Pending>,
    killed: bool,
    turn: u32,
    fallback_ts: u64,
) {
    if turn == 0 || killed {
        return; // 会话开头无回合（防御）／本回合被硬中断污染
    }
    let Some(p) = pending else { return };
    let Some(reason) = summary_reason(&p.text) else {
        return;
    };
    out.push(DigestItem {
        uuid: p.uuid,
        ts_unix: if p.ts_unix > 0 {
            p.ts_unix
        } else {
            fallback_ts
        },
        ts: p.ts,
        turn,
        reason: reason.to_string(),
        text: cap_text(p.text),
    });
}

/// 从已解析的 jsonl 行提取总结段（纯函数，测试主战场）。
/// 只看活跃分支；每回合至多一段（收尾纯文本，连续纯文本行合并）。
pub fn extract_segments(lines: &[Value], fallback_ts: u64) -> Vec<DigestItem> {
    let branch = active_branch_set(lines);
    let keep = |i: usize| branch.as_ref().map(|b| b.contains(&i)).unwrap_or(true);
    let mut out: Vec<DigestItem> = Vec::new();
    let mut turn: u32 = 0;
    let mut pending: Option<Pending> = None;
    let mut killed = false;

    for (i, v) in lines.iter().enumerate() {
        if !keep(i) {
            continue;
        }
        match v.get("type").and_then(|t| t.as_str()) {
            Some("user") => {
                if is_meta_line(v) || is_sidechain(v) {
                    continue;
                }
                let Some(msg) = v.get("message") else {
                    continue;
                };
                let content = msg.get("content").unwrap_or(&Value::Null);
                let all_tool_result = content
                    .as_array()
                    .map(|a| {
                        a.iter().all(|it| {
                            it.get("type").and_then(|t| t.as_str()) == Some("tool_result")
                        })
                    })
                    .unwrap_or(false);
                if all_tool_result {
                    pending = None; // 工具结果回写＝此前的文本不是收尾
                    continue;
                }
                let Some(t) = extract_text(content) else {
                    continue;
                };
                if is_task_notice(&t) {
                    continue; // 后台任务通知是流程标记，不动回合状态
                }
                if is_command_msg(&t) {
                    continue; // 斜杠命令机制行同理（用户真实意图由命令名承载）
                }
                if is_cross_session_text(&t) {
                    continue; // uds 跨会话转发（他端会话发的，非本机用户）：不当用户回合切分
                }
                if is_interrupt_text(&t) {
                    if is_hard_interrupt(&t) {
                        killed = true;
                        pending = None;
                    }
                    continue;
                }
                // 真实用户输入：上一回合收口，新一回合开始
                flush_turn(&mut out, pending.take(), killed, turn, fallback_ts);
                killed = false;
                turn += 1;
            }
            Some("assistant") => {
                if is_meta_line(v) || is_sidechain(v) {
                    continue;
                }
                // API 报错行（额度／超类）不是总结
                if v.get("isApiErrorMessage")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                {
                    pending = None;
                    continue;
                }
                let Some(msg) = v.get("message") else {
                    continue;
                };
                let content = msg.get("content").unwrap_or(&Value::Null);
                let has_tool_use = content
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .any(|it| it.get("type").and_then(|t| t.as_str()) == Some("tool_use"))
                    })
                    .unwrap_or(false);
                if has_tool_use {
                    pending = None; // 文本之后还有工具调用 → 是叙述不是收尾
                    continue;
                }
                let text = extract_text(content).filter(|t| !t.trim().is_empty());
                if let Some(t) = text {
                    let uuid = v
                        .get("uuid")
                        .and_then(|u| u.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let ts = v
                        .get("timestamp")
                        .and_then(|t| t.as_str())
                        .map(String::from);
                    let ts_unix = ts.as_deref().and_then(parse_iso_unix).unwrap_or(0);
                    match &mut pending {
                        // 连续纯文本行（块拆行格式）合并为一段收尾
                        Some(p) => {
                            p.text.push('\n');
                            p.text.push_str(&t);
                        }
                        None => {
                            pending = Some(Pending {
                                uuid,
                                ts,
                                ts_unix,
                                text: t,
                            })
                        }
                    }
                }
            }
            _ => {}
        }
    }
    flush_turn(&mut out, pending.take(), killed, turn, fallback_ts);
    out
}

// ---------------- ISO 时间戳解析 ----------------

/// cc 的 ISO8601 UTC（2026-10-09T12:50:33.123Z）→ unix 秒；不合法返回 None。
/// days-from-civil 算法与 chatline::iso_now 互逆。
fn parse_iso_unix(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let digit = |r: std::ops::Range<usize>| -> Option<u32> {
        if !b[r.clone()].iter().all(|c| c.is_ascii_digit()) {
            return None;
        }
        std::str::from_utf8(&b[r]).ok()?.parse::<u32>().ok()
    };
    let (y, mo, d) = (digit(0..4)?, digit(5..7)?, digit(8..10)?);
    let (h, mi, se) = (digit(11..13)?, digit(14..16)?, digit(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    // civil from days（Howard Hinnant）：先按３月为岁首换算
    let (y, m) = if mo <= 2 {
        (y as i64 - 1, mo as i64 + 12)
    } else {
        (y as i64, mo as i64)
    };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (m - 3) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((days * 86_400 + h as i64 * 3_600 + mi as i64 * 60 + se as i64) as u64)
}

// ---------------- 提取结果缓存（口径同 metacache：mtime＋size） ----------------

#[derive(Serialize, Deserialize, Clone)]
struct CacheEntry {
    m: u64, // mtime 秒
    s: u64, // size
    items: Vec<DigestItem>,
}

#[derive(Default)]
struct DigestCacheState {
    data: HashMap<String, CacheEntry>,
    loaded: bool,
    dirty: bool,
}

fn digest_cache_file() -> PathBuf {
    let home = crate::paths::home_str();
    // dev 实例独立文件（2026-10-20 事故教训，与 cchive-dev.json 同款分离）
    let name = if tauri::is_dev() { "cchive-digest-dev.json" } else { "cchive-digest.json" };
    PathBuf::from(home).join(".claude").join(name)
}

fn digest_cache() -> &'static Mutex<DigestCacheState> {
    static C: OnceLock<Mutex<DigestCacheState>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(DigestCacheState::default()))
}

/// 单文件提取（缓存包装）：mtime＋size 未变直接回缓存，全量扫描不重复解析
fn digest_for_file(path: &Path, mtime: u64, size: u64, fallback_ts: u64) -> Vec<DigestItem> {
    let key = path.to_string_lossy().into_owned();
    if mtime > 0 {
        let mut st = digest_cache().lock().unwrap();
        if !st.loaded {
            st.data = fs::read(digest_cache_file())
                .ok()
                .and_then(|d| serde_json::from_slice(&d).ok())
                .unwrap_or_default();
            st.loaded = true;
        }
        if let Some(hit) = st.data.get(&key) {
            if hit.m == mtime && hit.s == size {
                return hit.items.clone();
            }
        }
    }
    let items = fs::read_to_string(path)
        .map(|data| extract_segments(&parse_lines(&data), fallback_ts))
        .unwrap_or_default();
    let mut st = digest_cache().lock().unwrap();
    st.data.insert(
        key,
        CacheEntry {
            m: mtime,
            s: size,
            items: items.clone(),
        },
    );
    st.dirty = true;
    items
}

/// 扫描收尾落盘（digest_groups 完成时与退出时调；有更新才写）
pub fn persist_digest_cache() {
    let snap: Option<HashMap<String, CacheEntry>> = {
        let mut st = digest_cache().lock().unwrap();
        if !st.dirty {
            None
        } else {
            st.dirty = false;
            Some(st.data.clone())
        }
    };
    if let Some(data) = snap {
        if let Ok(json) = serde_json::to_vec(&data) {
            let _ = fs::write(digest_cache_file(), json);
        }
    }
}

// ---------------- command：按项目分组的总结段 ----------------

#[tauri::command]
pub async fn digest_groups() -> Result<Vec<DigestGroup>, String> {
    // 提取要整读 jsonl（大文件秒级），必须离开主线程
    tauri::async_runtime::spawn_blocking(digest_groups_inner)
        .await
        .map_err(|e| e.to_string())
}

/// 扫描订阅集合（与侧栏 side_groups 同口径：目录订阅勾选的会话＋导入），
/// 逐会话提取总结段：项目 → 会话 → 轮次。会话内轮次升序（顺着读演进），
/// 会话分组与项目分组均按最新降序（新的在前）。
pub fn digest_groups_inner() -> Vec<DigestGroup> {
    let mut out: Vec<DigestGroup> = Vec::new();
    for g in crate::subs::side_groups_inner() {
        let mut sessions: Vec<DigestSession> = Vec::new();
        let mut group_last: u64 = 0;
        for s in &g.sessions {
            // 路由判定会话（router 每批的机器判定日志）不进总结速览：
            // 一天上百条、每条几百 KB，属于过程日志不是工作内容
            if s.judge || s.file.is_empty() {
                continue;
            }
            let p = Path::new(&s.file);
            let Ok(md) = fs::metadata(p) else { continue };
            let mtime = md
                .modified()
                .ok()
                .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let fb = if s.last_active > 0 {
                s.last_active
            } else {
                mtime
            };
            group_last = group_last.max(fb);
            let items = digest_for_file(p, mtime, md.len(), fb);
            if items.is_empty() {
                continue;
            }
            // 提取天然按行序产出（轮次升序）；排序只为防缓存等边界乱序
            let last = items.iter().map(|i| i.ts_unix).max().unwrap_or(0).max(fb);
            sessions.push(DigestSession {
                session_id: s.id.clone(),
                title: s.title.clone(),
                file: s.file.clone(),
                last_active: last,
                items,
            });
        }
        if sessions.is_empty() {
            continue;
        }
        for ses in &mut sessions {
            ses.items.sort_by_key(|i| i.turn);
        }
        sessions.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        out.push(DigestGroup {
            cwd: g.cwd,
            last_active: group_last,
            sessions,
        });
    }
    out.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    persist_digest_cache();
    out
}

// 测试体量大（多轮／中断／分支场景构造），独立文件维护（与 chatlog 同款 #[path] 模式）
#[cfg(test)]
#[path = "digest_tests.rs"]
mod tests;
