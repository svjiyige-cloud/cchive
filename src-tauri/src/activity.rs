//! 会话活性与进程归属层：「谁在写会话、进程是不是我们的」。
//! - 写活性探测：jsonl mtime 滞回判活（覆盖外部终端 cc）+ hook beacon 并入
//!   （cc hooks 事件实时打点，补长工具静默期/等权限态）+ 主动抑制（kill 孤儿 /
//!   截断回写等自身操作刷新了 mtime，不能误亮「外部活跃」）
//! - 进程注册表（~/.cache/cchive/procs.json）：跨 app 生命周期记录自己拉起的
//!   claude 进程。崩溃/强退后重启凭 pid 找回孤儿（UI 标「后台运行」、可手动停）；
//!   正常退出时统一清理。ccproc 的 spawn/init/EOF 调用这里维护记录。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

// ---------------- 写活性探测 ----------------

/// 滞回窗口：15s 内有写入 → 判活并刷新 lastSeen；亮过之后 60s 内保持
/// （cc 执行长工具时 jsonl 可能 1-2 分钟不写，纯 mtime 会导致绿点断续）
static LAST_ACTIVE_SEEN: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::time::SystemTime>>,
> = std::sync::OnceLock::new();

fn last_active_seen(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, std::time::SystemTime>> {
    LAST_ACTIVE_SEEN.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 活跃抑制：kill 孤儿进程、编辑截断回写等操作自身会刷新 jsonl mtime，
/// 纯 mtime 判活会把它们误亮成「外部活跃」。显式压制，直到下一次真实写入
/// （mtime 晚于抑制时刻）才自动解除。
static ACTIVE_SUPPRESS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::time::SystemTime>>,
> = std::sync::OnceLock::new();

fn active_suppress(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, std::time::SystemTime>> {
    ACTIVE_SUPPRESS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

// ---------------- 异机同步会话的宽判活窗 ----------------

/// 异机会话（cwd 在云端，session-sync 每 5 分钟档拉回、rsync -a 保留远端
/// mtime）的 mtime 永远落在 15s 窗外——绿点不亮、「只看活跃」全滤掉、
/// 判定组只剩「历史判定」折叠区，云端会话在侧栏形同消失（2026-10-27 用户
/// 实锤）。窗口放宽到两个同步档（11 分钟）：覆盖档间空窗与偶发错档；代价
/// 是远端跑完的会话多亮 ≤11 分钟，与本机 60s 保持窗同向（以滞后换滞回）
const FOREIGN_ACTIVE_SECS: u64 = 660;

/// 文件是否异机同步会话：metacache 查行内 cwd（纯内存零 IO），不在本机
/// HOME 下即异机（与 grouping::cwd_is_local / 前端 isLocalCwd 同口径）。
/// miss（首档拉回、尚未被 side_groups 扫过）按本机窄窗，下一档即命中
fn foreign_sync(file: &str) -> bool {
    crate::metacache::cached_cwd(file)
        .map(|cwd| !crate::grouping::cwd_is_local(&cwd))
        .unwrap_or(false)
}

// ---------------- cc hooks beacon（外部活跃实时化）----------------
// jsonl mtime 判活的三类盲区：长工具执行期不写盘（绿点断续）、等权限/纯思考
// 完全无写入、退出后 15s+60s 窗口滞留。装上 cc hooks 后每个事件（含
// PreToolUse/Notification）都由 hook.cjs 打点 beacon，SessionEnd 删点即时熄灭。
// 新版 beacon 第二行还带打点时的 cc pid：被 kill 的 cc（关终端 tab 等）没有
// SessionEnd，凭 pid 复核即可判死——删点 + 清保持窗，不让死会话亮满窗口。

/// beacon 打点文件目录（CCHIVE_BEACON_DIR 仅测试注入用）
fn beacon_dir() -> PathBuf {
    if let Ok(d) = std::env::var("CCHIVE_BEACON_DIR") {
        return PathBuf::from(d);
    }
    crate::paths::home_dir()
        .join(".cache")
        .join("cchive")
        .join("beacons")
}

/// beacon 窗口比 jsonl 宽：PreToolUse 打点后工具可能执行数分钟，
/// 90s 覆盖常见长工具 + holding 60s 兜底；正常熄灭靠 SessionEnd/抑制即时删点，
/// 不依赖窗口超时
const BEACON_WINDOW_SECS: u64 = 90;

enum BeaconState {
    /// 窗口内且进程存活（或旧格式无 pid，无从校验）
    Hot,
    /// 打点进程已死 → 调用方须删点、清保持窗、强制不活跃
    Dead,
    /// 不在窗口内（自然冷却）
    Cold,
}

/// beacon 判定：窗口内再复核第二行的 cc pid（hook 由 sh -c exec 而来，
/// ppid 即 cc）。pid 已不存在/不再是 claude → 删点并判死；旧格式（无 pid 行）
/// 保持纯窗口语义。进程复核只在窗口内的会话上发生（活跃会话个位数），
/// 一次 ps 微秒级。
fn beacon_state(stem: &str, now: std::time::SystemTime) -> BeaconState {
    let path = beacon_dir().join(stem);
    let mtime = path.metadata().ok().and_then(|m| m.modified().ok());
    let in_window = mtime
        .and_then(|t| now.duration_since(t).ok())
        .map(|d| d.as_secs() < BEACON_WINDOW_SECS)
        .unwrap_or(false);
    if !in_window {
        return BeaconState::Cold;
    }
    if let Some(pid) = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| s.lines().nth(1).map(|l| l.trim().to_string()))
        .and_then(|l| l.parse::<u32>().ok())
    {
        if !pid_is_claude(pid) {
            let _ = std::fs::remove_file(&path);
            return BeaconState::Dead;
        }
    }
    BeaconState::Hot
}

/// 惰性清理：崩溃/kill -9 的 cc 不会发 SessionEnd，beacon 残留靠超时回收
/// （目录通常几十个文件，3s 一次的 listdir 无感）
fn sweep_stale_beacons(now: std::time::SystemTime) {
    let Ok(entries) = std::fs::read_dir(beacon_dir()) else {
        return;
    };
    for e in entries.flatten() {
        let stale = e
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t).ok())
            .map(|d| d.as_secs() > 3600)
            .unwrap_or(false);
        if stale {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

pub fn suppress_active(file: &str) {
    active_suppress()
        .lock()
        .unwrap()
        .insert(file.to_string(), std::time::SystemTime::now());
    // beacon 是外部 cc 的 hook 写的，抑制时一并删点（kill 孤儿场景：
    // kill -9 不触发 SessionEnd，不删点绿点会亮满整个窗口）
    if let Some(stem) = Path::new(file).file_stem().and_then(|s| s.to_str()) {
        let _ = std::fs::remove_file(beacon_dir().join(stem));
        // 即时广播熄灭（旧轮询时代最多 3s 滞后；同时摘掉监听侧的点亮记录，
        // 后续真实写入的「重新点亮」不会被去重漏报）
        crate::watcher::notify_suppressed(stem);
    }
}

pub fn active_ids(files: &[String]) -> Vec<String> {
    let now = std::time::SystemTime::now();
    sweep_stale_beacons(now);
    // 异机实时活跃（设备 agent statuses，2026-11-11）：云端正在跑的会话直接算活跃，
    // 不等 session-sync 的 5 分钟档把 mtime 带回来——否则绿点整段熄灭、只看活跃筛不到。
    // known = 可达设备认得的会话（含已退出项）：认得但不在 live = 刚停/已闲，
    // 立即判暗，不落回 FOREIGN_ACTIVE_SECS 的 11 分钟 mtime 宽窗。
    let remote_live = crate::remote_activity::active_set();
    let remote_known = crate::remote_activity::known_set();
    let mut seen = last_active_seen().lock().unwrap();
    let mut supp = active_suppress().lock().unwrap();
    let mut out = Vec::new();
    for f in files {
        let mtime = std::path::Path::new(f)
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok());
        // 被抑制且其后无真实新写入 → 强制不活跃（mtime 缺失同样不活跃）
        if let Some(&t) = supp.get(f) {
            if !mtime.map(|m| m > t).unwrap_or(false) {
                continue;
            }
            supp.remove(f);
        }
        if let Some(stem) = std::path::Path::new(f).file_stem().and_then(|s| s.to_str()) {
            // 远端 agent 报「在跑」：优先于一切本地 mtime/beacon 启发式
            if remote_live.contains(stem) {
                seen.insert(f.clone(), now);
                out.push(stem.to_string());
                continue;
            }
            // 设备可达且认得它、但报「不在跑」：设备权威，立即判暗
            // （连保持窗一起清，防 60s 兜底轮询把它重新点亮）
            if remote_known.contains(stem) {
                seen.remove(f);
                continue;
            }
            let beacon = beacon_state(stem, now);
            // 打点进程已死：连 jsonl 的 recent（死前最后一写）与保持窗一并压掉，
            // 否则 15s recent 窗内每次重算都会重新点亮死会话。压到下一次真实
            // 写入（mtime 前进）自动解除——与 suppress_active 同语义，手动内联
            // 避免已持 supp 锁时重入；beacon_state 已删点，这里补广播即时熄灭
            if matches!(beacon, BeaconState::Dead) {
                seen.remove(f);
                supp.insert(f.clone(), now);
                crate::watcher::notify_suppressed(stem);
                continue;
            }
            let recent = mtime
                .and_then(|t| now.duration_since(t).ok())
                .map(|d| d.as_secs() < if foreign_sync(f) { FOREIGN_ACTIVE_SECS } else { 15 })
                .unwrap_or(false);
            let hot = recent || matches!(beacon, BeaconState::Hot);
            if hot {
                seen.insert(f.clone(), now);
            }
            let holding = seen
                .get(f)
                .and_then(|t| now.duration_since(*t).ok())
                .map(|d| d.as_secs() < 60)
                .unwrap_or(false);
            if hot || holding {
                out.push(stem.to_string());
            }
        }
    }
    out
}

/// 活跃会话检测（UI 绿点同口径，覆盖外部终端里的 cc）
#[tauri::command]
pub async fn active_sessions(files: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || active_ids(&files))
        .await
        .map_err(|e| e.to_string())
}

// ---------------- 进程注册表 ----------------

/// 注册表条目：app 崩溃/强退后重启，凭 pid 找回自己拉起的 claude 进程。
/// sid 在新会话 spawn 时未知，init 事件回填；resume 场景预填。
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct ProcReg {
    pub sid: Option<String>,
    pub pid: u32,
    pub cwd: String,
    pub file: Option<String>,
    pub started_at: u64, // 纯诊断
}

/// 孤儿态（前端展示用）
#[derive(Serialize, Clone)]
pub struct OrphanStatus {
    pub sid: Option<String>,
    pub pid: u32,
    pub cwd: String,
    pub file: Option<String>,
}

pub type Orphans = Arc<Mutex<Vec<ProcReg>>>;

pub fn new_orphans() -> Orphans {
    Arc::new(Mutex::new(Vec::new()))
}

fn registry_path() -> PathBuf {
    let home = crate::paths::home_str();
    // dev 实例独立注册表（与 cchive-dev.json 同款分离，2026-10-20 事故）：
    // 防 dev 起的进程被生产 exit 清扫、两实例并发写互踩
    let name = if tauri::is_dev() { "procs-dev.json" } else { "procs.json" };
    PathBuf::from(home).join(".cache").join("cchive").join(name)
}

// 注册表只有个位数条目、几百字节，同步读写即可（微秒级，不值得 async 化）

/// 解析失败（含损坏）→ 空：注册表只是探测辅助，不是数据本体
fn read_registry_at(p: &Path) -> Vec<ProcReg> {
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_registry_at(p: &Path, v: &[ProcReg]) {
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(v) {
        let _ = std::fs::write(p, s);
    }
}

pub(crate) fn reg_upsert(e: ProcReg) {
    let p = registry_path();
    let mut v = read_registry_at(&p);
    v.retain(|x| x.pid != e.pid);
    v.push(e);
    write_registry_at(&p, &v);
}

pub(crate) fn reg_remove(pid: u32) {
    let p = registry_path();
    let mut v = read_registry_at(&p);
    let before = v.len();
    v.retain(|x| x.pid != pid);
    if v.len() != before {
        write_registry_at(&p, &v);
    }
}

/// init 事件回填真实 sid + jsonl 路径（resume 场景幂等）
pub(crate) fn reg_set_sid(pid: u32, sid: &str) {
    let p = registry_path();
    let mut v = read_registry_at(&p);
    if let Some(e) = v.iter_mut().find(|x| x.pid == pid) {
        e.sid = Some(sid.to_string());
        e.file = crate::store::session_jsonl_path(sid);
    }
    write_registry_at(&p, &v);
}

/// pid 存活且命令名为 claude（防 pid 复用误判/误杀）。用 ps 而非 libc，免依赖。
pub fn pid_is_claude(pid: u32) -> bool {
    #[cfg(windows)]
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output();
    #[cfg(not(windows))]
    let out = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output();
    out.map(|o| {
        o.status.success() && String::from_utf8_lossy(&o.stdout).trim().contains("claude")
    })
    .unwrap_or(false)
}

/// 复验后强杀：注册表是陈旧数据，pid 可能已复用为无关进程，绝不能盲杀
pub fn kill_by_pid(pid: u32) -> bool {
    if !pid_is_claude(pid) {
        return false;
    }
    #[cfg(windows)]
    {
        // /T 树杀（cc 生前的子进程一并清掉，等价 unix 的组杀语义）
        return std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
    }
    #[cfg(not(windows))]
    {
        // 组杀（我们 spawn 的 cc 都是组长，pgid＝pid）：cc 生前的子进程一并清掉；
        // 组已空时负参 kill 失败，主 pid 再补一刀兜底（两刀任一成功即算杀掉）
        let grp = std::process::Command::new("kill")
            .args(["-9", &format!("-{pid}")])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        let one = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        grp || one
    }
}

/// 移除孤儿并压掉其 jsonl 的活跃误判（kill 后 15s 内 mtime recency 仍会点亮，
/// 不压掉用户没法立即发消息走 resume）
fn drop_orphan(rec: &ProcReg, or: &mut Vec<ProcReg>) {
    or.retain(|e| e.pid != rec.pid);
    reg_remove(rec.pid);
    write_registry_at(&registry_path(), or);
    if let Some(f) = &rec.file {
        suppress_active(f);
    }
}

/// 启动对账：注册表里的 pid 逐个核实（存活且仍是 claude）。
/// 存活集重写回文件——若 app 再次崩溃，下次重启仍能发现这些孤儿。
pub fn reconcile_orphans() -> Vec<ProcReg> {
    let p = registry_path();
    let alive = reconcile_at(&p, pid_is_claude);
    write_registry_at(&p, &alive);
    alive
}

fn reconcile_at(p: &Path, alive_fn: impl Fn(u32) -> bool) -> Vec<ProcReg> {
    read_registry_at(p)
        .into_iter()
        .filter(|e| alive_fn(e.pid))
        .collect()
}

fn orphans_snapshot(or: &[ProcReg]) -> Vec<OrphanStatus> {
    or.iter()
        .map(|e| OrphanStatus {
            sid: e.sid.clone(),
            pid: e.pid,
            cwd: e.cwd.clone(),
            file: e.file.clone(),
        })
        .collect()
}

/// 孤儿状态（前端低频兜底轮询）：顺带复查，死掉的清出注册表
#[tauri::command]
pub async fn orphan_statuses(
    orphans: tauri::State<'_, Orphans>,
) -> Result<Vec<OrphanStatus>, String> {
    let mut or = orphans.lock().await;
    let before = or.len();
    or.retain(|e| pid_is_claude(e.pid));
    if or.len() != before {
        write_registry_at(&registry_path(), &or);
    }
    Ok(orphans_snapshot(&or))
}

/// 手动停掉孤儿（用户不等它跑完）：复验后强杀 + 清记录 + 压掉活跃误判，
/// 用户可以立即发消息走 resume 唤醒。pid 已不在（自然跑完/已清）→ 幂等 Ok。
#[tauri::command]
pub async fn kill_orphan(pid: u32, orphans: tauri::State<'_, Orphans>) -> Result<(), String> {
    let mut or = orphans.lock().await;
    let Some(rec) = or.iter().find(|e| e.pid == pid).cloned() else {
        return Ok(()); // 已死/已清，幂等
    };
    kill_by_pid(rec.pid);
    drop_orphan(&rec, &mut or);
    // 清单变化即时广播（旧轮询时代最多 3s 滞后）
    crate::watcher::emit_orphans(&orphans_snapshot(&or));
    Ok(())
}

/// 正常退出兜底：杀掉注册表里全部进程 + 清空文件。
/// 不遍历 Procs（reader task 还持着 Arc，kill_on_drop 在进程退出时不可靠）——
/// 注册表就是存活 pid 的真值（EOF 是唯一移除站点）。
pub fn shutdown_cleanup() {
    let p = registry_path();
    for e in read_registry_at(&p) {
        let _ = kill_by_pid(e.pid);
    }
    write_registry_at(&p, &[]);
}

/// ccproc::start_session 的孤儿守卫：resume 目标会话有崩溃遗留的进程还在跑
/// （可能正处于长工具静默期，jsonl 无写入、活跃检测已失效）→ 直接再拉一个
/// 进程会双写同一 jsonl，必须先杀掉旧的。返回 true 表示清掉了一个孤儿。
pub async fn guard_orphan_resume(orphans: &Orphans, resume_sid: &str) -> bool {
    let mut or = orphans.lock().await;
    match or.iter().find(|o| o.sid.as_deref() == Some(resume_sid)) {
        Some(rec) => {
            let rec = rec.clone();
            kill_by_pid(rec.pid);
            drop_orphan(&rec, &mut or);
            // 清单变化即时广播（紧随其后的 start_session 也会广播进程状态）
            crate::watcher::emit_orphans(&orphans_snapshot(&or));
            true
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// beacon 目录走全局 env 注入，相关测试必须串行（并行会互相 remove_var 污染）
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// beacon 目录注入：每个测试独立目录，不碰真实 HOME
    fn with_beacon_dir(
        tag: &str,
    ) -> (
        std::path::PathBuf,
        std::path::PathBuf,
        std::sync::MutexGuard<'static, ()>,
    ) {
        let guard = ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("cchive-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("CCHIVE_BEACON_DIR", &dir);
        let jsonl = dir.join("s1.jsonl");
        std::fs::write(&jsonl, "{}\n").unwrap();
        (dir, jsonl, guard)
    }

    /// beacon 打点：jsonl 缺失（mtime 判活必灭）但 beacon 新 → 判活；抑制删 beacon 即灭
    #[test]
    fn beacon_extends_activity_beyond_jsonl() {
        let (dir, _jsonl, _g) = with_beacon_dir("beacon");
        let ghost = dir.join("ghost.jsonl"); // 故意不创建 jsonl
        let g = ghost.to_string_lossy().into_owned();
        assert!(
            active_ids(&[g.clone()]).is_empty(),
            "无 jsonl 无 beacon → 不活跃"
        );
        std::fs::write(dir.join("ghost"), "PreToolUse").unwrap(); // hook 打点
        assert_eq!(active_ids(&[g.clone()]), vec!["ghost".to_string()]);
        // 抑制 → beacon 被删，立即熄灭（kill 孤儿路径）
        suppress_active(&g);
        assert!(active_ids(&[g]).is_empty());
        assert!(!dir.join("ghost").exists(), "抑制应删除 beacon");
        std::env::remove_var("CCHIVE_BEACON_DIR");
        drop(_g);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 新版 beacon 第二行带打点时的 cc pid：cc 被 kill（关终端 tab，无 SessionEnd）
    /// 后 pid 消失 → 删点即时熄灭，连 jsonl 死前最后一写的 recent 也一并压掉
    #[test]
    fn beacon_pid_death_extinguishes_immediately() {
        let (dir, jsonl, _g) = with_beacon_dir("pid-dead");
        let f = jsonl.to_string_lossy().into_owned();
        // 造一个已退出的 pid（kill + wait 收尸后 ps 必查无此进程）
        let mut child = std::process::Command::new("sleep")
            .arg("5")
            .spawn()
            .unwrap();
        let pid = child.id();
        let _ = child.kill();
        let _ = child.wait();
        std::fs::write(dir.join("s1"), format!("PreToolUse\n{pid}")).unwrap();
        assert!(active_ids(&[f.clone()]).is_empty(), "打点进程已死 → 不活跃");
        assert!(!dir.join("s1").exists(), "死点应被删除");
        // 死点删除后：再次重算不会复活（beacon 已清，jsonl 不再被写入）
        assert!(active_ids(&[f]).is_empty());
        std::env::remove_var("CCHIVE_BEACON_DIR");
        drop(_g);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 活跃抑制：压掉 mtime 判活（含 60s 保持窗口），下一次真实写入自动解除
    #[test]
    fn suppress_active_blocks_until_new_write() {
        let (dir, f, _g) = with_beacon_dir("sup");
        let fs_str = f.to_string_lossy().into_owned();
        assert_eq!(active_ids(&[fs_str.clone()]), vec!["s1".to_string()]);
        suppress_active(&fs_str);
        assert!(active_ids(&[fs_str.clone()]).is_empty(), "抑制后不应判活");
        // 新写入（mtime 晚于抑制时刻）→ 解除
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(&f, "{}\n").unwrap();
        assert_eq!(active_ids(&[fs_str.clone()]), vec!["s1".to_string()]);
        std::env::remove_var("CCHIVE_BEACON_DIR");
        drop(_g);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn registry_roundtrip() {
        let p = std::env::temp_dir().join(format!("cchive-test-reg-{}.json", std::process::id()));
        let e1 = ProcReg {
            sid: Some("s1".into()),
            pid: 100,
            cwd: "/a".into(),
            file: Some("/a/s1.jsonl".into()),
            started_at: 1,
        };
        write_registry_at(&p, &[e1.clone()]);
        assert_eq!(read_registry_at(&p), vec![e1]);
        // 损坏文件 → 空（探测失效但无害）
        std::fs::write(&p, "{bad").unwrap();
        assert!(read_registry_at(&p).is_empty());
        std::fs::remove_file(&p).unwrap();
    }

    /// mtime 回拨（utime 只改时间戳不动内容；perl 两平台自带）
    fn backdate(path: &Path, secs_ago: u64) {
        let _ = std::process::Command::new("perl")
            .args([
                "-e",
                &format!("utime(time-{secs_ago}, time-{secs_ago}, $ARGV[0])"),
                path.to_string_lossy().as_ref(),
            ])
            .status()
            .unwrap();
    }

    /// 异机同步会话宽判活窗：云端 cwd 的 jsonl 经 session-sync 拉回（rsync
    /// 保留远端 mtime），mtime 永远落 15s 窗外——须走 FOREIGN_ACTIVE_SECS
    /// 宽窗判活；本机 cwd 同 mtime 仍走窄窗；超宽窗两者都不亮。
    /// 顺序设计：先测不亮（从未亮过、无 holding 记录）再测亮，规避 60s
    /// 保持窗把「亮过一次」延续到后续断言
    #[test]
    fn foreign_sync_session_gets_wide_window() {
        let dir = std::env::temp_dir().join(format!("cchive-test-foreign-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fj = dir.join("fs1.jsonl");
        let lj = dir.join("ls1.jsonl");
        std::fs::write(&fj, r#"{"cwd":"/home/user/projects/cchive"}"#).unwrap();
        let home = crate::paths::home_str();
        std::fs::write(&lj, format!(r#"{{"cwd":"{home}/.p/projects/cchive"}}"#)).unwrap();
        let f = fj.to_string_lossy().into_owned();
        let l = lj.to_string_lossy().into_owned();
        // 注入 metacache（parse_session_meta 解析首行 cwd 并缓存，不落盘）
        crate::metacache::parse_session_meta(&fj);
        crate::metacache::parse_session_meta(&lj);
        backdate(&fj, 7200);
        backdate(&lj, 7200);
        assert!(active_ids(&[f.clone()]).is_empty(), "异机 2h 前不亮（宽窗已过）");
        assert!(active_ids(&[l.clone()]).is_empty(), "本机 2h 前不亮");
        backdate(&fj, 300);
        backdate(&lj, 300);
        assert_eq!(
            active_ids(&[f.clone()]),
            vec!["fs1".to_string()],
            "异机 5min 前应亮（宽窗覆盖 session-sync 拉回滞后）"
        );
        assert!(active_ids(&[l]).is_empty(), "本机 5min 前不亮（15s 窗）");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// reconcile 分类（存活判定注入，不依赖真实进程）
    #[test]
    fn reconcile_splits_alive() {
        let p = std::env::temp_dir().join(format!("cchive-test-rec-{}.json", std::process::id()));
        write_registry_at(
            &p,
            &[
                ProcReg {
                    sid: Some("a".into()),
                    pid: 1,
                    cwd: "/".into(),
                    file: None,
                    started_at: 0,
                },
                ProcReg {
                    sid: Some("b".into()),
                    pid: 2,
                    cwd: "/".into(),
                    file: None,
                    started_at: 0,
                },
            ],
        );
        let alive = reconcile_at(&p, |pid| pid == 2);
        assert_eq!(alive.len(), 1);
        assert_eq!(alive[0].sid.as_deref(), Some("b"));
        std::fs::remove_file(&p).unwrap();
    }
}
