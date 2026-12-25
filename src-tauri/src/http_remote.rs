//! 远程客户端通道（手机／平板）：与回环 MCP 通道并行的独立 server。
//! 0.0.0.0:17883..17892（dev 实例独走 17893..17898，端口写
//! ~/.cache/cchive/remote-port[-dev]），全部请求强制
//! token 鉴权（配置在 remote.rs），op 走白名单。op 分发复用 http.rs 的
//! dispatch（answer）。
//!
//! 事件桥不走 tiny_http：它的响应写出被 BufWriter 缓冲、只在读完 Reader 后
//! flush——SSE 流永不结束，帧会永远卡在缓冲里。事件桥用独立 TcpListener
//! 手写响应（每帧 flush），端口＝POST 端口＋１（占用则顺延），op conn_info
//! 告知客户端。

use crate::http::answer;
use serde_json::{json, Value};
use tauri::AppHandle;
use tiny_http::{Header, Method, Response, Server};

// ==================== 远程客户端通道（手机／平板）====================
// 与回环 MCP 通道并行的独立 server：0.0.0.0:17883..17892（dev 独立段，
// 端口写 ~/.cache/cchive/remote-port[-dev]），全部请求强制 token 鉴权，op 走白名单。
// GET /events 是 SSE 事件桥：把 Tauri 事件原样转发给远程前端的 listen 逻辑，
// 桌面与远程的事件驱动 UI 完全同构。

/// 远程端口段（避开回环段的 MCP）。dev 实例用 17893 起的独立段：手机
/// 客户端只扫 17883..=17892（remote_client 端口段探测），dev 绝不占生产
/// 段，先起的 dev 才不会劫持手机连接（2026-10-21 实锤：dev 抢 17883 的
/// LISTEN，生产 remote 失守）。与 http.rs 的 port/port-dev 同款 dev 分离。
fn remote_port_range() -> std::ops::Range<u16> {
    if tauri::is_dev() {
        17893..17900
    } else {
        17883..17893
    }
}
static REMOTE_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);
static REMOTE_SERVER: std::sync::OnceLock<std::sync::Arc<Server>> = std::sync::OnceLock::new();

/// 远程 op 白名单：读＋驱动＋答题＋留言。ui_call（远程注入桌面 webview 的 JS
/// 执行）与 hooks 管理绝不开；eval_result 无意义；其余管理类操作按需再放。
const REMOTE_OPS: &[&str] = &[
    // 读
    "projects",
    "side_groups",
    "side_groups_fast",
    "digest_groups",
    "find_session",
    "content_search",
    "read_session",
    // 增量跟随 + 尾锚（外部写入的主视图跟随）：远程同款增量，缺了会退化成
    // 每事件全量重读
    "follow_session",
    "session_tail",
    "active",
    "archived_get",
    "hook_status",
    "project_resources",
    "app_info",
    "read_text_file",
    // 驱动
    "statuses",
    "start",
    "start_configured",
    "send",
    "stop",
    "interrupt",
    "cancel_queued_message",
    "archive_set",
    // 命名空间对齐（2026-10-13）：前端 call 的 tauri command 真名——移动端
    // 曾因三名不在白名单静默缺数据（绿点/orphans/项目列表）
    "session_statuses",
    "orphan_statuses",
    "list_projects",
    "import",
    "save_dir",
    // 侧栏自定义分组（目录视图管理＋自定义目录管理）
    "dir_view_add",
    "dir_view_disband",
    "aggregate_siblings",
    "smart_create",
    "smart_remove",
    "smart_disband",
    "trash",
    "rewind_conversation",
    "rewind_files",
    // 答题／留言
    "pending_requests",
    "respond_ask",
    "respond_permission",
    "append_user_message",
    // 多设备任务指派（手机端同样可指派到任意设备）
    "device_list",
    "device_save",
    "device_remove",
    "dispatch_task",
    "dispatch_task_configured",
    // 会话委托/回拉（出门场景：手机长按委托、远端跟进、回拉）
    "delegate_session",
    "recall_session",
    "recall_project",
    "sync_project",
    "project_sync",
    "sync_status",
    "delegated_get",
    "delegated_set",
    // 完成提醒打/清（会话右键/组头目录菜单）
    "watch_set",
    "device_sessions",
    "device_session_tail",
    "device_send",
    "device_interrupt",
    // 会话消息路由（异机会话插话/追加；手机端同一份前端）
    "session_route",
    "session_send_remote",
    // 派发记录只读（MCP/界面派给设备的任务流水）
    "dispatch_log",
    "env_push",
    // 握手信息（SSE 端口）
    "conn_info",
];

