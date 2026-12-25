//! 订阅白名单自愈（「新会话断供」的根治层）。
//!
//! 侧栏只显示订阅表（~/.claude/cchive.json 的 dirs[].session_ids）里登记过的
//! 会话——这是性能设计（白名单扫描）也成了唯一的隐身口。实测两条通道会漏：
//!
//! 1. **改名入盘**：session-sync 用 `rsync --files-from` 把 hosta 的 jsonl 拉回
//!    本机，rsync 先写临时文件再 rename 成正式名——最终名不产生 Create 事件
//!    （临时名不带 .jsonl 后缀被忽略，rename 只报 Name），旧代码只在 Create
//!    时补白名单 → 异机同步会话永远进不了侧栏，而路由判定目录因为整目录
//!    隐式订阅反而可见（「judge 能看到、别的看不到」的根因）。
//! 2. **停机窗口/漏事件**：应用没跑时新建的会话、FSEvents 漏收的事件，都没
//!    人补登记。
//!
//! 因此这里做两层：事件层（Create / Name 都补，见 watcher）+ 对账层
//! （watcher 每分钟 warm 对账、启动对账、resync op 全量修复）。对账只补
//! 「磁盘上真实存在、勾选里没有」的会话；warm 模式再用订阅表 mtime 当水位，
//! 保证用户显式取消勾选的旧会话不会被复活（取消会写订阅表，水位随之前移）。

use crate::subs::{read_subs, subs_path, write_subs, SubsFile, SUBS_LOCK};
use std::fs;
use std::path::PathBuf;

/// 订阅 cwd → 物理 munged 目录（~/.claude/projects/<munged>）。cwd 可能是
/// 非规范路径（/tmp 与 /private/tmp 这类符号链接），直拼未命中时再拿
/// canonicalize 后的路径试一次——物理位置才是会话归属，munge 歧义不能漏判
fn physical_dir_for(root: &std::path::Path, cwd: &str) -> Option<PathBuf> {
    let direct = root.join(crate::store::munge_cwd(cwd));
    if direct.is_dir() {
        return Some(direct);
    }
    let canon = fs::canonicalize(cwd).ok()?;
    let alt = root.join(crate::store::munge_cwd(&canon.to_string_lossy()));
    alt.is_dir().then_some(alt)
}

/// 订阅键是否指向该物理目录（直配优先，规范化路径兜底）
fn munge_matches(cwd: &str, dir_munged: &str) -> bool {
    if crate::store::munge_cwd(cwd) == dir_munged {
        return true;
    }
    fs::canonicalize(cwd)
        .map(|c| crate::store::munge_cwd(&c.to_string_lossy()) == dir_munged)
        .unwrap_or(false)
}

/// 会话文件的「出现时刻」（unix 秒）：优先 birth time——rsync 会保留源 mtime，
/// 拿 mtime 判断会把刚同步进来的会话误判成老文件
fn file_appeared_at(p: &std::path::Path) -> Option<u64> {
    let md = fs::metadata(p).ok()?;
    md.created()
        .or_else(|_| md.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

/// 新会话文件出现在已订阅目录（按文件物理所在 munged 目录匹配订阅键——
/// 异机 cwd 的会话 munge 对不上订阅 cwd，物理位置才是归属）时补进该目录
/// 的会话勾选。未订阅目录不自动新增；幂等。
/// watcher 的 Create 与 Name（rsync 临时文件→正式名的改名入盘）都走这里：
/// 只认「文件此刻真实存在」，改名事件里可能带旧路径，凭它白名单会记进死 id。
pub fn ensure_session_if_subscribed(path: &std::path::Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let Some(dir_munged) = path
        .parent()
        .and_then(|d| d.file_name())
        .and_then(|n| n.to_str())
    else {
        return false;
    };
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    let Some(d) = s
        .dirs
        .iter_mut()
        .find(|d| munge_matches(&d.cwd, dir_munged))
    else {
        return false;
    };
    if d.session_ids.iter().any(|x| x == id) {
        return false;
    }
    d.session_ids.push(id.to_string());
    write_subs(&s);
    true
}

/// 已订阅目录里「磁盘上有、勾选里没有」的会话补进勾选。
/// since=None 全量修复（显式取消的也会回来——只给用户主动触发的 resync 用）；
/// since=Some(t) 只补 t 之后出现的文件（常规对账：用户取消勾选会写订阅表，
/// 水位随之前移，旧会话不会被复活）
fn adopt_missing(root: &std::path::Path, s: &mut SubsFile, since: Option<u64>) -> usize {
    let mut added = 0usize;
    for d in s.dirs.iter_mut() {
        let Some(dir) = physical_dir_for(root, &d.cwd) else {
            continue;
        };
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(id) = p.file_stem().and_then(|x| x.to_str()) else {
                continue;
            };
            if d.session_ids.iter().any(|x| x == id) {
                continue;
            }
            // 1 秒余量：文件出现与订阅表落盘可能落在同一秒
            if let Some(since) = since {
                if !file_appeared_at(&p)
                    .map(|t| t + 1 >= since)
                    .unwrap_or(false)
                {
                    continue;
                }
            }
            d.session_ids.push(id.to_string());
            added += 1;
        }
    }
    added
}

/// 白名单对账入口（新会话断供的兜底）：把已订阅目录下漏登记的真实会话补进勾选。
/// warm=true 只补订阅表水位之后出现的（watcher 周期对账／启动），
/// warm=false 全量修复（http op resync_subscriptions，人工恢复断供期丢的会话）。
/// 返回补进来的会话数
pub fn reconcile_dir_sessions(warm: bool) -> usize {
    let _g = SUBS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = read_subs();
    let since = if warm {
        fs::metadata(subs_path())
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
    } else {
        None
    };
    let added = adopt_missing(&crate::store::projects_root(), &mut s, since);
    if added > 0 {
        write_subs(&s);
    }
    added
}

#[cfg(test)]
#[path = "whitelist_tests.rs"]
mod whitelist_tests;
