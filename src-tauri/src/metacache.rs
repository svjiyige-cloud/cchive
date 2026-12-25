//! 会话元数据磁盘缓存（~/.claude/cchive-meta.json）。
//! 侧栏秒开的关键：标题/时间等 meta 由 jsonl 解析而来、解析很贵（大文件逐行
//! JSON），持久化后 mtime+size 未变的文件直接回缓存——启动零解析渲染，
//! 新鲜度由白名单扫描校准，退出/扫描后落盘快照。

use crate::store::{parse_meta, SessionMeta};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

// ---------------- meta 磁盘缓存（侧栏秒开的关键） ----------------
// 会话元数据（标题/时间等）由 jsonl 解析而来，解析很贵（大文件逐行 JSON）。
// 持久化到 ~/.claude/cchive-meta.json：mtime+size 未变的文件直接用缓存，
// 启动首屏零解析渲染侧栏，新鲜度由后台扫描校准（watcher/refreshAll 驱动）。

/// 缓存条目版本：新增需重解析的判定字段时 +1（旧条目按 miss 重解析一次，
/// 落盘后回到命中）。2 = 路由派发会话判定（dispatch 需读首条用户消息）；
/// 3 = 显示标题剥【路由派发】前缀（title 变了，旧缓存须重解析）；
/// 4 = 派发标题只取任务书首行（title 再变，同须重解析）；
/// 5 = 外部打开判定（external 需读首条用户行的 entrypoint）
const META_V: u8 = 5;

#[derive(Serialize, Deserialize, Clone)]
struct CacheEntry {
    m: u64, // mtime 秒
    s: u64, // size
    #[serde(default)]
    v: u8, // 判定版本；缺省 0 = 旧条目
    meta: SessionMeta,
}

#[derive(Default)]
struct MetaCacheState {
    data: HashMap<String, CacheEntry>,
    loaded: bool, // 磁盘缓存已读入（只在首个访问者锁内做一次）
    dirty: bool,  // 有更新待落盘
}

fn meta_cache_file() -> PathBuf {
    let home = crate::paths::home_str();
    // dev 实例独立文件（2026-10-20 事故教训，与 cchive-dev.json 同款分离）：
    // 纯缓存 dev 冷启动自建即可，换不回写互踩
    let name = if tauri::is_dev() { "cchive-meta-dev.json" } else { "cchive-meta.json" };
    PathBuf::from(home).join(".claude").join(name)
}

fn meta_cache() -> &'static Mutex<MetaCacheState> {
    static C: OnceLock<Mutex<MetaCacheState>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(MetaCacheState::default()))
}

/// 磁盘缓存在首个访问者的锁内读入一次（损坏/缺失按空处理）
fn ensure_loaded(st: &mut MetaCacheState) {
    if !st.loaded {
        let disk: HashMap<String, CacheEntry> = fs::read(meta_cache_file())
            .ok()
            .and_then(|d| serde_json::from_slice(&d).ok())
            .unwrap_or_default();
        st.data = disk;
        st.loaded = true;
    }
}

/// 老缓存条目缺 system 字段（本改动前落盘）的零 IO 补判：标题前缀纯内存
/// 推导。快照路径（cached_metas）与解析命中路径（parse_session_meta）都过
/// 这道——白名单外的会话不重扫，只靠解析路径补不到它
fn backfill_system(mut m: SessionMeta) -> SessionMeta {
    if !m.system {
        m.system = m.title.starts_with('【');
    }
    m
}

/// 缓存快照（纯内存 clone，给侧栏快路径拼装用；不触发任何文件 IO）
pub fn cached_metas() -> Vec<SessionMeta> {
    let mut st = meta_cache().lock().unwrap();
    ensure_loaded(&mut st);
    st.data.values().map(|e| backfill_system(e.meta.clone())).collect()
}

/// 按文件路径查缓存 meta 的 cwd（纯内存零 IO；activity 判活窗口分流用，
/// 不存在则 None——调用方按本机窄窗回落）
pub fn cached_cwd(file: &str) -> Option<String> {
    let mut st = meta_cache().lock().unwrap();
    ensure_loaded(&mut st);
    st.data.get(file).map(|e| e.meta.cwd.clone())
}

/// 扫描收尾：有更新才落盘（后台线程里调，百 KB 级写入）
pub fn persist_meta_cache() {
    let snap: Option<HashMap<String, CacheEntry>> = {
        let mut st = meta_cache().lock().unwrap();
        if !st.dirty {
            None
        } else {
            st.dirty = false;
            Some(st.data.clone())
        }
    };
    if let Some(data) = snap {
        if let Ok(json) = serde_json::to_vec(&data) {
            let _ = fs::write(meta_cache_file(), json);
        }
    }
}

/// parse_meta 的缓存包装：mtime+size 未变直接回缓存，否则解析并更新（标脏）
pub fn parse_session_meta(path: &std::path::Path) -> SessionMeta {
    let key = path.to_string_lossy().into_owned();
    let Ok(md) = fs::metadata(path) else {
        return parse_meta(path, u64::MAX);
    };
    let mtime = md
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = md.len();
    if mtime > 0 {
        let mut st = meta_cache().lock().unwrap();
        ensure_loaded(&mut st);
        if let Some(hit) = st.data.get(&key) {
            if hit.m == mtime && hit.s == size && hit.v == META_V {
                let mut meta = hit.meta.clone();
                // 老缓存条目没有 judge 字段（本改动前落盘）：按 cwd／所在桶补判，
                // 零额外 IO（判定会话可能长期不再写入，等文件变化重解析会漏）
                if !meta.judge {
                    meta.judge =
                        crate::store::is_route_judge(std::path::Path::new(&meta.file), &meta.cwd);
                }
                // system 同款零 IO 补判：标题本就在缓存条目里，前缀判定纯内存
                // （不 bump META_V 全量重解析——系统会话可能长期不再写入）
                meta = backfill_system(meta);
                return meta;
            }
        }
    }
    let meta = parse_meta(path, 1024 * 1024);
    let mut st = meta_cache().lock().unwrap();
    st.data.insert(
        key,
        CacheEntry {
            m: mtime,
            s: size,
            v: META_V,
            meta: meta.clone(),
        },
    );
    st.dirty = true;
    meta
}
