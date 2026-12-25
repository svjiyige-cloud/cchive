//! 文件系统监听与事件广播层（前端轮询的消除者）：
//! - notify（macOS 走 FSEvents）监听 ~/.claude/projects 与 beacon 目录：
//!   · jsonl 写入 → 复用 activity::active_ids 滞回判定（15s 判活＋60s 保持、
//!     抑制语义全部照旧，只换触发源）→ activity_changed 增量广播，绿点实时
//!   · jsonl 新建/删除/重命名 → store_changed（300ms 防抖合并）→ 前端重扫侧栏
//!   · 写入静默 15s → store_changed（标题/大小/排序跟进，等价旧 15s 轮询节拍，
//!     但全静默期零触发；前端另有 60s 硬兜底）
//! - 熄灭调度：点亮后 20s 重算滞回（事件静默即复核；beacon 带 cc pid，
//!   死进程即时判死），不再活跃即广播熄灭——绿点熄灭不依赖轮询
//! - proc_changed / orphans_changed 广播辅助：ccproc/activity 的状态跃迁点调用
//!
//! 单 OS 线程 + std mpsc：notify 回调推事件，recv_timeout 天然驱动
//! 防抖/静默/熄灭三类定时（无事件时无限阻塞，零空转）。

use notify::event::{EventKind, ModifyKind};
use notify::{Event, RecommendedWatcher, Watcher};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::ccproc::{self, Procs};

pub const PROC_CHANGED: &str = "proc_changed";
pub const ACTIVITY_CHANGED: &str = "activity_changed";
pub const STORE_CHANGED: &str = "store_changed";
pub const ORPHANS_CHANGED: &str = "orphans_changed";
/// jsonl 内容写入事件（{ file }）：前端当前打开会话的外部写入实时跟随，
/// 替代旧的 3s 重读轮询（源头已被 FSEvents 200ms 合批减压，前端再节流）
pub const JSONL_WRITTEN: &str = "jsonl_written";

/// FSEvents 合批延迟：流式写入下事件按批到达（每文件每延迟窗至多一批）
const FS_LATENCY: Duration = Duration::from_millis(200);
/// 结构变化（jsonl 增删改）防抖窗
const STORE_DEBOUNCE: Duration = Duration::from_millis(300);
/// jsonl 写入静默多久后通知前端重扫（侧栏标题/大小/排序）
const WRITE_FLUSH: Duration = Duration::from_secs(15);
/// 点亮后的重算间隔：事件静默 20s 即重算一次。活会话无感（每次事件都重置
/// 计时，重算本身不广播）；死会话（beacon 第二行的 cc pid 复核失败）在 20s 内
/// 熄灭——不再等满 beacon 90s 窗口。beacon 90s 窗仍兜着 holding 60s 的终态
const RECHECK_AFTER: Duration = Duration::from_secs(20);
/// 首次点亮后的快速复核：外部 cc 被杀（关终端 tab）退出前会收尾 flush jsonl，
/// mtime recent 当场点亮——此时进程往往还活着（正在退出），beacon pid 复核
/// 过不了。1.5s 后再核一次：进程已退 → beacon Dead 即熄，绿点只闪这一下
const QUICK_RECHECK: Duration = Duration::from_millis(1500);
/// 白名单周期对账间隔：FSEvents 漏事件、应用停机期间新建、同步落盘形态
/// 不产生事件的会话，靠这一拍兜住（readdir ×订阅目录，秒级以下开销）。
/// 只补「订阅表水位之后出现」的会话，用户显式取消的旧会话不复活
const RECONCILE_EVERY: Duration = Duration::from_secs(60);

/// 广播用 app 句柄（setup 时注入；早于注入的事件直接丢弃）
static APP: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();
/// 监听线程与广播辅助共享的调度状态
static WS: OnceLock<Mutex<WatchState>> = OnceLock::new();

struct WatchState {
    /// 已广播「活跃」的会话：stem → (jsonl 路径, 下次重算时刻, 是否待快速复核)
    lit: HashMap<String, (String, Instant, bool)>,
    /// 结构变化防抖到期时刻
    store_dirty: Option<Instant>,
    /// 最后一次 jsonl 写入时刻（静默 WRITE_FLUSH 后通知重扫）
    last_write: Option<Instant>,
    /// 白名单对账下次到期时刻
    reconcile_at: Instant,
}

fn ws() -> &'static Mutex<WatchState> {
    WS.get_or_init(|| {
        Mutex::new(WatchState {
            lit: HashMap::new(),
            store_dirty: None,
            last_write: None,
            reconcile_at: Instant::now() + RECONCILE_EVERY,
        })
    })
}

