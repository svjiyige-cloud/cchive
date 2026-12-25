//! MCP 后端：localhost HTTP 分发层（127.0.0.1，端口写 ~/.cache/cchive/port）。
//! MCP server（mcp/dist/index.js，npm 包 @unified-service/cchive-mcp）是薄封装，
//! 所有业务逻辑都在这里复用 Rust 侧
//! 既有函数——UI 与 MCP 共用同一套状态（MCP 发消息 → 前端事件同步更新）。
//! 仅绑定回环地址；操作限定会话管理与订阅管理。
//!
//! 远程客户端（手机）走本文件下半部的远程 server：0.0.0.0 独立端口段＋
//! Bearer token 鉴权＋op 白名单＋SSE 事件桥（把 Tauri 事件转发给远程 UI，
//! 远程前端的事件驱动逻辑与桌面完全同构）。配置在 remote.rs。

use crate::{
    activity, ask, ccproc, chatlog, completion, delegate, device_ops, devices, digest,
    dispatch_log, env_push, hooks, project_sync, recall, resources, search, store, subs, updater,
};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tiny_http::{Header, Method, Response, Server};

const PORT_RANGE: std::ops::Range<u16> = 7783..7800;
static HTTP_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

/// ui_call 的结果回传通道（webview eval 单向，结果由 JS fetch 回 eval_result）
static EVAL_RESULTS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::mpsc::Sender<String>>>,
> = std::sync::OnceLock::new();

fn eval_results(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, std::sync::mpsc::Sender<String>>> {
    EVAL_RESULTS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let mut server = None;
        let mut port = 0u16;
        for p in PORT_RANGE {
            if let Ok(s) = Server::http(("127.0.0.1", p)) {
                server = Some(s);
                port = p;
                break;
            }
        }
        let Some(server) = server else {
            eprintln!("[cchive-http] no free port in {PORT_RANGE:?}");
            return;
        };
        let home = crate::paths::home_dir();
        if !home.as_os_str().is_empty() {
            let dir = home.join(".cache").join("cchive");
            let _ = std::fs::create_dir_all(&dir);
            // dev 实例写 port-dev、生产写 port：两实例并存时 MCP 的默认通道
            // （port）不被 dev 覆盖劫持——「tauri dev 打断运行中实例的 MCP」
            // 的根治点。要连 dev 实例的会话在 MCP 侧配 CCHIVE_PORT_FILE=port-dev
            let name = if tauri::is_dev() { "port-dev" } else { "port" };
            let _ = std::fs::write(dir.join(name), port.to_string());
        }
        println!("[cchive-http] listening on 127.0.0.1:{port}");
        HTTP_PORT.store(port, std::sync::atomic::Ordering::Relaxed);
        // 每请求一线程：ui_call 会阻塞等 webview 回传，若同线程 accept 会自锁
        let server = std::sync::Arc::new(server);
        loop {
            let Ok(req) = server.recv() else { break };
            let app2 = app.clone();
            std::thread::spawn(move || handle(req, &app2));
        }
    });
}

fn handle(mut req: tiny_http::Request, app: &AppHandle) {
    // CORS：webview（origin localhost:1420 / tauri）回传结果需要跨源放行
    let cors = |mut r: Response<std::io::Cursor<Vec<u8>>>| {
        for (k, v) in [
            ("Access-Control-Allow-Origin", "*"),
            ("Access-Control-Allow-Methods", "POST, OPTIONS"),
            ("Access-Control-Allow-Headers", "Content-Type"),
        ] {
            if let Ok(h) = Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                r = r.with_header(h);
            }
        }
        r
    };
    if req.method() == &Method::Options {
        let _ = req.respond(cors(Response::from_string("").with_status_code(204)));
        return;
    }
    if req.method() != &Method::Post {
        let _ = req.respond(Response::from_string("method not allowed").with_status_code(405));
        return;
    }
    let mut body = String::new();
    let _ = req.as_reader().read_to_string(&mut body);
    let resp = answer(app, &body);
    let ct = Header::from_bytes("Content-Type", "application/json")
        .unwrap_or_else(|_| Header::from_bytes("Content-Type", "text/plain").unwrap());
    let _ = req.respond(cors(Response::from_string(resp).with_header(ct)));
}

