//! remote_route 的测试：假设备 agent（一台一个端口的真 HTTP server）走
//! device_call 全链路，断言「发了哪些 op、带了什么参数」——这条链路的坑从来
//! 不是本地逻辑错，而是调了 agent 没有的 op（2026-10-26 上线即坏到 11-25），
//! 所以断言点在 op 序列与参数形态上。

use super::*;
use serde_json::json;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

type Handler = Arc<dyn Fn(&str, &Value) -> Result<Value, String> + Send + Sync>;

/// 假设备 agent：op 行为由 Cfg 决定，每次调用（op, args）按序进日志
struct Fake {
    port: u16,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Fake {
    fn ops(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(|(o, _)| o.clone()).collect()
    }
    fn args_of(&self, op: &str) -> Vec<Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(o, _)| o == op)
            .map(|(_, a)| a.clone())
            .collect()
    }
}

/// 假 agent 的 op 行为开关
#[derive(Clone)]
struct Cfg {
    statuses: Vec<Value>,
    /// session_stat：Some(距「远端 now」的毫秒数，负数＝还没到)＝文件存在；None＝不存在
    mtime_ago: Option<i64>,
    /// session_stat 是否自报远端时钟（agent v6 起）
    remote_now: bool,
    /// 远端时钟相对本机快多少（偏移场景）
    clock_skew: i64,
    /// start 是否回 resumeDropped（resume 的 jsonl 已不在远端）
    resume_dropped: bool,
    /// 是否支持 append_user_message 留言
    note: bool,
    /// v2 老 agent：连 session_stat 都没有
    legacy: bool,
    /// session_stat 二次采样相对首次有没有新写入（外部 cc 还在写）
    writes_again: bool,
    /// start 不 spawn、把这个 key 当已有活进程「复用」（Some(key)）
    reuse: Option<&'static str>,
    /// send 对哪些 key 报什么错
    send_errors: Vec<(&'static str, &'static str)>,
}