pub fn remote_port() -> u16 {
    REMOTE_PORT.load(std::sync::atomic::Ordering::Relaxed)
}

/// 启动远程 server（幂等）。配置关闭或无 token 时是空操作；
/// 设置界面开开关时调用（lib.rs 启动时也会按配置拉起）。
pub fn spawn_remote(app: AppHandle) {
    let cfg = crate::remote::read_cfg();
    if !cfg.enabled || cfg.token.is_empty() {
        return;
    }
    if remote_port() != 0 {
        return; // 已在跑
    }
    register_event_bridge(&app);
    std::thread::spawn(move || {
        let mut server = None;
        let mut port = 0u16;
        let range = remote_port_range();
        for p in range.clone() {
            if let Ok(s) = Server::http(("0.0.0.0", p)) {
                server = Some(s);
                port = p;
                break;
            }
        }
        let Some(server) = server else {
            eprintln!("[cchive-remote] no free port in {range:?}");
            return;
        };
        let home = crate::paths::home_dir();
        if !home.as_os_str().is_empty() {
            let dir = home.join(".cache").join("cchive");
            let _ = std::fs::create_dir_all(&dir);
            // 端口文件 dev 写 remote-port-dev：与 http.rs 的 port/port-dev 同款
            // 分离，未来读该文件的客户端不会被 dev 实例覆盖劫持
            let name = if tauri::is_dev() {
                "remote-port-dev"
            } else {
                "remote-port"
            };
            let _ = std::fs::write(dir.join(name), port.to_string());
        }
        println!("[cchive-remote] listening on 0.0.0.0:{port}");
        REMOTE_PORT.store(port, std::sync::atomic::Ordering::Relaxed);
        let server = std::sync::Arc::new(server);
        let _ = REMOTE_SERVER.set(server.clone());
        spawn_sse(app.clone(), port + 1);
        loop {
            let Ok(req) = server.recv() else { break };
            let app2 = app.clone();
            std::thread::spawn(move || handle_remote(req, &app2));
        }
        // recv 返回 Err（stop_remote 的 unblock）：回归未监听态，可再次拉起
        REMOTE_PORT.store(0, std::sync::atomic::Ordering::Relaxed);
        let _ = std::fs::remove_file(
            std::path::Path::new(&crate::paths::home_str())
                .join(".cache")
                .join("cchive")
                .join(if tauri::is_dev() {
                    "remote-port-dev"
                } else {
                    "remote-port"
                }),
        );
    });
}

/// 停止远程 server（设置界面关开关）：unblock 打断 accept 循环
pub fn stop_remote() {
    if let Some(s) = REMOTE_SERVER.get() {
        s.unblock();
    }
}

/// 鉴权：Authorization: Bearer <token> 或 query ?token=（EventSource 无法自定义头）
fn remote_authed(req: &tiny_http::Request, token: &str) -> bool {
    if let Some(h) = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))
    {
        if h.value.as_str() == format!("Bearer {token}") {
            return true;
        }
    }
    req.url()
        .split(['?', '&'])
        .any(|kv| kv == format!("token={token}"))
}