fn app_handle() -> Option<AppHandle> {
    APP.get().and_then(|m| m.lock().unwrap().clone())
}

/// setup 注入广播句柄（watcher 线程启动前调用）
pub fn set_app(app: AppHandle) {
    let slot = APP.get_or_init(|| Mutex::new(None));
    *slot.lock().unwrap() = Some(app);
}

fn beacon_dir() -> PathBuf {
    if let Ok(d) = std::env::var("CCHIVE_BEACON_DIR") {
        return PathBuf::from(d);
    }
    crate::paths::home_dir()
        .join(".cache")
        .join("cchive")
        .join("beacons")
}

fn is_jsonl(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()) == Some("jsonl")
}

// ---------------- 进程状态查询（广播与命令共用，自 ccproc 拆入） ----------------

/// 状态快照：对外 key 一律 session_id（init 回填后的 live_sid），新进程未
/// init 时退回原始 key。re-key 后侧栏视图（key=session_id）与状态/事件天然同键
pub(crate) async fn snapshot(h: &ccproc::ProcHandle) -> ccproc::ProcStatus {
    let running = h
        .child
        .lock()
        .await
        .try_wait()
        .map(|o| o.is_none())
        .unwrap_or(false);
    let idle = h.last_active.lock().await.elapsed().as_secs();
    let perms = h.perms.lock().await.len();
    let live = h.live_sid.lock().await.clone();
    // turn 进行中＝锚点未置（回收器同一口径），单次读取两处共用
    let turn_done = *h.turn_done_at.lock().await;
    ccproc::ProcStatus {
        execution: h.execution.clone(),
        key: live.clone().unwrap_or_else(|| h.key.clone()),
        live_sid: live,
        cwd: h.cwd.clone(),
        running,
        idle_secs: idle,
        kill_in_secs: if perms > 0 {
            -1 // 有权限待决，挂起回收
        } else {
            // 回收计时挂 turn 完结锚点（ccproc 2026-10-12）：turn 进行中不回收
            match turn_done {
                None => -1,
                Some(t) => {
                    let left = ccproc::IDLE_KILL.as_secs() as i64 - t.elapsed().as_secs() as i64;
                    left.max(0)
                }
            }
        },
        pending_perms: perms,
        turn_running: turn_done.is_none(),
        provider: h.provider.clone(),
    }
}

/// 按 key（原始 uuid 或 session_id）查进程：直查 miss 时按 live_sid 反查。
/// re-key 竞争窗口内旧 key 的 send/stop 由此兜住（幂等，无需调用方重试）
pub(crate) async fn find_handle(
    procs: &Procs,
    key: &str,
) -> Option<std::sync::Arc<ccproc::ProcHandle>> {
    let cands: Vec<std::sync::Arc<ccproc::ProcHandle>> = {
        let map = procs.lock().await;
        match map.get(key) {
            Some(h) => return Some(h.clone()),
            None => map.values().cloned().collect(),
        }
    };
    for h in cands {
        if *h.live_sid.lock().await == Some(key.to_string()) {
            return Some(h);
        }
    }
    None
}

// ---------------- 广播辅助（任意线程可用） ----------------

fn emit_json(evt: &str, payload: serde_json::Value) {
    if let Some(app) = app_handle() {
        let _ = app.emit(evt, payload);
    }
}

/// 单会话活跃态增量广播（stem = 会话 id，与 active_ids 返回同口径）。
/// 边界变化时顺带刷 tray（活跃会话列表的实时性；旧轮询路径顺带覆盖，事件化后补位）
pub(crate) fn emit_activity(stem: &str, active: bool) {
    emit_json(ACTIVITY_CHANGED, json!({ "stem": stem, "active": active }));
    if let Some(app) = app_handle() {
        tauri::async_runtime::spawn(async move {
            use tauri::Manager;
            let procs = app.state::<crate::ccproc::Procs>();
            crate::tray::refresh(&app, procs.inner()).await;
        });
    }
}

/// 侧栏重扫广播（订阅白名单被后台改动后由调用方触发：启动对账、resync op）
pub fn emit_store_changed(app: &AppHandle) {
    let _ = app.emit(STORE_CHANGED, json!(null));
}

/// 孤儿清单全量广播（kill_orphan / resume 守卫清掉孤儿后调用）
pub fn emit_orphans(list: &[crate::activity::OrphanStatus]) {    emit_json(
        ORPHANS_CHANGED,
        serde_json::to_value(list).unwrap_or_default(),
    );
}