impl Default for Cfg {
    fn default() -> Self {
        Cfg {
            statuses: vec![],
            mtime_ago: Some(600_000),
            remote_now: false,
            clock_skew: 0,
            resume_dropped: false,
            note: true,
            legacy: false,
            writes_again: false,
            reuse: None,
            send_errors: vec![],
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// 起一台假 agent：每连接一线程，读完整个请求再答（带图的请求体超一个读缓冲）
fn fake(cfg: Cfg) -> Fake {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let calls = Arc::new(Mutex::new(Vec::new()));
    // start 回 resumeDropped 后降级出来的进程：key → init 后的新会话 id
    let degraded: Arc<Mutex<std::collections::HashMap<String, String>>> =
        Arc::new(Mutex::new(std::collections::HashMap::new()));
    let degraded_in = degraded.clone();
    // session_stat 采样状态：(第几次采样, 首采定下的「远端 now」基线)。二次采样
    // 默认原样返回（没人再写）；writes_again 时 mtime 前进、体积变大
    let sampled = Arc::new(Mutex::new((0usize, None::<i64>)));
    let handler: Handler = Arc::new(move |op: &str, a: &Value| {
        let key = a.get("key").and_then(Value::as_str).unwrap_or("");
        if cfg.legacy && matches!(op, "session_stat" | "append_user_message") {
            return Err(format!("op `{op}` 不存在"));
        }
        match op {
            "statuses" => {
                let extra = degraded_in
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(k, sid)| json!({ "key": k, "live_sid": sid, "running": true }))
                    .collect::<Vec<_>>();
                let mut all = cfg.statuses.clone();
                all.extend(extra);
                Ok(json!(all))
            }
            "session_stat" => match cfg.mtime_ago {
                None => Ok(json!({ "exists": false })),
                Some(ago) => {
                    let (nth, base) = &mut *sampled.lock().unwrap();
                    *nth += 1;
                    let nth = *nth;
                    let now = match *base {
                        Some(n) => n,
                        None => {
                            let n = now_ms() + cfg.clock_skew;
                            *base = Some(n);
                            n
                        }
                    };
                    let mut st = json!({
                        "exists": true, "size": 10, "mtime": now - ago,
                        "tail_b64": "", "memory_count": 0,
                    });
                    if cfg.remote_now {
                        st["now"] = json!(now);
                    }
                    if cfg.writes_again && nth >= 2 {
                        st["mtime"] = json!(now - 1_000);
                        st["size"] = json!(110);
                    }
                    Ok(st)
                }
            },
            "start" => {
                if let Some(k) = cfg.reuse {
                    let mut st = json!({ "key": k, "live_sid": SID, "reused": true });
                    if cfg.resume_dropped && a.get("resume").is_some() {
                        st["resumeDropped"] = json!(true);
                        st["resumeDroppedReason"] = json!("降级");
                    }
                    return Ok(st);
                }
                let mut st = json!({ "key": key, "live_sid": null, "reused": false });
                if cfg.resume_dropped && a.get("resume").is_some() {
                    degraded.lock().unwrap().insert(key.to_string(), format!("new-{key}"));
                    st["resumeDropped"] = json!(true);
                    st["resumeDroppedReason"] =
                        json!("会话的记录文件（jsonl）已不存在，原上下文无法恢复，已降级为全新会话");
                }
                Ok(st)
            }
            "send" => match cfg.send_errors.iter().find(|(k, _)| *k == key) {
                Some((_, e)) => Err(e.to_string()),
                None => Ok(json!({ "sent": true })),
            },
            "stop" => Ok(json!({ "stopped": true })),
            "append_user_message" if cfg.note => Ok(json!({ "appended": true })),
            _ => Err(format!("op `{op}` 不存在")),
        }
    });
    let log = calls.clone();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut s) = conn else { break };
            let (h, log) = (handler.clone(), log.clone());
            std::thread::spawn(move || {
                let mut buf = [0u8; 16384];
                let mut got = Vec::new();
                loop {
                    let n = s.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    got.extend_from_slice(&buf[..n]);
                    if let Some(pos) = header_end(&got) {
                        let head = String::from_utf8_lossy(&got[..pos]).to_string();
                        let cl = head
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if got.len() >= pos + 4 + cl {
                            break;
                        }
                    }
                }
                let body = header_end(&got).map(|p| &got[p + 4..]).unwrap_or(&got[..]);
                let v: Value = serde_json::from_slice(body).unwrap_or_default();
                let op = v.get("op").and_then(Value::as_str).unwrap_or("").to_string();
                let args = v.get("args").cloned().unwrap_or(Value::Null);
                let out = match h(&op, &args) {
                    Ok(d) => json!({ "ok": true, "data": d }),
                    Err(e) => json!({ "ok": false, "error": e }),
                };
                log.lock().unwrap().push((op, args));
                let out = out.to_string();
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    out.len()
                );
                let _ = s.write_all(head.as_bytes());
                let _ = s.write_all(out.as_bytes());
            });
        }
    });
    Fake { port, calls }
}

fn dev(port: u16, id: &str) -> Device {
    serde_json::from_value(json!({
        "id": id, "name": id, "host": "127.0.0.1", "port": port, "token": "t",
        "pathMap": []
    }))
    .unwrap()
}

/// 占住再放掉的端口：连上去即拒绝（设备离线）
fn dead_port() -> u16 {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    l.local_addr().unwrap().port()
}

const SID: &str = "3f82b935-21a3-4e0f-ac07-72a2c163590f";
const RCWD: &str = "/home/user/projects/demo";

/// 空转的「等写入窗」：逻辑用例不等
fn deliver(f: &Fake, sid: Option<&str>) -> Result<Sent, Fail> {
    deliver_as(f, "d1", sid)
}

fn deliver_as(f: &Fake, id: &str, sid: Option<&str>) -> Result<Sent, Fail> {
    deliver_with(&[dev(f.port, id)], "foreign-cwd", RCWD, sid, "继续", &[], &|_| {})
}

