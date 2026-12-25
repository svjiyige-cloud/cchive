//! 会话完成事件（2026-11-03「派出的会话完成了，主线感知不到」根治层）：
//! cchive 管理的会话在本机 procs 表的生命周期边界写事件文件到
//! ~/.cchive/completion-events/（dev 实例 -dev 后缀，与 port/lineage 的
//! 双实例分离纪律同款）——
//! - kind=turn：stdout result 帧（轮次收尾＝「活干完了」，主线最关心的时刻，
//!   不必等 5 分钟闲置回收）
//! - kind=exit：进程退出（EOF 汇聚点＝自然退出/stop/idle 回收/interrupt 收场
//!   的唯一汇聚，见 ccproc「注册表移除的唯一站点」注释）
//! 主线会话挂一个常驻 Monitor 盯该目录即可全量感知全部派出会话，不必逐会话
//! 挂哨兵（消费模板 scripts/completion-watch.sh，读一个挪一个进 seen/）。
//!
//! 远端（agent）侧同款逻辑在 scripts/cchive-agent.mjs：本地落盘后经回环通道
//! 推本模块的 accept_remote（http op「completion_event」）落同一目录，Mac
//! 离线留远端本地、60s flusher 重推。事件文件名 <ts>-<kind>-<sid8>.json，
//! 每次事件独立文件（同 ts 同名覆盖＝幂等）；目录超上限清最旧。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// 目录大小控制：>1000 个清最旧（mtime 序；事件文件很小，滚动保 10 天量级）
const MAX_EVENTS: usize = 1000;

/// 事件目录：dev 实例独立，防 dev 测试事件混进主线的生产监听目录
fn events_dir() -> PathBuf {
    let name = if tauri::is_dev() {
        "completion-events-dev"
    } else {
        "completion-events"
    };
    crate::paths::home_dir().join(".cchive").join(name)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// sid 形态校验（uuid／spawn 键都是 [0-9a-zA-Z-]；空/超长/怪字符拒写）
fn sid_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 按字符截断（中文安全），尾补省略号
pub fn truncate_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.trim().to_string()
    } else {
        let mut t: String = s.chars().take(n).collect();
        t.push('…');
        t
    }
}

/// 首条任务摘要：jsonl 头 64KB 内第一条真实用户消息（meta/sidechain/技能
/// 注入行全过滤，与渲染侧同口径）。读不到返 None——事件照写，摘要缺位
/// 不拖垮主信号
pub fn first_task(sid: &str) -> Option<String> {
    let file = crate::store::session_jsonl_path(sid)?;
    let mut f = std::fs::File::open(file).ok()?;
    use std::io::Read;
    let mut buf = vec![0u8; 64 * 1024];
    let n = f.read(&mut buf).unwrap_or(0);
    for line in String::from_utf8_lossy(&buf[..n]).lines() {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) != Some("user")
            || crate::jsonline::is_sidechain(&v)
            || crate::jsonline::is_meta_line(&v)
        {
            continue;
        }
        let Some(t) = v
            .pointer("/message/content")
            .and_then(crate::jsonline::extract_text)
        else {
            continue;
        };
        let t = t.trim();
        if t.is_empty()
            || crate::jsonline::is_skill_injection_text(t)
            || crate::jsonline::is_image_companion_text(t)
        {
            continue;
        }
        return Some(truncate_chars(t, 160));
    }
    None
}

/// startedBy（派生链）：lineage 表查父会话（dispatch_task/create_session 的
/// from 关联；远端会话 Mac 侧 record 过同样能查到）
fn started_by(sid: &str) -> Option<String> {
    crate::lineage::lineage_map().get(sid).map(|p| p.sid.clone())
}

/// 落盘（组装好的事件对象）：tmp+rename 原子写，写后清最旧；app 有值时
/// 同步广播给前端（completion-notify：UI 完成提醒的统一通道——本机 emit
/// 与远端 accept_remote 都过这里，前端一条订阅覆盖全部会话来源）
fn write_event(app: Option<&tauri::AppHandle>, dir: &Path, ev: &Value) {
    let ts = ev.get("ts").and_then(Value::as_u64).unwrap_or_else(now_ms);
    let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("?");
    let sid = ev.get("sid").and_then(Value::as_str).unwrap_or("?");
    let stem: String = sid.chars().take(8).collect();
    let name = format!("{ts}-{kind}-{stem}.json");
    let tmp = dir.join(format!(".{name}.tmp"));
    if let Ok(bytes) = serde_json::to_vec(ev) {
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, dir.join(&name));
        }
    }
    if let Some(app) = app {
        use tauri::Emitter as _;
        let _ = app.emit("completion-notify", ev.clone());
    }
    cleanup_at(dir, MAX_EVENTS);
}