fn handle_remote(mut req: tiny_http::Request, app: &AppHandle) {
    // CORS preflight 必须在鉴权前放行：webview 形态的远程客户端（Tauri android，
    // origin http://tauri.localhost）跨域 fetch 带 JSON／Authorization 头会先发
    // OPTIONS，而浏览器 preflight 不携带 Authorization——先鉴权则永远 401，
    // webview 客户端永远连不上（原生 OkHttp 不受影响）。OPTIONS 无业务语义，
    // token 仍由随后的真实请求强制。
    if req.method() == &Method::Options {
        let _ = req.respond(
            Response::from_string("")
                .with_status_code(204)
                .with_header(cors_header("Access-Control-Allow-Origin", "*"))
                .with_header(cors_header(
                    "Access-Control-Allow-Methods",
                    "POST, GET, OPTIONS",
                ))
                .with_header(cors_header(
                    "Access-Control-Allow-Headers",
                    "Authorization, Content-Type",
                ))
                // Private Network Access（Android 13+/WebView 13x+ 强制）：
                // WebView 页面（tauri.localhost＝local）fetch 私网地址（192.168.x
                // ＝private）会先发带 Access-Control-Request-Private-Network
                // 的预检，无此应答头整条 fetch 被 ERR_BLOCKED_BY_PNA 拦——
                // nc/浏览器可达但 app 内 fetch 永不到达的根因（2026-10-14
                // PLM110/Android 16/WebView 153 实锤）
                .with_header(cors_header("Access-Control-Allow-Private-Network", "true"))
                .with_header(cors_header("Access-Control-Max-Age", "86400")),
        );
        return;
    }
    let cors = cors_header("Access-Control-Allow-Origin", "*");
    let cfg = crate::remote::read_cfg();
    if !remote_authed(&req, &cfg.token) {
        let _ = req.respond(
            Response::from_string("unauthorized")
                .with_status_code(401)
                .with_header(Header::from_bytes("WWW-Authenticate", "Bearer").unwrap())
                .with_header(cors),
        );
        return;
    }
    if req.method() == &Method::Post {
        let mut body = String::new();
        let _ = req.as_reader().read_to_string(&mut body);
        // 白名单过滤：不开的 op 统一报「远程通道未开放」（与 unknown op 区分）
        let op = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|v| v.get("op").and_then(|o| o.as_str()).map(String::from))
            .unwrap_or_default();
        let resp = if REMOTE_OPS.contains(&op.as_str()) {
            answer(app, &body)
        } else {
            json!({ "ok": false, "error": format!("op `{op}` 未对远程通道开放") }).to_string()
        };
        let ct = Header::from_bytes("Content-Type", "application/json")
            .unwrap_or_else(|_| Header::from_bytes("Content-Type", "text/plain").unwrap());
        let _ = req.respond(
            Response::from_string(resp)
                .with_header(ct)
                .with_header(cors),
        );
        return;
    }
    let _ = req.respond(
        Response::from_string("method not allowed")
            .with_status_code(405)
            .with_header(cors),
    );
}

/// CORS 头构造（Header::from_bytes 对固定字面量不会失败，unwrap 直白）
fn cors_header(field: &str, value: &str) -> Header {
    Header::from_bytes(field, value).unwrap()
}

// ---------------- SSE 事件桥（独立 listener，每帧 flush）----------------

/// SSE 监听端口（POST 端口＋１起顺延；conn_info op 告知客户端）
static SSE_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

pub fn sse_port() -> u16 {
    SSE_PORT.load(std::sync::atomic::Ordering::Relaxed)
}

/// 每个活跃 SSE 连接的出口（id 用于 Drop 时从 fan-out 摘除自己）
static SSE_FANOUT: std::sync::OnceLock<
    std::sync::Mutex<Vec<(u64, std::sync::mpsc::Sender<String>)>>,
> = std::sync::OnceLock::new();