/// 记下守卫要求等多久（不真等）
fn deliver_timed(f: &Fake, sid: Option<&str>) -> (Result<Sent, Fail>, Option<Duration>) {
    let asked = std::cell::Cell::new(None);
    let out = deliver_with(&[dev(f.port, "d1")], "foreign-cwd", RCWD, sid, "继续", &[], &|d| asked.set(Some(d)));
    (out, asked.into_inner())
}

// ---------------- 设备候选（纯函数） ----------------

fn mapdev(id: &str, to: &str) -> Device {
    serde_json::from_value(json!({
        "id": id, "name": id, "host": "127.0.0.1", "port": 1, "token": "t",
        "pathMap": [{ "from": "/Users/user/.p/projects/", "to": to }]
    }))
    .unwrap()
}

#[test]
fn remote_prefix_hits_device() {
    let list = vec![mapdev("hosta", "/home/user/projects/")];
    assert_eq!(
        match_devices(&list, "/home/user/projects/cchive").first().map(|d| d.id.clone()),
        Some("hosta".into())
    );
}

#[test]
fn home_level_prefix_covers_dirs_outside_path_map() {
    // 路由判定会话的 cwd 不在 pathMap 的 to 之下，仍归属该设备
    let list = vec![mapdev("hosta", "/home/user/projects/")];
    assert_eq!(
        match_devices(&list, "/home/user/collector-router").first().map(|d| d.id.clone()),
        Some("hosta".into())
    );
}

#[test]
fn local_and_unknown_paths_stay_local() {
    let list = vec![mapdev("hosta", "/home/user/projects/")];
    assert!(match_devices(&list, "/Users/user/.p/projects/cchive").is_empty());
    assert!(match_devices(&list, "/private/tmp/blindtest").is_empty());
    assert!(match_devices(&list, "relative/dir").is_empty());
}

#[test]
fn longest_prefix_wins() {
    let list = vec![
        mapdev("broad", "/home/user/"),
        mapdev("narrow", "/home/user/projects/"),
    ];
    let ids = |cwd: &str| match_devices(&list, cwd).into_iter().map(|d| d.id).collect::<Vec<_>>();
    assert_eq!(ids("/home/user/projects/cchive"), ["narrow"]);
    // /home/user/other：narrow 的家目录级前缀与 broad 的 pathMap 等长——并列
    // 全留，交付时按「谁认得这个会话」定
    assert_eq!(ids("/home/user/other"), ["broad", "narrow"]);
}

#[test]
fn tied_devices_are_all_kept() {
    // hosta 与 hostb 的 pathMap 相同：光看 cwd 分不出谁家，两台都留
    let list = vec![
        mapdev("hosta", "/home/user/projects/"),
        mapdev("hostb", "/home/user/projects/"),
    ];
    let ids = match_devices(&list, "/home/user/projects/cchive")
        .into_iter()
        .map(|d| d.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, ["hosta", "hostb"]);
}

// ---------------- 三种落法（真实 HTTP 走 device_call 全链路） ----------------

#[test]
fn running_session_is_steered_via_stdin() {
    // 受管进程在跑：直接 send 到它的 key，不起进程、不问文件
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k-live", "live_sid": SID, "running": true })],
        ..Default::default()
    });
    let out = deliver(&f, Some(SID)).unwrap();
    assert_eq!(out.key.as_deref(), Some("k-live"));
    assert!(!out.note);
    assert_eq!(f.ops(), ["statuses", "send"]);
    // statuses 只要进程表：tail:0，不让 agent 白读各会话 jsonl 尾窗
    assert_eq!(f.args_of("statuses")[0]["tail"], 0);
    assert_eq!(f.args_of("send")[0]["key"], "k-live");
}