/// 写完成事件（本机管理侧唯一入口）。sid 非法不写（无 sid 的退出无从跟进）
pub fn emit(app: Option<&tauri::AppHandle>, sid: &str, kind: &str, cwd: &str, extra: Value) {
    if !sid_ok(sid) {
        return;
    }
    let dir = events_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let mut ev = json!({
        "sid": sid,
        "kind": kind,
        "ts": now_ms(),
        "device": "local",
        "cwd": truncate_chars(cwd, 300),
        "startedBy": started_by(sid),
    });
    if kind == "turn" {
        if let Some(t) = first_task(sid) {
            ev["task"] = json!(t);
        }
    }
    if let (Some(obj), Some(ex)) = (ev.as_object_mut(), extra.as_object()) {
        for (k, v) in ex {
            obj.insert(k.clone(), v.clone());
        }
    }
    write_event(app, &dir, &ev);
}

/// 远端（agent）推来的完成事件落盘（http op「completion_event」）。字段
/// 白名单提取重组——不透传远端 JSON 形状；startedBy 缺失时查本机 lineage
/// 补（远端 dispatch 的会话 Mac 侧有 record）。文件名以事件自带 ts 生成，
/// 与产生时刻绑定：flusher 重推同事件＝同名覆盖，幂等不重复
pub fn accept_remote(app: Option<&tauri::AppHandle>, a: &Value) -> Result<Value, String> {
    let sid = a.get("sid").and_then(Value::as_str).unwrap_or_default();
    let kind = a.get("kind").and_then(Value::as_str).unwrap_or_default();
    if !sid_ok(sid) {
        return Err("sid 非法".into());
    }
    if !matches!(kind, "turn" | "exit") {
        return Err(format!("kind 非法: {kind}"));
    }
    let dir = events_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let started = a
        .get("startedBy")
        .and_then(Value::as_str)
        .filter(|s| sid_ok(s))
        .map(str::to_string)
        .or_else(|| started_by(sid));
    let mut ev = json!({
        "sid": sid,
        "kind": kind,
        "ts": a.get("ts").and_then(Value::as_u64).unwrap_or_else(now_ms),
        "device": truncate_chars(a.get("device").and_then(Value::as_str).unwrap_or("remote"), 32),
        "cwd": truncate_chars(a.get("cwd").and_then(Value::as_str).unwrap_or_default(), 300),
        "startedBy": started,
    });
    for k in ["task", "last", "subtype", "exit"] {
        if let Some(v) = a.get(k).filter(|v| !v.is_null()) {
            ev[k] = v.clone();
        }
    }
    write_event(app, &dir, &ev);
    Ok(json!({ "written": true, "kind": kind, "sid": sid }))
}

/// 目录清理：超上限删最旧（参数化给单测小阈值验证）
fn cleanup_at(dir: &Path, max: usize) {
    let Ok(ents) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = ents
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if meta.is_file() {
                Some((meta.modified().ok()?, e.path()))
            } else {
                None
            }
        })
        .collect();
    if files.len() <= max {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let excess = files.len().saturating_sub(max);
    for (_, p) in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// emit 全链路：字段齐全、task 摘要提取、dev/生产目录隔离由调用环境定
    /// （这里直测私有函数的组装件与 cleanup）
    #[test]
    fn cleanup_keeps_newest() {
        let dir = std::env::temp_dir().join(format!("cchive-ce-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5 {
            let p = dir.join(format!("17000000000{i}-turn-aaaaaaaa.json"));
            std::fs::write(&p, "{}").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        cleanup_at(&dir, 2);
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .collect();
        assert_eq!(left.len(), 2, "超限清到阈值");
        // 留下的是最新写的两个（mtime 序）
        let names: Vec<String> = left
            .iter()
            .map(|e| e.path().file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert!(names.iter().any(|n| n.contains("170000000004")), "留最新: {names:?}");
        assert!(names.iter().any(|n| n.contains("170000000003")), "留次新: {names:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 远端事件白名单：非法 kind/sid 拒收，合法字段透传、垃圾字段丢弃
    #[test]
    fn accept_remote_validates() {
        let bad = accept_remote(None, &json!({ "sid": "../etc", "kind": "turn" }));
        assert!(bad.is_err());
        let bad = accept_remote(None, &json!({ "sid": "abc", "kind": "hack" }));
        assert!(bad.is_err());
        // 合法事件经 write_event 落盘（目录为真实 events_dir，测试事件名固定
        // 前缀便于识别；sid 用测试形态避免撞真实会话）
        let ok = accept_remote(None, &json!({
            "sid": "ce-test-sid-0001",
            "kind": "turn",
            "ts": 1700000000000u64,
            "device": "hosta",
            "cwd": "/home/user/projects/x",
            "junk": "不透传",
            "task": "测试任务",
        }));
        assert!(ok.is_ok(), "{ok:?}");
        let dir = events_dir();
        let f = dir.join("1700000000000-turn-ce-test-.json");
        assert!(f.exists(), "事件文件已落盘");
        let v: Value =
            serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
        assert_eq!(v["sid"], "ce-test-sid-0001");
        assert_eq!(v["device"], "hosta");
        assert_eq!(v["task"], "测试任务");
        assert!(v.get("junk").is_none(), "白名单外字段不透传");
        let _ = std::fs::remove_file(f);
    }

    /// 汉字按字符截断不劈半
    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate_chars("任务描述文本", 4), "任务描述…");
        assert_eq!(truncate_chars("短", 4), "短");
    }
}