fn fanout() -> &'static std::sync::Mutex<Vec<(u64, std::sync::mpsc::Sender<String>)>> {
    SSE_FANOUT.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// 订阅桌面事件 → 广播给全部 SSE 连接（只在首个连接建立前注册一次）
fn register_event_bridge(app: &AppHandle) {
    use tauri::Listener;
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // 前端 listen 的全部事件名（useFeed／useCcEvents／App／useArchived／
        // 更新状态）。payload 即 emit 时序列化的 JSON，远程端 JSON.parse 后
        // 与桌面同构
        for name in [
            "cc://evt",
            "proc_changed",
            "activity_changed",
            "store_changed",
            "orphans_changed",
            "archived_changed",
            "delegated_changed",
            "watch_changed",
            "completion-notify",
            "dispatch_log_changed",
            "jsonl_written",
            "updater_changed",
        ] {
            app.listen(name, move |ev| {
                let frame = format!("event: {}\ndata: {}\n\n", name, ev.payload());
                fanout()
                    .lock()
                    .unwrap()
                    .retain(|(_, tx)| tx.send(frame.clone()).is_ok());
            });
        }
    });
}

/// SSE 独立监听：手写 HTTP 响应头＋逐帧写出（写后即 flush，无缓冲滞留）。
/// 从 start 起找首个空闲端口（通常＝POST 端口＋１）。
fn spawn_sse(app: AppHandle, start: u16) {
    register_event_bridge(&app);
    std::thread::spawn(move || {
        let mut listener = None;
        for p in start..=17999u16 {
            if let Ok(l) = std::net::TcpListener::bind(("0.0.0.0", p)) {
                listener = Some((l, p));
                break;
            }
        }
        let Some((listener, port)) = listener else {
            eprintln!("[cchive-remote] no free SSE port from {start}");
            return;
        };
        println!("[cchive-remote] sse listening on 0.0.0.0:{port}");
        SSE_PORT.store(port, std::sync::atomic::Ordering::Relaxed);
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            std::thread::spawn(move || serve_sse(stream));
        }
        SSE_PORT.store(0, std::sync::atomic::Ordering::Relaxed);
    });
}

fn serve_sse(mut stream: std::net::TcpStream) {
    use std::io::{BufRead, BufReader, Write};
    // 请求行＋头必须从同一个 BufReader 读：reader 的预读缓冲会吸走整个请求，
    // 换 clone 的 fd 再读将永远阻塞（curl 症状＝连接挂起零字节）
    let req_line = {
        let mut reader = BufReader::new(&mut stream);
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            return;
        }
        let mut h = String::new();
        loop {
            h.clear();
            match reader.read_line(&mut h) {
                Ok(0) => break,
                Ok(_) if h.trim().is_empty() => break,
                Ok(_) => continue,
                Err(_) => return,
            }
        }
        line
    };
    let cfg = crate::remote::read_cfg();
    let url = req_line.split(' ').nth(1).unwrap_or("");
    if !(url
        .split(['?', '&'])
        .any(|kv| kv == format!("token={}", cfg.token)))
    {
        let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\n";
    if stream.write_all(head).is_err() || stream.flush().is_err() {
        return;
    }
    // 连接即写首帧：客户端立刻确认流已建立（顺带验证写通）
    if stream.write_all(b": connected\n\n").is_err() || stream.flush().is_err() {
        return;
    }
    static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    fanout().lock().unwrap().push((id, tx));
    // 连接结束（写失败＝客户端断开）即从 fan-out 摘除
    loop {
        let frame = match rx.recv_timeout(std::time::Duration::from_secs(15)) {
            Ok(f) => f,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => ": ping\n\n".to_string(),
            Err(_) => break,
        };
        if stream.write_all(frame.as_bytes()).is_err() || stream.flush().is_err() {
            break;
        }
    }
    fanout().lock().unwrap().retain(|(i, _)| *i != id);
}