#[test]
fn idle_session_resumes_then_sends() {
    // 空闲回收后的会话（agent 进程表留着死条目）：带原 sid resume 再发——
    // 只调 agent 真实有的 op（session_stat / start / send）
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k-dead", "live_sid": SID, "running": false })],
        ..Default::default()
    });
    let out = deliver(&f, Some(SID)).unwrap();
    assert!(!out.note);
    assert_eq!(f.ops(), ["statuses", "session_stat", "start", "send"]);
    let start = &f.args_of("start")[0];
    assert_eq!(start["resume"], SID);
    assert_eq!(start["cwd"], RCWD);
    assert_eq!(f.args_of("send")[0]["key"], start["key"]);
    assert_eq!(f.args_of("send")[0]["text"], "继续");
    assert_eq!(out.key.as_deref(), start["key"].as_str());
}

#[test]
fn session_unknown_to_agent_resumes_too() {
    // agent 重启后进程表是空的：照样 resume
    let f = fake(Cfg::default());
    assert!(deliver(&f, Some(SID)).is_ok());
    assert_eq!(f.args_of("start")[0]["resume"], SID);
}

#[test]
fn session_file_missing_on_device_still_tries_start() {
    // session_stat 探不到文件不拦：jsonl 可能不在 enc(cwd) 目录而在别处，
    // 由 start 的 resumeDropped 兜底
    let f = fake(Cfg { mtime_ago: None, ..Default::default() });
    assert!(deliver(&f, Some(SID)).is_ok());
    assert_eq!(f.ops(), ["statuses", "session_stat", "start", "send"]);
}

#[test]
fn legacy_agent_without_file_ops_still_resumes() {
    // v2 老 agent 没有 session_stat：守卫问过被拒即让路，续发照走
    let f = fake(Cfg { legacy: true, ..Default::default() });
    assert!(deliver(&f, Some(SID)).is_ok());
    assert_eq!(f.ops(), ["statuses", "session_stat", "start", "send"]);
}

#[test]
fn session_being_written_gets_a_note() {
    // 没有受管进程、jsonl 却 3s 前刚被写＝外部 cc 在跑：留言落盘，不另起进程
    let f = fake(Cfg { mtime_ago: Some(3_000), remote_now: true, writes_again: true, ..Default::default() });
    let out = deliver(&f, Some(SID)).unwrap();
    assert!(out.note);
    assert!(out.key.is_none());
    // 刚被写过 → 等写入窗 → 二次采样仍有新写入 → 才留言
    assert_eq!(f.ops(), ["statuses", "session_stat", "session_stat", "append_user_message"]);
    let note = &f.args_of("append_user_message")[0];
    // 围栏寻址：{cwd,sid}，绝不传绝对路径（agent 文件面的安全口径）
    assert_eq!(note["cwd"], RCWD);
    assert_eq!(note["sid"], SID);
    assert_eq!(note["text"], "继续");
    assert!(note.get("file").is_none());
}

#[test]
fn old_agent_without_note_gives_actionable_error() {
    // 现网 agent（v5）没有留言 op：说清原因与出路，不把「op 不存在」甩给用户，
    // 更不绕过去硬起进程（双写同一 jsonl）
    let f = fake(Cfg { mtime_ago: Some(3_000), note: false, writes_again: true, ..Default::default() });
    // 设备 id 取现网真实长度（hosta / hostb 都是 5 字符）
    let err = deliver_as(&f, "hosta", Some(SID)).unwrap_err();
    assert!(err.error.contains("正被其他进程写入"), "{}", err.error);
    assert!(err.error.contains("不支持留言"), "{}", err.error);
    assert!(!err.error.contains("op `"), "{}", err.error);
    // 前端 toast 封顶 60 字（另加「远端发送失败: 」前缀）：出路不能被截掉
    assert!(err.error.chars().count() + 7 <= 60, "{}", err.error.chars().count());
    assert_eq!(f.ops(), ["statuses", "session_stat", "session_stat", "append_user_message"]);
    assert_eq!(err.device.map(|d| d.id), Some("hosta".into()));
}