/// 活跃抑制的即时熄灭：suppress_active 后绿点不再等滞回窗口自然到期。
/// 同步摘掉监听侧的点亮记录，避免后续真实写入被「已亮」去重漏报
pub fn notify_suppressed(stem: &str) {
    let mut w = ws().lock().unwrap();
    if w.lit.remove(stem).is_some() {
        emit_activity(stem, false);
    }
}

/// 进程状态跃迁广播：map 命中带 ProcStatus 快照（对外 key 一律 session_id，
/// live_sid 未回填的新进程除外）；彻底不在表 → status=null，前端移除。
/// 顺带触发 tray 刷新（旧 session_statuses 轮询路径的等价替代）
pub async fn emit_proc_status(app: &AppHandle, procs: &Procs, key: &str) {
    let status = match find_handle(procs, key).await {
        Some(h) => Some(snapshot(&h).await),
        None => None,
    };
    let payload_key = status
        .as_ref()
        .map(|s| s.key.clone())
        .unwrap_or_else(|| key.to_string());
    let _ = app.emit(
        PROC_CHANGED,
        json!({ "key": payload_key, "status": status }),
    );
    crate::tray::refresh(app, procs).await;
}

// ---------------- 监听线程 ----------------

/// 启动目录监听（lib.rs setup 调用；目录缺失时安静降级——只剩前端低频兜底）
pub fn start() {
    std::thread::spawn(|| {
        let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
        let tx2 = tx.clone();
        let Ok(mut watcher) = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let _ = tx2.send(res);
            },
            notify::Config::default().with_poll_interval(FS_LATENCY),
        ) else {
            return;
        };
        let projects = crate::store::projects_root();
        if std::fs::create_dir_all(&projects).is_ok() {
            let _ = watcher.watch(&projects, notify::RecursiveMode::Recursive);
        }
        let beacons = beacon_dir();
        if std::fs::create_dir_all(&beacons).is_ok() {
            let _ = watcher.watch(&beacons, notify::RecursiveMode::NonRecursive);
        }
        loop {
            // 超时驱动三类定时：结构防抖 / 写入静默 / 熄灭重算
            let timeout = {
                let w = ws().lock().unwrap();
                let mut next: Option<Instant> = None;
                let mut min = |t: Option<Instant>| {
                    if let Some(t) = t {
                        next = Some(next.map_or(t, |n| n.min(t)));
                    }
                };
                min(w.store_dirty);
                min(w.last_write.map(|t| t + WRITE_FLUSH));
                min(Some(w.reconcile_at));
                min(w.lit.values().map(|(_, t, _)| *t).min());
                next.map(|t| t.saturating_duration_since(Instant::now()))
            };
            let ev = match timeout {
                Some(d) => match rx.recv_timeout(d) {
                    Ok(ev) => ev,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        on_timeout();
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                },
                None => match rx.recv() {
                    Ok(ev) => ev,
                    Err(_) => break,
                },
            };
            if let Ok(ev) = ev {
                handle_event(ev);
            }
        }
    });
}