/// POST 主体：解析 {op, args} → dispatch → {ok, data} 信封（回环与远程共用）
pub(crate) fn answer(app: &AppHandle, body: &str) -> String {
    match serde_json::from_str::<Value>(body) {
        Ok(v) => {
            let op = v
                .get("op")
                .and_then(|o| o.as_str())
                .unwrap_or_default()
                .to_string();
            let args = v.get("args").cloned().unwrap_or(Value::Null);
            match dispatch(app, &op, &args) {
                Ok(data) => json!({ "ok": true, "data": data }).to_string(),
                Err(e) => json!({ "ok": false, "error": e }).to_string(),
            }
        }
        Err(e) => json!({ "ok": false, "error": format!("bad json: {e}") }).to_string(),
    }
}

/// op 参数里的字符串数组（ids 之类）
pub(crate) fn str_vec(a: &Value, k: &str) -> Vec<String> {
    a.get(k)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn s(a: &Value, k: &str) -> String {
    a.get(k)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string()
}

/// op 面的 images 参数解析（send／session_send_remote／append_user_message 共用）：
/// 缺省/坏值归空集——不带图的旧调用方行为不变
fn arg_images(a: &Value) -> Vec<ccproc::ImageInput> {
    serde_json::from_value(a.get("images").cloned().unwrap_or(Value::Null)).unwrap_or_default()
}

pub(crate) fn dispatch(app: &AppHandle, op: &str, a: &Value) -> Result<Value, String> {
    // 闲置销毁链路的 debug 验证口（release/移动端不编译）：dev_test_idle=
    // 隐藏+起计时（等价点 X）；dev_test_recall=唤起（等价托盘点击，窗口已
    // 销毁时走 ensure_main 冷建）
    #[cfg(all(debug_assertions, desktop))]
    match op {
        "dev_test_idle" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
            crate::winidle::arm(app);
            return Ok(json!({ "armed": true }));
        }
        "dev_test_recall" => {
            crate::winidle::ensure_main(app);
            return Ok(json!({ "recalled": true }));
        }
        _ => {}
    }
    match op {
        // ---- 多设备任务指派（devices.rs；本机投递复用下方 start/send 分支）----
        "device_list" => Ok(devices::device_list_inner()),
        "device_save" => devices::device_save_inner(a),
        "device_remove" => devices::device_remove_inner(&s(a, "id")),
        // 派发记录（dispatch_task/device_send/delegate 的落盘，单一数据源）
        "dispatch_log" => Ok(dispatch_log::list_inner()),
        "dispatch_task" | "dispatch_task_configured" => {
            let (cwd, text, dev) = (s(a, "cwd"), s(a, "text"), s(a, "device"));
            let resume = a.get("resume").and_then(|v| v.as_str()).map(String::from);
            let from = a.get("from").and_then(|v| v.as_str()).map(String::from);
            devices::dispatch_task_inner(app, &cwd, &text, &dev, resume, from.as_deref(), crate::execution::Execution::from_args(a)?)
        }
        // ---- 会话委托/回拉＋远端跟进（delegate.rs 编排层）----
        "delegate_session" => {
            let (sid, dev) = (s(a, "sid"), s(a, "device"));
            let message = a.get("message").and_then(|v| v.as_str()).map(String::from);
            delegate::delegate_session_inner(app, &sid, &dev, message)
        }
        "recall_session" => {
            let sid = s(a, "sid");
            let device = a.get("device").and_then(|v| v.as_str()).map(String::from);
            let stop_remote = a.get("stopRemote").and_then(|v| v.as_bool()).unwrap_or(true);
            let cwd_hint = a.get("cwd").and_then(|v| v.as_str()).map(String::from);
            recall::recall_session_inner(app, &sid, device, stop_remote, cwd_hint)
        }
        "sync_project" => {
            // v5 起编排「代码＋会话」（code 缺省 true；false 时与旧会话同步等价）
            let code = a.get("code").and_then(|v| v.as_bool()).unwrap_or(true);
            let force = a.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            let mode = s(a, "mode");
            project_sync::sync_all_inner(&s(a, "device"), &s(a, "cwd"), code, force, &mode)
        }
        // 手动代码同步（tar 全量 / git GitHub 拉取两形态＋指纹门控；force 跳过门控）
        "project_sync" => {
            let force = a.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            let mode = s(a, "mode");
            project_sync::project_sync_inner(&s(a, "device"), &s(a, "cwd"), force, &mode)
        }
        // 同步状态面（订阅目录 × 设备的逐项目门控判定；同步对话框数据源）
        "sync_status" => project_sync::sync_status_inner(&s(a, "device")),
        // 远端（agent）会话完成事件落盘（cchive-agent.mjs 的 result 帧/exit 处
        // 经回环通道推来；字段白名单在 completion::accept_remote 内收紧）
        "completion_event" => completion::accept_remote(Some(app), a),
        // 远端 agent 的回环请求：本机 dispatch 落远端时项目目录缺失，请 Mac
        // 推代码（device＝请求方设备 id；cwd 恒 Mac 视角——agent 侧 toMacCwd 换算）
        "project_sync_out" => {
            let force = a.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            project_sync::project_sync_inner(&s(a, "device"), &s(a, "cwd"), force, "")
        }
        "recall_project" => recall::recall_project_inner(app, &s(a, "cwd"), &s(a, "device")),
        "device_sessions" => {
            let dev = s(a, "device");
            let cwd = a.get("cwd").and_then(|v| v.as_str()).map(String::from);
            device_ops::device_sessions_inner(&dev, cwd)
        }
        "device_session_tail" => {
            let (dev, cwd, sid) = (s(a, "device"), s(a, "cwd"), s(a, "sid"));
            let n = a.get("n").and_then(|v| v.as_u64()).unwrap_or(20);
            device_ops::device_session_tail_inner(&dev, &cwd, &sid, n)
        }
        // 会话归属判定（异机会话桌面插话）：本机 local=true，异机带设备信息
        "session_route" => {
            crate::remote_route::session_route_inner(&s(a, "cwd"), a.get("sid").and_then(|v| v.as_str()))
        }
        "session_send_remote" => {
            let sid = a.get("sid").and_then(|v| v.as_str()).map(String::from);
            let images = arg_images(a);
            crate::remote_route::session_send_remote_inner(
                app,
                &s(a, "cwd"),
                sid.as_deref(),
                &s(a, "text"),
                &images,
            )
        }
        "device_send" => {
            let (dev, sid, text) = (s(a, "device"), s(a, "sid"), s(a, "text"));
            device_ops::device_send_inner(Some(app), &dev, &sid, &text)
        }
        "device_interrupt" => device_ops::device_interrupt_inner(&s(a, "device"), &s(a, "sid")),
        "env_push" => {
            let force = a.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            env_push::env_push_inner(&s(a, "device"), force)
        }
        // ---- 会话数据 ----
        "projects" => serde_json::to_value(store::scan_groups()).map_err(|e| e.to_string()),
        "side_groups" => serde_json::to_value(subs::side_data_inner()).map_err(|e| e.to_string()),
        // 会话总结段（digest 视图）：订阅集合的回合收尾总结，项目→会话→轮次
        "digest_groups" => {
            serde_json::to_value(digest::digest_groups_inner()).map_err(|e| e.to_string())
        }
        "side_groups_fast" => {
            serde_json::to_value(subs::side_data_fast_inner()).map_err(|e| e.to_string())
        }
        "find_session" => serde_json::to_value(store::find_session_by_id_inner(s(a, "id")))
            .map_err(|e| e.to_string()),
        // 会话内容深入搜索（全局搜索第三级，人工触发）：订阅集合流式扫描
        "content_search" => serde_json::to_value(search::content_search_inner(&s(a, "q")))
            .map_err(|e| e.to_string()),
        "read_session" => {
            let f = s(a, "file");
            serde_json::to_value(chatlog::read_session_inner(f)?).map_err(|e| e.to_string())
        }
        // 增量跟随 + 尾锚（主视图外部写入跟随链路）：远程手机端同款走增量，
        // 不加的话前端 follow 每次失败都退回全量重读
        "session_tail" => {
            serde_json::to_value(chatlog::session_tail_inner(&s(a, "file"))?)
                .map_err(|e| e.to_string())
        }
        "follow_session" => {
            let offset = a.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
            let tail = a.get("tail_uuid").and_then(|v| v.as_str()).map(String::from);
            serde_json::to_value(chatlog::follow_session_inner(&s(a, "file"), offset, tail)?)
                .map_err(|e| e.to_string())
        }
        "active" => {
            // 滞回判定（与 UI 绿点同口径）：15s 内有写入 → 活跃；亮过 60s 内保持；
            // 异机会话额外取设备 agent 的实时状态（remote_activity，见 activity::active_ids）
            let files: Vec<String> = a
                .get("files")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "ids": activity::active_ids(&files) }))
        }
        "hook_status" => Ok(json!({ "installed": hooks::hook_installed_at_inner() })),
        // 项目资源只读清单（ProjectResources 与输入框斜杠补全共用；远程也放行）
        "project_resources" => resources::project_resources_inner(&s(a, "cwd")),
        // 资源内容读取：路径围栏在 resources::read_text_file 内（仅 ~/.claude
        // 与项目子树），只读无害——远程平板查看 CLAUDE.md／记忆同款放行
        "read_text_file" => {
            tauri::async_runtime::block_on(resources::read_text_file(s(a, "path"), s(a, "cwd")))
                .map(|text| Value::String(text))
        }
        // ---- 工作区目录预建（2026-11-15 collector_e73b6b03「没有目录就建」）----
        // hosta/成员机 cchive-agent 投 Mac 前经回环通道调用：Mac 侧把 cwd
        // 建出来（create_dir_all 幂等，已存在无害）。家目录围栏内放行——
        // 项目目录的「缺失请 Mac 推代码」语义在 agent 侧（~/projects 围栏不走
        // 本 op），这里只做 mkdir，不碰已存在内容。
        "ensure_dir" => {
            let p = s(a, "path");
            let raw = std::path::Path::new(&p);
            if p.is_empty() || !raw.is_absolute() {
                return Err(format!("ensure_dir: path 须为绝对路径（得到 {p:?}）"));
            }
            let home = crate::paths::home_dir();
            // 折叠 ./ 与 ../（防 ../.. 越界写），结果必须仍在 home 内且不是 home 本身
            let mut norm = std::path::PathBuf::from("/");
            for c in raw.components() {
                match c {
                    std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
                    | std::path::Component::CurDir => {}
                    std::path::Component::ParentDir => {
                        norm.pop();
                    }
                    std::path::Component::Normal(seg) => norm.push(seg),
                }
            }
            if !norm.starts_with(&home) || norm == home {
                return Err(format!("ensure_dir: {p} 越出家目录围栏"));
            }
            std::fs::create_dir_all(&norm).map_err(|e| format!("ensure_dir: {e}"))?;
            Ok(json!({ "path": norm.to_string_lossy().into_owned() }))
        }
        // 回退（/rewind 等价物）：会话截断＋代码快照回滚
        "rewind_conversation" => {
            chatlog::rewind_conversation_inner(&s(a, "file"), &s(a, "uuid")).map(|_| Value::Null)
        }
        "rewind_files" => {
            let (cwd, file, uuid) = (s(a, "cwd"), s(a, "file"), s(a, "uuid"));
            ccproc::rewind_files_inner(&cwd, &file, &uuid).map(|msg| json!({ "message": msg }))
        }
        "hook_install" => hooks::hook_install_inner().map(|_| Value::Null),
        "hook_remove" => hooks::hook_remove_inner().map(|_| Value::Null),
        // ---- 订阅管理 ----
        "archived_get" => Ok(json!({ "ids": subs::get_subs().archived })),
        // 订阅白名单全量对账：把已订阅目录下磁盘存在、勾选漏掉的会话补回来
        // （断供修复入口——同步/停机/漏事件期间丢的会话；显式取消的也会回来，
        //  属用户主动触发的修复动作）
        "resync_subscriptions" => {
            let added = crate::whitelist::reconcile_dir_sessions(false);
            if added > 0 {
                crate::watcher::emit_store_changed(&app);
            }
            Ok(json!({ "added": added }))
        }
        // 远程客户端握手信息：POST 端口已通即可问 SSE 端口（http_remote.rs 的独立 listener）
        "conn_info" => Ok(json!({ "sse_port": crate::http_remote::sse_port() })),
        // Agent→手机通知（MCP phone_notify）：Worker KV 中转，Android 常驻
        // 看护轮询取件（响铃＋系统通知）
        "phone_notify" => {
            let body = a
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            crate::webfetch::phone_notify_inner(s(a, "title"), body).map(|_| Value::Null)
        }
        // 应用信息（远程面板只读展示）：当前版本＋最近一次检查到的最新版
        "app_info" => updater::app_info_inner(app),
        "archive_set" => {
            let ids: Vec<String> = a
                .get("ids")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let archived = a.get("archived").and_then(|v| v.as_bool()).unwrap_or(true);
            let ids_out = subs::set_archived(ids, archived);
            // 通知前端同步（mcp 修改 → UI 侧栏即时刷新）
            let _ = app.emit("archived_changed", ());
            Ok(json!({ "ids": ids_out }))
        }
        "delegated_get" => Ok(serde_json::to_value(subs::read_subs().delegated)
            .map_err(|e| e.to_string())?),
        // 委托标记打/清（mcp 修正入口；devices.rs 的 delegate/recall 也经 set_delegated 落库）
        "delegated_set" => {
            let ids: Vec<String> = a
                .get("ids")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let delegated = a.get("delegated").and_then(|v| v.as_bool()).unwrap_or(false);
            let device = a.get("device").and_then(|v| v.as_str()).map(String::from);
            let device_name = a.get("deviceName").and_then(|v| v.as_str()).map(String::from);
            let out = subs::set_delegated(ids, delegated, device, device_name);
            let _ = app.emit("delegated_changed", ());
            serde_json::to_value(&out).map_err(|e| e.to_string())
        }
        // 完成提醒打/清（手机端会话右键/组头菜单；桌面本地走 set_watch 命令）
        "watch_set" => {
            let out = subs::set_watch(
                s(a, "kind"),
                s(a, "value"),
                a.get("on").and_then(|v| v.as_bool()).unwrap_or(true),
            );
            // 外部修改 → 全端 UI 同步（桌面 invoke 直连时由 toggleWatch 返回值
            // 校准，不经这里；广播幂等，双写无害）
            use tauri::Emitter as _;
            let _ = app.emit("watch_changed", &out);
            Ok(serde_json::to_value(&out).map_err(|e| e.to_string())?)
        }
        "import" => {
            let text = s(a, "text");
            serde_json::to_value(subs::import_sessions_inner(text)).map_err(|e| e.to_string())
        }
        "save_dir" => {
            let cwd = s(a, "cwd");
            let ids: Vec<String> = a
                .get("sessionIds")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            // 同步 command（无 State），直接调用即可
            serde_json::to_value(subs::save_dir_sub(cwd, ids)).map_err(|e| e.to_string())
        }
        // ---- 侧栏自定义分组（远程入口，实现在 smartdirs；广播 store_changed）----
        "dir_view_add" => crate::smartdirs::http_dir_view_add(a, app),
        "dir_view_disband" => crate::smartdirs::http_dir_view_disband(a, app),
        "aggregate_siblings" => crate::smartdirs::http_aggregate_siblings(a, app),
        "smart_create" => crate::smartdirs::http_smart_create(a, app),
        "smart_remove" => crate::smartdirs::http_smart_remove(a, app),
        "smart_disband" => crate::smartdirs::http_smart_disband(a, app),
        // ---- 删除（回收站）----
        "trash" => {
            let files: Vec<String> = a
                .get("files")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            tauri::async_runtime::block_on(store::trash_sessions(files)).map(|n| json!(n))
        }
        // ---- 进程控制 ----
        "statuses" => {
            let st = app.state::<ccproc::Procs>();
            let ah = app.clone();
            tauri::async_runtime::block_on(async move { ccproc::session_statuses(ah, st).await })
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        // ── 命名空间对齐（2026-10-13）：前端 call() 桌面走 tauri command 名、
        // 远程走 http op 名，两套名各自演化——移动端曾因三名错位
        // （list_projects/session_statuses/orphan_statuses 不在白名单）静默
        // 缺数据（绿点/orphans/项目列表全空），catch 掩盖了根因。别名直用
        // command 同一实现，保持语义一致 ──
        "session_statuses" => {
            let st = app.state::<ccproc::Procs>();
            let ah = app.clone();
            tauri::async_runtime::block_on(async move { ccproc::session_statuses(ah, st).await })
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        "orphan_statuses" => {
            let orph = app.state::<activity::Orphans>();
            tauri::async_runtime::block_on(async move { activity::orphan_statuses(orph).await })
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        "list_projects" => {
            tauri::async_runtime::block_on(async move { store::list_projects().await })
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        "start" | "start_configured" => {
            let execution = crate::execution::Execution::from_args(a)?;
            let st = app.state::<ccproc::Procs>();
            let orph = app.state::<activity::Orphans>();
            let key = s(a, "key");
            let cwd = s(a, "cwd");
            let resume = a.get("resume").and_then(|v| v.as_str()).map(String::from);
            let mode = a
                .get("permissionMode")
                .and_then(|v| v.as_str())
                .map(String::from);
            let auto_archive = a.get("autoArchive").and_then(|v| v.as_bool());
            // 分发来源（MCP 带 CCHIVE_SID 的调用方标识）→ 子会话关联主会话
            let from = a.get("from").and_then(|v| v.as_str()).map(String::from);
            // 显式渠道（"default"/名字；缺省走偏好与自动溢出）
            let provider = a.get("provider").and_then(|v| v.as_str()).map(String::from);
            tauri::async_runtime::block_on(async move {
                ccproc::start_session(app.clone(), st, orph, key, cwd, resume, mode, auto_archive, from, provider, execution)
                    .await
            })
        }
        "send" => {
            let st = app.state::<ccproc::Procs>();
            let orph = app.state::<activity::Orphans>();
            let key = s(a, "key");
            let text = s(a, "text");
            let uuid = a.get("uuid").and_then(|v| v.as_str()).map(String::from);
            let images = arg_images(a);
            let text_in = text.clone();
            let key_in = key.clone();
            let uuid_in = uuid.clone();
            let r = tauri::async_runtime::block_on(async move {
                ccproc::send_message(app.clone(), st, orph, key_in, text_in, uuid_in, Some(images))
                    .await
            });
            // 注入成功即通知前端乐观回显（外部 agent 反馈 → 人盯会话场景，
            // 不等 jsonl 落盘与轮询；当前视图立即上屏，其它视图至少刷侧栏排序）。
            // /provider 走切换链路（回显/切换事件自带反馈），不做消息回显
            if r.is_ok() && !ccproc::is_provider_cmd(&text) {
                ccproc::emit(
                    app,
                    &key,
                    &None,
                    "inject",
                    json!({ "text": text, "uuid": uuid }),
                );
            }
            r.map(|_| Value::Null)
        }
        // 撤回队列里还没被消费的用户消息（召回编辑）
        "cancel_queued" => {
            let st = app.state::<ccproc::Procs>();
            let key = s(a, "key");
            let uuid = s(a, "uuid");
            tauri::async_runtime::block_on(async move {
                ccproc::cancel_queued_message(st, key, uuid).await
            })
            .map(|_| Value::Null)
        }
        "stop" => {
            let st = app.state::<ccproc::Procs>();
            let key = s(a, "key");
            tauri::async_runtime::block_on(async move { ccproc::stop_session(st, key).await })
                .map(|_| Value::Null)
        }
        "interrupt" => {
            let st = app.state::<ccproc::Procs>();
            let key = s(a, "key");
            tauri::async_runtime::block_on(async move { ccproc::interrupt_session(st, key).await })
                .map(|_| Value::Null)
        }
        // ---- 答题／权限应答（远程客户端与 MCP 共用；实现即 ask.rs 的 command）----
        "pending_requests" => {
            let st = app.state::<ccproc::Procs>();
            let key = s(a, "key");
            tauri::async_runtime::block_on(async move { ask::pending_requests(st, key).await })
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        "respond_ask" => {
            let st = app.state::<ccproc::Procs>();
            let key = s(a, "key");
            let request_id = s(a, "request_id");
            let answers = a.get("answers").cloned();
            let response = a.get("response").and_then(|v| v.as_str()).map(String::from);
            tauri::async_runtime::block_on(async move {
                ask::respond_ask(st, app.clone(), key, request_id, answers, response).await
            })
            .map(|_| Value::Null)
        }
        "respond_permission" => {
            let st = app.state::<ccproc::Procs>();
            let key = s(a, "key");
            let request_id = s(a, "request_id");
            let allow = a.get("allow").and_then(|v| v.as_bool()).unwrap_or(false);
            let updated = a.get("updated_input").cloned();
            tauri::async_runtime::block_on(async move {
                ccproc::respond_permission(st, app.clone(), key, request_id, allow, updated).await
            })
            .map(|_| Value::Null)
        }
        // ---- 留言（不启动进程的追加：外部会话写入中时，手机端发送走这里）----
        "append_user_message" => {
            let file = s(a, "file");
            let text = s(a, "text");
            let images = arg_images(a);
            tauri::async_runtime::block_on(async move {
                chatlog::append_user_message(file, text, Some(images)).await
            })
            .map(|_| Value::Null)
        }
        // ---- UI 驱动：webview 内执行任意 JS，结果回传（自动化测试/调试，替代坐标点击）----
        "ui_call" => {
            let Some(w) = app.get_webview_window("main") else {
                return Err("no webview".into());
            };
            let code = s(a, "code");
            let id = format!(
                "e{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            );
            let (tx, rx) = std::sync::mpsc::channel::<String>();
            eval_results().lock().unwrap().insert(id.clone(), tx);
            let port = HTTP_PORT.load(std::sync::atomic::Ordering::Relaxed);
            let js = format!(
                "window.__cchiveCall && window.__cchiveCall({}, {}, \"http://127.0.0.1:{port}\")",
                serde_json::to_string(&id).unwrap_or_default(),
                serde_json::to_string(&code).unwrap_or_default(),
            );
            if let Err(e) = w.eval(&js) {
                eval_results().lock().unwrap().remove(&id);
                return Err(e.to_string());
            }
            let result = rx
                .recv_timeout(std::time::Duration::from_secs(8))
                .map_err(|e| {
                    eval_results().lock().unwrap().remove(&id);
                    format!("ui_call 超时/失败: {e}（__cchiveCall 未注入？）")
                })?;
            serde_json::from_str::<Value>(&result).map_err(|e| format!("ui_call 结果解析失败: {e}"))
        }
        "eval_result" => {
            // webview 回传：{id, result:{result, error}}
            let id = s(a, "id");
            let payload = json!({ "result": a.get("result"), "error": a.get("error") });
            if let Some(tx) = eval_results().lock().unwrap().remove(&id) {
                let _ = tx.send(payload.to_string());
            }
            Ok(Value::Null)
        }
        other => Err(format!("unknown op: {other}")),
    }
}