#[test]
fn missing_remote_jsonl_refuses_to_send() {
    // 远端没有这个会话的记录：agent 已降级成全新会话——立刻停掉、不发。
    // 一条「继续」进了空白上下文＝放一个不知道前情的 agent 进项目
    let f = fake(Cfg { resume_dropped: true, ..Default::default() });
    let t0 = std::time::Instant::now();
    let err = deliver_as(&f, "hosta", Some(SID)).unwrap_err();
    assert!(err.error.contains("没有会话"), "{}", err.error);
    assert!(err.error.contains("未发送"), "{}", err.error);
    assert!(err.error.chars().count() + 7 <= 60, "{}", err.error.chars().count());
    // 等 init（statuses 里 live_sid 换成新会话 id）才停——正常退出码收场，
    // 不给 agent 留「按信号退出」的死条目
    assert_eq!(f.ops(), ["statuses", "session_stat", "start", "statuses", "stop"]);
    let start = &f.args_of("start")[0];
    assert_eq!(start["resume"], SID);
    assert_eq!(f.args_of("stop")[0]["key"], start["key"]);
    assert!(t0.elapsed() < Duration::from_secs(2), "init 一次就到不该真等: {:?}", t0.elapsed());
}

#[test]
fn degraded_process_is_stopped_even_if_init_never_shows() {
    // 等不到 init（启动卡死）也不留活进程：预算用完照停
    let f = fake(Cfg::default());
    let t0 = std::time::Instant::now();
    drop_degraded(&dev(f.port, "hosta"), "k-degraded", "ghost", Duration::from_millis(300));
    assert_eq!(f.ops(), ["statuses", "statuses", "stop"]);
    assert!(t0.elapsed() >= Duration::from_millis(300) && t0.elapsed() < Duration::from_secs(2));
    assert_eq!(f.args_of("stop")[0]["key"], "k-degraded");
}

#[test]
fn new_session_starts_without_resume() {
    // 远端目录里新建（sid 缺省）：不查进程表，不带 resume，不是留言
    let f = fake(Cfg::default());
    let out = deliver(&f, None).unwrap();
    assert!(!out.note);
    assert_eq!(f.ops(), ["start", "send"]);
    assert!(f.args_of("start")[0].get("resume").is_none());
}

#[test]
fn image_travels_with_the_message() {
    let img = crate::ccproc::ImageInput { media: "image/png".into(), data: "AAAA".into() };
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k", "live_sid": SID, "running": true })],
        ..Default::default()
    });
    deliver_with(&[dev(f.port, "d1")], "foreign-cwd", RCWD, Some(SID), "看图", &[img], &|_| {})
        .unwrap();
    assert_eq!(f.args_of("send")[0]["images"][0]["data"], "AAAA");
}

#[test]
fn exit_then_resend_waits_for_quiet_then_resumes() {
    // 受管进程停止/退出时 cc 写收尾行，jsonl 3s 前刚被写过——不是外部在写。
    // 等写入窗过去再采一次，没新写入就照常续发（hosta 实测「停掉马上重发」曾被误拦）
    let f = fake(Cfg { mtime_ago: Some(3_000), remote_now: true, ..Default::default() });
    let (out, asked) = deliver_timed(&f, Some(SID));
    assert!(out.is_ok(), "{out:?}");
    assert!(!out.unwrap().note);
    // 等的是「写入窗剩余部分」：3s 前写的 → 等 12s
    let asked = asked.expect("守卫应要求等待写入窗");
    assert!((10_500..=12_500).contains(&asked.as_millis()), "{asked:?}");
    assert_eq!(f.ops(), ["statuses", "session_stat", "session_stat", "start", "send"]);
    assert_eq!(f.args_of("start")[0]["resume"], SID);
}

// agent 复用已有条目／竞态降级／并列设备定归属／守卫时钟口径：用例体量大，独立文件
#[path = "remote_route_guard_tests.rs"]
mod guard;