fn handle_event(ev: Event) {
    // 只关心两类目标：projects 树下的 *.jsonl 与 beacon 目录下的打点文件
    let beacon_root = beacon_dir();
    let mut structural = false; // jsonl 增删改 → 侧栏重扫
    let mut written: Vec<PathBuf> = Vec::new(); // jsonl 内容写入 → 活跃重算
    let mut beacons: Vec<String> = Vec::new(); // beacon 打点/删除（stem 即会话 id）
    for p in &ev.paths {
        if p.starts_with(&beacon_root) {
            if let Some(stem) = p.file_name().and_then(|s| s.to_str()) {
                beacons.push(stem.to_string());
            }
            continue;
        }
        if !is_jsonl(p) {
            continue; // 目录本身及其它后缀（如临时文件）一律忽略
        }
        match ev.kind {
            EventKind::Create(_) | EventKind::Remove(_) => {
                structural = true;
                if matches!(ev.kind, EventKind::Create(_)) {
                    written.push(p.clone()); // 新会话首写：Create 即点亮
                    // 新 jsonl 落进已订阅目录 → 补进该目录的会话勾选：外部同步
                    // （session-sync rsync 拉回）不走 send/init 的
                    // ensure_dir_session，缺这步侧栏永远隐身
                    if crate::whitelist::ensure_session_if_subscribed(&p) {
                        structural = true; // 白名单已变，走重扫刷新侧栏
                    }
                }
            }
            EventKind::Modify(mk) => match mk {
                // 内容写入（FSEvents 合批后的 Data/Any；Other 兜底）→ 活跃重算
                ModifyKind::Any | ModifyKind::Data(_) | ModifyKind::Other => {
                    written.push(p.clone());
                }
                // 重命名（含移入回收站）→ 侧栏重扫；chmod 等元数据不算。
                // 改名入盘（rsync 临时文件 → 正式名，session-sync 从 hosta 拉回
                // 的会话全是这条路径）不产生 Create 事件，最终名首次出现必须
                // 在这里补白名单：漏了这步异机会话永远进不了侧栏
                ModifyKind::Name(_) => {
                    structural = true;
                    if crate::whitelist::ensure_session_if_subscribed(p) {
                        structural = true;
                    }
                }
                _ => {}
            },
            _ => {} // Access / 元数据变更不触发任何刷新
        }
    }
    if structural {
        ws().lock().unwrap().store_dirty = Some(Instant::now() + STORE_DEBOUNCE);
    }
    if !written.is_empty() {
        {
            let mut w = ws().lock().unwrap();
            w.last_write = Some(Instant::now());
        }
        for p in &written {
            recheck(&p.to_string_lossy());
            // 内容跟随：不经过滞回直接广播（活跃判定归 recheck，跟随只关心
            // 「这文件刚被写过」）；自己 UI 进程的写入由前端 generating 态挡住
            emit_json(JSONL_WRITTEN, json!({ "file": p.to_string_lossy() }));
        }
    }
    for stem in beacons {
        // beacon 打点/删除 → 对应 jsonl 滞回重算（含 60s holding 的即时熄灭）
        let file = {
            let w = ws().lock().unwrap();
            w.lit.get(&stem).map(|(f, _, _)| f.clone())
        };
        let file = file
            .or_else(|| crate::store::session_jsonl_path(&stem))
            .map(|f| {
                let p = PathBuf::from(&f);
                p.to_string_lossy().into_owned()
            });
        if let Some(f) = file {
            recheck(&f);
        }
    }
}

/// 滞回重算单文件：语义与 active_ids 轮询完全同源（抑制/保持窗全生效），
/// 仅在跨过亮/灭边界时广播——流式写入期间高频事件不产生重复广播。
/// 首次点亮安排 QUICK_RECHECK 快速复核（被杀 cc 的死前收尾写入当灭则灭），
/// 复核仍亮才转入 20s 常规节拍
fn recheck(file: &str) {
    let out = crate::activity::active_ids(&[file.to_string()]);
    let Some(stem) = Path::new(file)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(String::from)
    else {
        return;
    };
    let mut w = ws().lock().unwrap();
    if !out.is_empty() {
        let fresh = !w.lit.contains_key(&stem);
        if fresh {
            emit_activity(&stem, true);
        }
        // 新点亮 → 快速复核；快速复核通过（仍亮）→ 常规 20s 节拍
        let next_quick = fresh || w.lit.get(&stem).is_some_and(|(_, _, q)| *q);
        w.lit.insert(
            stem,
            (
                file.to_string(),
                Instant::now()
                    + if next_quick {
                        QUICK_RECHECK
                    } else {
                        RECHECK_AFTER
                    },
                next_quick,
            ),
        );
    } else if w.lit.remove(&stem).is_some() {
        emit_activity(&stem, false);
    }
}

fn on_timeout() {
    let now = Instant::now();
    let mut w = ws().lock().unwrap();
    if w.store_dirty.is_some_and(|t| t <= now) {
        w.store_dirty = None;
        emit_json(STORE_CHANGED, json!(null));
    }
    if w.last_write.is_some_and(|t| t + WRITE_FLUSH <= now) {
        w.last_write = None;
        emit_json(STORE_CHANGED, json!(null));
    }
    // 白名单周期对账：补订阅表水位之后出现、但没收到（或形态认不出）事件的
    // 会话。IO 在锁外跑，别堵住事件线程的调度状态
    let reconcile = w.reconcile_at <= now;
    if reconcile {
        w.reconcile_at = now + RECONCILE_EVERY;
        drop(w);
        let added = crate::whitelist::reconcile_dir_sessions(true);
        w = ws().lock().unwrap();
        if added > 0 {
            emit_json(STORE_CHANGED, json!(null));
        }
    }
    let due: Vec<String> = w
        .lit
        .iter()
        .filter(|(_, (_, t, _))| *t <= now)
        .map(|(stem, _)| stem.clone())
        .collect();
    for stem in due {
        if let Some((file, _, _)) = w.lit.get(&stem).cloned() {
            drop(w);
            recheck(&file);
            w = ws().lock().unwrap();
        }
    }
}
