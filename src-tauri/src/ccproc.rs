//! claude CLI 子进程管理：
//! - 按需启动（发消息时若进程不存在则 `claude --resume <sid>` 拉起）
//! - stream-json 双向流：stdin 写用户消息，stdout 逐行事件转发前端
//! - 权限请求（control_request）转发前端，前端点 Allow/Deny 后回写 control_response
//! - 5 分钟无活动（无输入且无输出）自动 kill，聊天记录本身在 jsonl 里已持久化
//! - 进程生命周期通过 activity 的注册表跨 app 存续：崩溃/强退后重启可识别孤儿，
//!   resume 前有守卫防双进程同写

use crate::execution::Execution;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

pub const EVT: &str = "cc://evt";
pub(crate) const IDLE_KILL: Duration = Duration::from_secs(5 * 60);
const REAP_INTERVAL: Duration = Duration::from_secs(10);
/// 自动允许计划提交（ExitPlanMode）：默认关，「计划不经人审自动放行」是产品开关。
/// 仅作用于 CCHive 拉起的会话，不动用户全局 ~/.claude/settings.json
static AUTO_EXIT_PLAN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 全自动放行工具权限请求：默认开。对齐官方 CLI「批计划后选全自动」的心智——
/// bypassPermissions 进程上正常调用不走 can_use_tool，到达即意味着 plan 收紧
/// 等特殊场景（如计划期判不了副作用的 Bash），直接放行保持全自动体验；
/// AskUserQuestion（答问）与 ExitPlanMode（批计划）仍走人工卡片
static AUTO_TOOLS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

#[tauri::command]
pub fn set_auto_tools(enabled: bool) {
    AUTO_TOOLS.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
pub fn set_auto_exit_plan(enabled: bool) {
    AUTO_EXIT_PLAN.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

pub struct ProcHandle {
    pub execution: Option<Execution>,
    pub key: String,
    pub cwd: String,
    pub pid: u32, // child.id() 在进程退出后变 None，spawn 后立即捕获
    pub live_sid: Mutex<Option<String>>,
    pub stdin: Mutex<tokio::process::ChildStdin>,
    pub child: Mutex<Child>,
    pub last_active: Mutex<Instant>,
    /// 上个 turn 的完结时刻（stdout result 帧）——回收计时的唯一锚点：
    /// turn 进行中（None）永不回收（长工具调用安全，2026-10-12 定案：
    /// 事件驱动取代「静默时长猜测」）；新用户消息写入即置回 None
    pub turn_done_at: Mutex<Option<Instant>>,
    /// 待响应的权限请求 request_id → 原始请求
    pub perms: Mutex<HashMap<String, Value>>,
    /// 任务完成后自动归档（进程退出汇聚点执行，协议层闭环）
    pub auto_archive: bool,
    /// 本会话的溢出 provider 名（None＝默认渠道，继承 settings.json）——
    /// 满载选路时定死；计数下一轮选路用
    pub provider: Option<String>,
    /// 启动时的权限模式：bypassPermissions 进程上到达 can_use_tool 的工具
    /// 请求必然来自 plan 收紧等特殊场景，配合 AUTO_TOOLS 判定全自动放行
    pub mode: String,
}

#[derive(Serialize, Clone)]
pub struct ProcStatus {
    pub execution: Option<Execution>,
    pub key: String,
    pub live_sid: Option<String>,
    pub cwd: String,
    pub running: bool,
    pub idle_secs: u64,
    pub kill_in_secs: i64,
    pub pending_perms: usize,
    /// turn 进行中（turn_done_at=None，回收器同一口径）：前端 generating
    /// 的对齐源——外部发起的 turn（路由派发/agent 注入/队列消费）没有本 UI
    /// 发送动作置位，靠快照＋turn 边界广播兜正（旧远端缺省 undefined＝false）
    pub turn_running: bool,
    /// 溢出 provider 名（None＝默认渠道）——前端 badge 用
    pub provider: Option<String>,
}

pub type Procs = Arc<Mutex<HashMap<String, Arc<ProcHandle>>>>;

pub fn new_state() -> Procs {
    Arc::new(Mutex::new(HashMap::new()))
}

/// 组杀兜底：会话结束后清掉 cc 生前启动的整个进程组（spawn 用
/// process_group(0)，pgid＝cc pid，子进程默认同组）。先 TERM 优雅、
/// 2s 后 KILL 收尾；组已空时 kill 返回非零，静默即可。
/// 主动脱离进程组的进程（setsid／nohup／disown）天然豁免——这是留给
/// 「想让 dev server 跨会话存活」这类特殊情况的口子。
/// 后台线程执行，不阻塞调用路径（EOF 清理／stop／reaper 都是 async 上下文）
pub fn kill_group_graceful(pid: u32) {
    if pid == 0 {
        return;
    }
    std::thread::spawn(move || {
        #[cfg(windows)]
        {
            // Windows 无进程组：taskkill /T 杀整棵进程树（cc 生前 spawn 的
            // 子进程全在内）；/F 直接终结合——不带 /F 的 WM_CLOSE 只对有
            // 窗口的进程有效，console 子树收不到
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .output();
        }
        #[cfg(not(windows))]
        {
            let killpg = |sig: &str| {
                let _ = std::process::Command::new("kill")
                    .args([sig, &format!("-{pid}")])
                    .output();
            };
            killpg("-TERM");
            std::thread::sleep(Duration::from_secs(2));
            killpg("-KILL");
        }
    });
}

pub(crate) fn emit(app: &AppHandle, key: &str, live: &Option<String>, kind: &str, data: Value) {
    let _ = app.emit(
        EVT,
        json!({ "key": key, "liveSid": live, "kind": kind, "data": data }),
    );
}

/// 登录 shell 的完整 PATH（含 nvm/bun/homebrew 等），OnceLock 缓存只跑一次。
/// GUI 精简 PATH 下 cc 再 spawn 的 MCP 服务器（command: "node"）会 127，
/// 集成终端靠 PTY 的 `$SHELL -l` 解决，这里同样要在 spawn 前补齐。
/// `-i` 必须带：nvm 初始化在 .zshrc，登录（非交互）shell 不读它
fn full_shell_path() -> String {
    static CACHE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CACHE.get_or_init(full_shell_path_inner).clone()
}

/// Windows：GUI 进程的 PATH 继承自注册表（用户＋系统），nvm-windows 等
/// 包管理器写的就是这里——没有 .zshrc 补 PATH 的需求，原样透传
#[cfg(windows)]
fn full_shell_path_inner() -> String {
    std::env::var("PATH").unwrap_or_default()
}

#[cfg(not(windows))]
fn full_shell_path_inner() -> String {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = std::process::Command::new(&shell)
        .args([
            "-i",
            "-l",
            "-c",
            r#"echo "__CCHIVE_PATH__${PATH}__CCHIVE_PATH__""#,
        ])
        .output();
    // 标记对提取：.zshrc 的杂散输出（提示符/转义序列）不污染结果
    let full = out.ok().and_then(|o| {
        String::from_utf8_lossy(&o.stdout)
            .lines()
            .find_map(|l| {
                l.split_once("__CCHIVE_PATH__")
                    .and_then(|(_, r)| r.strip_suffix("__CCHIVE_PATH__"))
            })
            .filter(|p| !p.is_empty())
            .map(str::to_string)
    });
    full.unwrap_or_else(|| std::env::var("PATH").unwrap_or_default())
}

/// 调用方标识（spawn 键或 sid）→ 主会话 sid：活进程取 live_sid；非本机
/// 管理的（外部 jsonl / resume 会话）直接当 sid 用；都对不上不作关联
async fn resolve_parent(procs: &tauri::State<'_, Procs>, from: &str) -> Option<String> {
    if let Some(h) = procs.lock().await.get(from) {
        if let Some(sid) = h.live_sid.lock().await.clone() {
            return Some(sid);
        }
    }
    if crate::store::session_jsonl_exists(from) {
        return Some(from.to_string());
    }
    None
}

/// 启动（或复用）一个会话的 claude 进程。key 是前端路由用的会话键。
#[tauri::command]
pub async fn start_session(
    app: AppHandle,
    procs: tauri::State<'_, Procs>,
    orphans: tauri::State<'_, crate::activity::Orphans>,
    key: String,
    cwd: String,
    resume: Option<String>,
    permission_mode: Option<String>,
    auto_archive: Option<bool>,
    from: Option<String>,
    provider: Option<String>,
    execution: Option<Execution>,
) -> Result<Value, String> {
    if let Some(e) = &execution {
        e.validate()?;
    }
    // 已委托到远端的会话本机拒绝续跑（防两头 resume 造成 jsonl 分叉）；
    // 回拉（delegate.rs recall_session）清标记后恢复
    if let Some(r) = &resume {
        if let Some(info) = crate::subs::delegated_of(r) {
            return Err(format!(
                "会话已委托到 {}，先回拉（recall_session）再继续",
                info.device_name
            ));
        }
    }
    // 已在跑则直接复用
    if let Some(h) = procs.lock().await.get(&key) {
        Execution::check_reuse(execution.as_ref(), h.execution.as_ref())?;
        let live = h.live_sid.lock().await.clone();
        return Ok(json!({ "key": key, "liveSid": live, "reused": true }));
    }
    // resume 目标已有活进程（如 UI／create_session 新建的会话 key≠session_id）
    // → 复用那个进程并返回它的 key，避免再拉一个造成双写同一 jsonl
    if let Some(r) = &resume {
        let map = procs.lock().await;
        for (k, h) in map.iter() {
            if k != &key && *h.live_sid.lock().await == Some(r.clone()) {
                Execution::check_reuse(execution.as_ref(), h.execution.as_ref())?;
                let live = h.live_sid.lock().await.clone();
                return Ok(json!({ "key": k, "liveSid": live, "reused": true }));
            }
        }
    }

    // 分发关联：MCP 侧带 from（调用方会话标识——spawn 键或 sid，经
    // CCHIVE_SID 环境注入），解析成主会话 sid 后以 spawn 键挂 pending，
    // init 拿到子会话真 sid 时晋升落盘（lineage）
    if let Some(f) = &from {
        if let Some(parent) = resolve_parent(&procs, f).await {
            crate::lineage::note_pending(&key, &parent);
        }
    }
    // 异机会话的 cwd 是远端路径（/home/user/…，session-sync 拉回侧栏的那些）：
    // 本机不可能拉起，直接给可操作的错误，别落到 spawn 的裸 ENOENT
    //（2026-10-26 collector_9cc17f26：插话报「启动 claude 失败: No such file…」）。
    // 正常路径走不到这（前端先经 session_deliver 判归属），这是兜底闸门
    if !std::path::Path::new(&cwd).is_dir() {
        return Err(format!(
            "本机没有目录 {cwd}——这是异机会话，消息应经远端发送（session_deliver）"
        ));
    }
    let saved = resume.as_deref().and_then(Execution::saved);
    let execution = execution.or_else(|| saved.clone());
    let codex = execution.as_ref().is_some_and(|e| e.agent == "codex");
    if codex && !cfg!(target_os = "macos") {
        return Err("Codex 仅支持在本机 Mac 上运行".into());
    }
    if saved.is_some() && !codex {
        return Err("Codex 会话不能由 Claude 续跑".into());
    }
    let exe = if codex {
        if resume.as_deref().is_some_and(|s| s.len() != 36 || crate::subs::extract_ids(s).is_empty()) {
            return Err("无效的 Codex resume id".into());
        }
        crate::execution::executable("node", &full_shell_path())?
    } else {
        crate::cli::resolve_claude()?
    };
    // resume 的 jsonl 已不存在（如新会话休眠被 kill 且从未落盘）→ 降级为新
    // 会话。降级不静默（2026-11-06 collector_6b00bee4）：返回体带
    // resumeDropped 标记＋原因，调用方（collector 待阅继续、@agent 派活）拿到
    // 「成功」时能警示用户「继续」实际开的是全新会话、原上下文已丢
    let mut resume_dropped: Option<String> = None;
    let resume = match &resume {
        Some(r) if !codex && !crate::store::session_jsonl_exists(r) => {
            eprintln!(
                "[cchive] start: resume {r} 的 jsonl 不存在，降级为全新会话（key={key}，原上下文不保留）"
            );
            resume_dropped = Some(r.clone());
            None
        }
        r => r.clone(),
    };
    // 孤儿守卫：崩溃遗留的同会话进程还在跑（长工具静默期活跃检测已失效，
    // 前端兜不住）→ 再拉一个会双写同一 jsonl，必须先杀旧的
    if let Some(r) = &resume {
        crate::activity::guard_orphan_resume(&orphans, r).await;
    }
    let mode = permission_mode.unwrap_or_else(|| "bypassPermissions".into());
    // 参数组合照抄 Agent SDK 的长驻流模式；--permission-prompt-tool stdio
    // 让权限请求走 stdout（否则 GUI 拿不到 can_use_tool）
    let mut args = vec![
        "-p".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--permission-prompt-tool".into(),
        "stdio".into(),
        "--replay-user-messages".into(),
        "--permission-mode".into(),
        mode.clone(),
    ];
    if let Some(r) = &resume {
        args.push("--resume".into());
        args.push(r.clone());
    }
    // 渠道选路（优先级从高到低）：调用方显式指定（/provider 切换的 resume、
    // 远程 start 指名）＞会话持久偏好（切换过后回收唤醒仍走指定渠道）＞
    // 自动溢出（默认渠道满载才溢出）。显式值域："default"＝强制默认渠道
    //（继承 settings.json），名字＝指定 provider，"auto"/缺省＝走下面两级。
    // 注入经 --settings 片段（settings.json 的 env 块会盖掉继承的进程 env，
    // 直接 .env() 切不动；片段是唯一覆盖通道）。计数是全账号口径且只数
    // 正在生成的会话（idle 不占套餐并发，2026-10-21 对齐 p 侧口径）：外部
    // 走 ps 扫 + sessions/<pid>.json status 筛，自身走 procs 表 turn 状态
    let explicit = if codex { Some("default") } else { provider.as_deref().filter(|p| *p != "auto") };
    // 显式指定时不看偏好（调用的意志就是最新意志）；否则 resume 场景查会话偏好
    let pref_val = match explicit {
        Some(_) => None,
        None => resume.as_deref().and_then(crate::providers::provider_pref),
    };
    let picked = match explicit.or(pref_val.as_deref()) {
        Some("default") => None,
        Some(n) => Some(
            crate::providers::by_name(n)
                .ok_or_else(|| format!("provider「{n}」不存在或配置不完整"))?,
        ),
        None => {
            let map = procs.lock().await;
            let own_pids: Vec<u32> = map.values().map(|h| h.pid).collect();
            // 外部进程（终端／p cli 的交互式 cc）：ps 扫 + busy 筛 + 片段归类
            //（providers::scan_claude_sessions 内完成，语义对齐 p 侧）
            let ext = crate::providers::scan_claude_sessions(&own_pids);
            // 自身进程不能用 sessions 状态文件：headless `-p` 不写
            // ~/.claude/sessions/（实测 2026-10-21，交互式才有），procs 表的
            // turn 边界信号是唯一可靠口径——turn_done_at=None＝turn 进行中
            //（send_message 置 None、stdout result 帧置回 Some，回收计时同
            // 源）。权限/答问卡片挂起时 turn 未完结仍计数：朝安全方向偏差
            //（宁可溢出到 provider 也不挤爆套餐并发）
            let mut default_busy = ext.total;
            let mut overflow = ext.overflow;
            for h in map.values() {
                if h.execution.as_ref().is_some_and(|e| e.agent == "codex") { continue; }
                if h.turn_done_at.lock().await.is_none() {
                    match &h.provider {
                        None => default_busy += 1,
                        // key 统一 sanitize 后的片段 stem（pick 内部同口径查）
                        Some(name) => {
                            *overflow
                                .entry(crate::providers::sanitize_name(name))
                                .or_insert(0) += 1;
                        }
                    }
                }
            }
            crate::providers::pick(default_busy, &overflow)
        }
    };
    // 片段写失败（磁盘/权限类）直接报错——配置坏了要让人看见，不静默回默认
    let provider_arg = match &picked {
        Some(p) => Some(crate::providers::ensure_fragment(p)?),
        None => None,
    };
    if let Some(path) = &provider_arg {
        args.push("--settings".into());
        args.push(path.to_string_lossy().into_owned());
    }

    let mut cmd = Command::new(&exe);
    if codex {
        let bin = crate::execution::executable("codex", &full_shell_path())?;
        let run = json!({
            "bin": bin, "execution": execution, "resume": resume, "cwd": cwd,
            "readOnly": mode == "plan"
        });
        cmd.env("CCHIVE_CODEX_RUN", run.to_string());
        args = vec!["-e".into(), include_str!("codex-bridge.cjs").into()];
    } else if let Some(e) = &execution {
        if let Some(m) = &e.model { args.extend(["--model".into(), m.clone()]); }
        if let Some(f) = &e.effort { args.extend(["--effort".into(), f.clone()]); }
    }
    cmd.args(&args)
        .current_dir(&cwd)
        // cc 内部再 spawn 的 MCP（node 等解释器）靠这个 PATH 找得到
        .env("PATH", full_shell_path())
        .env("NO_COLOR", "1")
        // headless 默认不记文件 checkpoint；开启后每次改文件前快照到
        // ~/.claude/file-history（保留最近 100 个），GUI 的「回滚代码」靠它
        .env("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "true")
        // 本会话标识（sid；新会话退回 spawn 键，app 侧可反查）：cc 再 spawn 的
        // MCP server 继承之，分发新会话时能带上「来自哪个会话」
        .env("CCHIVE_SID", resume.clone().unwrap_or_else(|| key.clone()))
        .kill_on_drop(true);
    // 独立进程组（pgid＝cc pid，unix-only API）：cc 生前的全部子进程默认
    // 同组，会话结束时 killpg 兜底清场，不残留看不见的后台进程。Windows
    // 无进程组——清场由 taskkill /T 的树杀兜底（kill_group_graceful）
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 Agent 失败: {e}"))?;
    // child.id() 在进程退出后变 None，spawn 后立即捕获
    let pid = child.id().unwrap_or(0);

    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    let handle = Arc::new(ProcHandle {
        execution,
        key: key.clone(),
        cwd: cwd.clone(),
        pid,
        // resume 的 sid 在 spawn 前已知：预填（init 帧到达覆盖同值，幂等），
        // 消除「init 前窗口」内 live_sid=None 导致的 find_handle 反查失灵
        live_sid: Mutex::new(resume.clone()),
        stdin: Mutex::new(stdin),
        child: Mutex::new(child),
        last_active: Mutex::new(Instant::now()),
        // 初始＝空闲（Some）：刚 spawn/resume 还没发言的进程不是「turn 进行
        // 中」，/provider 切换守卫与回收计时都按空闲走（唤醒后 5 分钟不聊
        // 回收合理，再发消息走 resume 无缝）；首个 send_message 置 None 开锚
        turn_done_at: Mutex::new(Some(Instant::now())),
        perms: Mutex::new(HashMap::new()),
        auto_archive: auto_archive.unwrap_or(false),
        provider: picked.as_ref().map(|p| p.name.clone()),
        mode,
    });
    procs.lock().await.insert(key.clone(), handle.clone());
    // spawn 成功立即落注册表（新会话此刻还没有 sid，init 后回填）——
    // 把「崩溃丢进程记录」的窗口压到最小
    crate::activity::reg_upsert(crate::activity::ProcReg {
        sid: resume.clone(),
        pid,
        cwd: cwd.clone(),
        file: resume.as_deref().and_then(crate::store::session_jsonl_path),
        started_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    });

    // 状态跃迁广播：新进程入表（前端 statuses 即时出现「运行中」）。
    // 异步派发不阻塞启动路径（tray 刷新可能触发订阅清单扫描）
    {
        let (app_e, procs_e, key_e) = (app.clone(), procs.inner().clone(), key.clone());
        tauri::async_runtime::spawn(async move {
            crate::watcher::emit_proc_status(&app_e, &procs_e, &key_e).await;
        });
    }

    // stdout 读取：逐行解析转发
    let h = handle.clone();
    let app2 = app.clone();
    let procs2 = procs.inner().clone();
    tauri::async_runtime::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        // 对外路由键：init 后一律 session_id（前端视图/侧栏/状态同键），
        // 未 init 的新进程退回原始 key（前端生成的 uuid）
        let rk = |l: &Option<String>| l.clone().unwrap_or_else(|| h.key.clone());
        loop {
            match reader.next_line().await {
                Ok(Some(line)) => {
                    *h.last_active.lock().await = Instant::now();
                    let v: Value = match serde_json::from_str(line.trim()) {
                        Ok(v) => v,
                        Err(_) => {
                            let l = h.live_sid.lock().await.clone();
                            emit(&app2, &rk(&l), &l, "log", json!({ "line": line }));
                            continue;
                        }
                    };
                    let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    let live_now = h.live_sid.lock().await.clone();
                    match ty {
                        "system" => {
                            if v.get("subtype").and_then(|s| s.as_str()) == Some("init") {
                                if let Some(sid) = v.get("session_id").and_then(|s| s.as_str()) {
                                    *h.live_sid.lock().await = Some(sid.to_string());
                                    // cchive 内新起的会话自动加入该目录订阅（幂等），聊完刷新即可见
                                    crate::subs::ensure_dir_session(&h.cwd, sid);
                                    // 分发关联晋升：spawn 键 pending → 真 sid 落盘
                                    crate::lineage::promote(&h.key, sid);
                                    // 新会话此刻才拿到真实 sid，回填注册表（resume 场景幂等）
                                    crate::activity::reg_set_sid(h.pid, sid);
                                    // key 统一：注册表条目从随机 uuid 重键为真 session_id，
                                    // 之后事件/状态/send 天然同键（mcp create_session 拉起的
                                    // 会话曾因 uuid 键错位导致 UI 停更）。init 事件本身仍发
                                    // 旧 key——前端要靠它把 view.key 切到 session_id
                                    {
                                        let mut map = procs2.lock().await;
                                        if !map.contains_key(sid) {
                                            let old = h.key.clone();
                                            map.remove(&old);
                                            map.insert(sid.to_string(), h.clone());
                                        }
                                    }
                                    emit(&app2, &h.key, &Some(sid.to_string()), "init", v.clone());
                                    let sid_s = sid.to_string();
                                    crate::watcher::emit_proc_status(&app2, &procs2, &sid_s).await;
                                    continue;
                                }
                            }
                            emit(&app2, &rk(&live_now), &live_now, "system", v);
                        }
                        "assistant" | "user" => {
                            // 子代理（sidechain）消息不进主视图：那是 cc 自己派发的
                            // 对话，用户没说过这些话——渲染成「你」会误导，且与
                            // read_session 的离线过滤（store.rs 同判）不一致。
                            // meta 行（skill 注入／compact 摘要等）同理：isMeta 标记
                            // 的 user 行不是用户输入，离线读取已过滤，实时必须同口径。
                            // 图片伴随行（turnCompanion，MCP 图片的 "[Image: ...]"
                            // 占位）再进一道：--replay-user-messages 的回放帧会剥掉
                            // isMeta 字段，字段 + 前缀双口径兜死（2026-10-25 ed7fd893
                            // 实证漏网渲染成「你」）。skill 注入行（"Base
                            // directory for this skill:" 开头）同病：流帧剥成
                            // isSynthetic（is_meta_line 已并集识别）＋前缀兜底
                            // （2026-10-30 ad9e5f0f 实证 cn-relay 注入冒充「你」）
                            let echoed_text = v
                                .pointer("/message/content")
                                .and_then(crate::jsonline::extract_text);
                            if crate::jsonline::is_sidechain(&v)
                                || crate::jsonline::is_meta_line(&v)
                                || crate::jsonline::is_turn_companion(&v)
                                || echoed_text
                                    .as_deref()
                                    .is_some_and(crate::jsonline::is_image_companion_text)
                                || echoed_text
                                    .as_deref()
                                    .is_some_and(crate::jsonline::is_skill_injection_text)
                            {
                                continue;
                            }
                            // 帧即 turn 存活证明：不经 send_message 开启的 turn（队列
                            // 消息消费、task-notification 注入）没有「写 stdin 清锚」
                            // 一步，turn_done_at 残留上个 result 的锚点时，turn 内长
                            // 工具静默会被回收器误判闲置 → mid-turn kill。主对话任意
                            // 帧到达即清锚，与 send_message 的清锚同一不变量。
                            // Some→None 跳变（turn 开始边界）顺带广播进程状态：
                            // turn_running 翻转要让前端（generating 对齐）与 tray
                            // 实时看到；turn 内后续帧重复清锚不再广播（帧先发，
                            // 广播内的 tray 刷新不挡帧延迟）
                            let turn_started = h.turn_done_at.lock().await.take().is_some();
                            // 附带 Rust 侧转换好的 blocks，前端零解析
                            let blocks = crate::blocks::content_to_blocks(
                                v.pointer("/message/content").unwrap_or(&Value::Null),
                            );
                            let mut payload = v.clone();
                            if let Some(obj) = payload.as_object_mut() {
                                obj.insert(
                                    "blocks".into(),
                                    serde_json::to_value(&blocks).unwrap_or_default(),
                                );
                            }
                            emit(&app2, &rk(&live_now), &live_now, ty, payload);
                            if turn_started {
                                crate::watcher::emit_proc_status(&app2, &procs2, &rk(&live_now))
                                    .await;
                            }
                        }
                        // turn 完结：回收倒计时的锚点（见 ProcHandle.turn_done_at）。
                        // None→Some 跳变（turn 结束边界）广播进程状态——与帧清锚
                        // 的跳变广播成对，turn_running 的翻转全程事件驱动
                        "result" => {
                            let turn_ended =
                                h.turn_done_at.lock().await.replace(Instant::now()).is_none();
                            // 完成事件（2026-11-03）：turn 收尾＝「活干完了」，
                            // 主线 Monitor 盯 completion-events 目录即时感知，
                            // 不必等 5 分钟闲置回收。边界跳变才写（与回收计时
                            // 同锚防重）；live_sid 未定（spawn 即退）没有可跟进
                            // 的会话，不写
                            if turn_ended {
                                if let Some(sid) = live_now.as_deref().filter(|s| !s.is_empty()) {
                                    crate::completion::emit(
                                        Some(&app2),
                                        sid,
                                        "turn",
                                        &h.cwd,
                                        json!({
                                            "last": v.get("result").and_then(Value::as_str)
                                                .map(|s| crate::completion::truncate_chars(s, 400)),
                                            "subtype": v.get("subtype").and_then(Value::as_str),
                                        }),
                                    );
                                }
                            }
                            emit(&app2, &rk(&live_now), &live_now, "result", v);
                            if turn_ended {
                                crate::watcher::emit_proc_status(&app2, &procs2, &rk(&live_now))
                                    .await;
                            }
                        }
                        "control_request" => {
                            // request_id 在顶层；tool_name/input 在 request.* 里
                            let rid = v.get("request_id").and_then(|i| i.as_str()).or_else(|| {
                                v.get("request")
                                    .and_then(|r| r.get("id"))
                                    .and_then(|i| i.as_str())
                            });
                            if let Some(rid) = rid {
                                let req = v.get("request").cloned().unwrap_or(Value::Null);
                                // ExitPlanMode 自动放行（设置开关，默认关）：
                                // 静默应答，不挂 perms 不进 UI
                                if AUTO_EXIT_PLAN.load(std::sync::atomic::Ordering::Relaxed)
                                    && req.get("tool_name").and_then(|t| t.as_str())
                                        == Some("ExitPlanMode")
                                {
                                    crate::ask::auto_allow(&h, rid, &req).await;
                                    continue;
                                }
                                // 全自动放行（默认开）：bypassPermissions 进程上的其余
                                // 工具权限请求（典型：plan 收紧弹出的 Bash）静默放行。
                                // ask 类与 ExitPlanMode 不在此列，仍需人工
                                if AUTO_TOOLS.load(std::sync::atomic::Ordering::Relaxed)
                                    && h.mode == "bypassPermissions"
                                    && !crate::ask::is_ask(&req)
                                    && req.get("tool_name").and_then(|t| t.as_str())
                                        != Some("ExitPlanMode")
                                {
                                    crate::ask::auto_allow(&h, rid, &req).await;
                                    continue;
                                }
                                // ask（AskUserQuestion 等 requires_user_interaction）与
                                // 普通权限请求共用挂起队列（reaper 挂起回收），仅事件 kind 分流
                                let fresh = h
                                    .perms
                                    .lock()
                                    .await
                                    .insert(rid.to_string(), req.clone())
                                    .is_none();
                                let kind = if crate::ask::is_ask(&req) {
                                    "ask"
                                } else {
                                    "permission"
                                };
                                let payload = json!({
                                    "id": rid,
                                    "tool_name": req.get("tool_name"),
                                    "input": req.get("input"),
                                });
                                let l = h.live_sid.lock().await.clone();
                                emit(&app2, &rk(&l), &l, kind, payload);
                                // 新请求且窗口失焦 → 系统通知（ask::notify_pending 内部判焦）
                                if fresh {
                                    crate::ask::notify_pending(&app2, &h).await;
                                    // 挂起数变化 → 进程状态跃迁广播（横幅/tray 即时跟进）
                                    crate::watcher::emit_proc_status(&app2, &procs2, &rk(&l)).await;
                                }
                            }
                        }
                        // 插话队列生命周期（2026-10-27 实测 cc 2.1.311）：stdin 插话
                        // 入队 queued → 消费开始 started → 完成 completed，command_uuid
                        // 即发送方带的插话 uuid。started 是撤回窗口关闭的精确信号——
                        // 前端凭它把「已插入队列」条目转正（徽标/召回入口撤下），
                        // 不然模型空闲时插话 3ms 即被消费，屏上徽标误导到 turn 结束
                        "command_lifecycle" => {
                            if let Some(uid) =
                                v.get("command_uuid").and_then(|u| u.as_str()).filter(|u| !u.is_empty())
                            {
                                let state = v.get("state").and_then(|s| s.as_str()).unwrap_or("");
                                emit(
                                    &app2,
                                    &rk(&live_now),
                                    &live_now,
                                    "queue_lifecycle",
                                    json!({ "uuid": uid, "state": state }),
                                );
                            }
                        }
                        // cancel_async_message 的回执：转 queue_cancel 事件
                        // （request_id 约定 "cq:"+uuid，反剥出撤回目标）
                        "control_response" => {
                            let rid = v
                                .pointer("/response/request_id")
                                .and_then(|r| r.as_str())
                                .unwrap_or("");
                            if let Some(uid) = rid.strip_prefix("cq:") {
                                let cancelled = v
                                    .pointer("/response/response/cancelled")
                                    .and_then(|c| c.as_bool())
                                    .unwrap_or(false);
                                emit(
                                    &app2,
                                    &rk(&live_now),
                                    &live_now,
                                    "queue_cancel",
                                    json!({ "uuid": uid, "cancelled": cancelled }),
                                );
                            }
                        }
                        _ => emit(&app2, &rk(&live_now), &live_now, "log", v),
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }
        // 进程 stdout 关闭 → 退出。注册表移除的唯一站点：自然退出 / stop /
        // idle 回收 / kill 全经由「进程死 → 管道关 → EOF」走到这里
        let l = h.live_sid.lock().await.clone();
        crate::activity::reg_remove(h.pid);
        // 会话结束 → cc 生前启动的子进程兜底清场（不跟随终止的遗留来源）
        kill_group_graceful(h.pid);
        // 运行表自清（旧 3s 轮询里 session_statuses 顺带清 dead 的等价替代）：
        // 仅当条目仍是本 handle 才移除——同 session_id 重启时防误删新进程
        let out_key = l.clone().unwrap_or_else(|| h.key.clone());
        procs2.lock().await.retain(|_, cur| !Arc::ptr_eq(cur, &h));
        // 进程生前的最后写入会让 jsonl 判活滞回亮到 60s 后（15s recency + 60s
        // holding），「自己进程刚停」被误标成「外部会话运行中」→ 用户发消息被
        // 引去留言而非唤醒 resume。同 kill 孤儿/截断回写：压掉，真有外部 cc
        // 随后写入（mtime 前进过抑制时刻）自动解除
        if let Some(f) = l.as_deref().and_then(crate::store::session_jsonl_path) {
            crate::activity::suppress_active(&f);
        }
        emit(
            &app2,
            &out_key,
            &l,
            "exit",
            json!({ "reason": "process-exited" }),
        );
        // 完成事件（2026-11-03）：进程退出兜底信号（自然退出/stop/idle 回收/
        // interrupt 后收场全汇聚于此——reaper 的 kill 也会走到这个 EOF）。
        // turn 事件已覆盖「干完了」，exit 让主线知道进程真的收场了
        if let Some(sid) = l.as_deref() {
            crate::completion::emit(
                Some(&app2),
                sid,
                "exit",
                &h.cwd,
                json!({ "exit": { "reason": "process-exited" } }),
            );
        }
        // 状态跃迁广播：进程退出（前端 statuses 即时移除「运行中」）
        crate::watcher::emit_proc_status(&app2, &procs2, &out_key).await;
        // 任务完成后自动归档（mcp create_session(auto_archive) 的会话）：
        // 进程退出即任务收尾，协议层直接归档并广播，UI 即时收起侧栏项
        if h.auto_archive {
            if let Some(sid) = l.as_deref() {
                let _ = crate::subs::set_archived(vec![sid.to_string()], true);
                let _ = app2.emit("archived_changed", ());
            }
        }
    });

    // stderr 读取：诊断信息
    let h2 = handle.clone();
    let app3 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let l = h2.live_sid.lock().await.clone();
            emit(
                &app3,
                &l.clone().unwrap_or_else(|| h2.key.clone()),
                &l,
                "stderr",
                json!({ "line": line }),
            );
        }
    });

    // resume 降级显性化：带标记让上游警示用户（reused 的提前返回不经降级
    // 点，恒无需带）
    let mut out = json!({ "key": key, "reused": false });
    if let Some(r) = resume_dropped {
        out["resumeDropped"] = json!(true);
        out["resumeDroppedReason"] = json!(format!(
            "会话 {r} 的记录文件（jsonl）已不存在，原上下文无法恢复，已降级为全新会话"
        ));
    }
    Ok(out)
}

/// 发送附件图（输入框粘贴）：media＝media_type（image/png 等），data＝base64。
/// stdin 协议形态 2026-11-01 实证：content 数组
/// {"type":"image","source":{"type":"base64","media_type":…,"data":…}}，
/// 模型正确读图，jsonl 落盘同形态。
/// ⚠️ 仅空闲态成立（2026-11-04 实锤）：turn 进行中走插话通道，cc 的
/// absorbed_mid_turn 只保留 text 块、image 块被静默丢弃（jsonl 落盘
/// text-only），带图消息必须在轮次结束后发（前端转待发队列等 result 边界）
#[derive(serde::Deserialize, serde::Serialize, Clone)]
pub struct ImageInput {
    pub media: String,
    pub data: String,
}

/// content blocks 拼装（send_message 与 append_user_message 共用口径）：
/// text 非空放 text block，图片逐一放 image block；两者全空报错
pub(crate) fn build_content(text: &str, images: &[ImageInput]) -> Result<Vec<Value>, String> {
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(json!({ "type": "text", "text": text }));
    }
    for im in images {
        if im.data.is_empty() {
            continue;
        }
        content.push(json!({
            "type": "image",
            "source": { "type": "base64", "media_type": im.media, "data": im.data }
        }));
    }
    if content.is_empty() {
        return Err("消息为空（无文字且无图片）".into());
    }
    Ok(content)
}

/// 往会话写入用户消息。uuid 可选：带上时 cc 以它作为队列消息标识（回显 user
/// 事件与 attachment.source_uuid 同值），后续可凭它 cancel_async_message 撤回。
/// images 可选：输入框粘贴的附件图，随消息一并进上下文。
/// ⚠️ turn 进行中（turn_done_at=None）拒绝带图消息：插话通道纯文本，image 块
/// 会被 cc 静默丢弃——调用方应转待发队列等 result 边界补发（空闲态支持图片）
#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    procs: tauri::State<'_, Procs>,
    orphans: tauri::State<'_, crate::activity::Orphans>,
    key: String,
    text: String,
    uuid: Option<String>,
    images: Option<Vec<ImageInput>>,
) -> Result<(), String> {
    // key 兼容 uuid/session_id 两代：re-key 竞争窗口内旧 key 靠 live_sid 反查兜住
    let h = crate::watcher::find_handle(procs.inner(), &key)
        .await
        .ok_or("会话进程未运行")?;
    // /provider 切渠道：cc 无此命令（透传会被当未知命令丢弃），桌面 UI／
    // 远程手机／MCP 三链路统一在协议层拦截。无参回显名单，有名切换
    if is_provider_cmd(&text) {
        if h.execution.as_ref().is_some_and(|e| e.agent == "codex") { return Err("Codex 会话不支持切换 Claude 渠道".into()); }
        let rest = text.trim().strip_prefix("/provider").unwrap_or("").trim();
        return provider_cmd(&app, procs, orphans, &h, rest).await;
    }
    let content = build_content(&text, &images.unwrap_or_default())?;
    // 带图消息在 turn 进行中直接拒绝（2026-11-04 用户实锤）：cc 的插话通道
    // （absorbed_mid_turn）只保留 text 块，image 块被静默丢弃——模型收不到图、
    // jsonl 落盘 text-only（会话记录重开后图消失）。宁可报错让调用方改道
    // 待发队列（result 边界补发，空闲态 stdin 支持图片），不静默丢内容
    if content.iter().any(|b| b.get("type") == Some(&json!("image")))
        && h.turn_done_at.lock().await.is_none()
    {
        // 错误带稳定 token：前端据此转待发队列（result 边界补发）而非报错
        return Err("turn-busy-no-image: 本轮生成中：插话通道不支持图片（模型看不到），已转待发队列，本轮结束后自动发送".into());
    }
    let mut msg = json!({
        "type": "user",
        "message": { "role": "user", "content": content }
    });
    if let Some(u) = &uuid {
        msg["uuid"] = json!(u);
    }
    let mut w = h.stdin.lock().await;
    let line = format!("{}\n", serde_json::to_string(&msg).unwrap());
    w.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("写入 stdin 失败: {e}"))?;
    w.flush().await.map_err(|e| format!("flush 失败: {e}"))?;
    *h.last_active.lock().await = Instant::now();
    // 新用户消息＝新 turn 开始：清除完结标记（回收计时挂起，等下一个 result）
    *h.turn_done_at.lock().await = None;
    Ok(())
}

/// /provider 命令判定：严格「/provider 独立词」开头（/providerX 不算），
/// send op 的 inject 乐观回显也用它跳过命令文本
pub(crate) fn is_provider_cmd(text: &str) -> bool {
    match text.trim().strip_prefix("/provider") {
        Some(rest) => rest.is_empty() || rest.starts_with(char::is_whitespace),
        None => false,
    }
}

/// /provider 命令体：无参回显当前渠道与可用名单；有名切换＝kill 旧进程＋
/// 带新 --settings 片段 resume（jsonl 无缝续，对话与上下文不丢）。偏好按
/// sid 固化：回收/重启唤醒仍走指定渠道，不回退自动溢出选路。
/// turn 进行中/权限挂起时拒绝——kill 会丢本轮与待答请求。
async fn provider_cmd(
    app: &AppHandle,
    procs: tauri::State<'_, Procs>,
    orphans: tauri::State<'_, crate::activity::Orphans>,
    h: &std::sync::Arc<ProcHandle>,
    name: &str,
) -> Result<(), String> {
    let key = h.key.clone();
    let sid = h.live_sid.lock().await.clone();
    // 无参：回显当前渠道＋可用名单，不切
    if name.is_empty() {
        let mut available = vec!["default".to_string()];
        available.extend(crate::providers::usable_names());
        emit(
            app,
            &key,
            &sid,
            "provider_info",
            json!({
                "current": h.provider.clone().unwrap_or_else(|| "default".into()),
                "available": available,
            }),
        );
        return Ok(());
    }
    // 目标渠道先校验（default 之外按名找配置），无效名直接报错不动进程
    if name != "default" {
        crate::providers::by_name(name)
            .ok_or_else(|| format!("没有叫「{name}」的 provider（/provider 查看可用名单）"))?;
    }
    // turn 进行中/权限挂起不能切：kill 会丢本轮与待答请求
    if h.turn_done_at.lock().await.is_none() {
        return Err("本轮生成中，等结束后再切换 provider".into());
    }
    if !h.perms.lock().await.is_empty() {
        return Err("有等待确认的请求，先处理再切换".into());
    }
    let Some(sid) = sid else {
        return Err("会话尚未初始化，无法切换".into());
    };
    // 偏好固化（切回 default 也记：显式意志覆盖旧偏好）
    crate::providers::set_provider_pref(&sid, name);
    // kill 旧进程（stop_session 同款：表内移除＋组杀兜底）
    procs.lock().await.retain(|_, cur| !std::sync::Arc::ptr_eq(cur, h));
    let _ = h.child.lock().await.kill().await;
    kill_group_graceful(h.pid);
    // resume：显式渠道（绕开偏好与自动选路，本次调用的意志即最终意志）
    let (cwd, mode, auto) = (h.cwd.clone(), h.mode.clone(), h.auto_archive);
    start_session(
        app.clone(),
        procs,
        orphans,
        sid.clone(),
        cwd,
        Some(sid.clone()),
        Some(mode),
        Some(auto),
        None,
        Some(name.to_string()),
        h.execution.clone(),
    )
    .await?;
    emit(
        app,
        &sid,
        &Some(sid.clone()),
        "provider_switched",
        json!({ "provider": name }),
    );
    Ok(())
}

/// 撤回队列里还没被消费的用户消息（「召回继续编辑」）：cc 的
/// cancel_async_message 按 uuid 丢弃待处理消息，不打断当前 turn；已出队
/// 消费的是 no-op（cancelled=false）。结果经 stdout 的 control_response
/// 异步到达，由 stdout 循环转成 queue_cancel 事件给前端
#[tauri::command]
pub async fn cancel_queued_message(
    procs: tauri::State<'_, Procs>,
    key: String,
    uuid: String,
) -> Result<(), String> {
    let h = crate::watcher::find_handle(procs.inner(), &key)
        .await
        .ok_or("会话进程未运行")?;
    // request_id 约定 "cq:"+uuid：control_response 回来时反剥出 uuid 发事件
    let resp = json!({
        "type": "control_request",
        "request_id": format!("cq:{uuid}"),
        "request": { "subtype": "cancel_async_message", "message_uuid": uuid }
    });
    let line = format!("{}\n", serde_json::to_string(&resp).unwrap());
    let mut w = h.stdin.lock().await;
    w.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("写入 stdin 失败: {e}"))?;
    w.flush().await.map_err(|e| format!("flush 失败: {e}"))?;
    *h.last_active.lock().await = Instant::now();
    Ok(())
}

/// 回应权限请求
#[tauri::command]
pub async fn respond_permission(
    procs: tauri::State<'_, Procs>,
    app: AppHandle,
    key: String,
    request_id: String,
    allow: bool,
    updated_input: Option<Value>,
) -> Result<(), String> {
    let h = crate::watcher::find_handle(procs.inner(), &key)
        .await
        .ok_or("会话进程未运行")?;
    let req = h.perms.lock().await.remove(&request_id);
    let original_input = req
        .as_ref()
        .and_then(|r| r.get("input").cloned())
        .unwrap_or(json!({}));

    let outputs = if allow {
        json!({
            "behavior": "allow",
            "updatedInput": updated_input.unwrap_or(original_input),
            "updatedPermissions": []
        })
    } else {
        json!({
            "behavior": "deny",
            "message": "Denied in CCHive",
            "interrupt": false
        })
    };
    // 实证格式：response 里嵌 response（Agent SDK sdk.d.ts ControlResponse）
    let resp = json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id, "response": outputs }
    });
    let line = format!("{}\n", serde_json::to_string(&resp).unwrap());
    let mut w = h.stdin.lock().await;
    w.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("写入失败: {e}"))?;
    w.flush().await.map_err(|e| format!("flush 失败: {e}"))?;
    *h.last_active.lock().await = Instant::now();
    let l = h.live_sid.lock().await.clone();
    emit(
        &app,
        &key,
        &l,
        "permission_cleared",
        json!({ "requestId": request_id, "allow": allow }),
    );
    // 挂起数变化 → 进程状态跃迁广播（横幅/tray 即时跟进；respond_ask 在 ask.rs，
    // 由前端收 permission_cleared 事件时拉快照兜底）
    crate::watcher::emit_proc_status(&app, procs.inner(), &key).await;
    Ok(())
}

/// 手动停止。按 handle 删（re-key 后 map 键已是 session_id，旧 uuid 键删不到）
#[tauri::command]
pub async fn stop_session(procs: tauri::State<'_, Procs>, key: String) -> Result<(), String> {
    if let Some(h) = crate::watcher::find_handle(procs.inner(), &key).await {
        procs.lock().await.retain(|_, cur| !Arc::ptr_eq(cur, &h));
        let _ = h.child.lock().await.kill().await;
        // cc 死后其子进程不会跟随——组杀兜底（脱离组的天然豁免）
        kill_group_graceful(h.pid);
    }
    Ok(())
}

/// 代码回退（/rewind 的 Restore code 等价物）：官方 headless 路径是一次性
/// `claude -p --resume <sid> --rewind-files <uuid>`（隐藏 flag）——把磁盘文件
/// 恢复到该 user 消息时点的 checkpoint 快照后即退出，不改会话记录。
/// checkpoint ＝ user message 的 uuid（--replay-user-messages 已开）
#[tauri::command]
pub async fn rewind_files(cwd: String, file: String, uuid: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || rewind_files_inner(&cwd, &file, &uuid))
        .await
        .map_err(|e| e.to_string())?
}

pub fn rewind_files_inner(cwd: &str, file: &str, uuid: &str) -> Result<String, String> {
    let exe = crate::cli::resolve_claude()?;
    let sid = std::path::Path::new(file)
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("会话文件名不含 session id")?
        .to_string();
    let out = std::process::Command::new(exe)
        .args(["-p", "--resume", &sid, "--rewind-files", uuid])
        .current_dir(cwd)
        .env("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "true")
        .output()
        .map_err(|e| format!("rewind 进程启动失败: {e}"))?;
    let mut msg = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { msg } else { err });
    }
    if msg.is_empty() {
        msg = "已回退（无输出）".into();
    }
    Ok(msg)
}

/// 中断当前生成（相当于终端里的 Esc）：进程保留，本轮以 error_during_execution 收尾
#[tauri::command]
pub async fn interrupt_session(procs: tauri::State<'_, Procs>, key: String) -> Result<(), String> {
    let h = crate::watcher::find_handle(procs.inner(), &key)
        .await
        .ok_or("会话进程未运行")?;
    if h.execution.as_ref().is_some_and(|e| e.agent == "codex") {
        // Codex exec has no Claude control protocol. Stop its process group,
        // then resume the persisted thread on the next send.
        return stop_session(procs, key).await;
    }
    static CTR: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let rid = format!(
        "cc-int-{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        CTR.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let msg = json!({
        "type": "control_request",
        "request_id": rid,
        "request": { "subtype": "interrupt" }
    });
    let line = format!("{}\n", serde_json::to_string(&msg).unwrap());
    let mut w = h.stdin.lock().await;
    w.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("写入 stdin 失败: {e}"))?;
    w.flush().await.map_err(|e| format!("flush 失败: {e}"))?;
    *h.last_active.lock().await = Instant::now();
    Ok(())
}

#[tauri::command]
pub async fn session_statuses(
    app: AppHandle,
    procs: tauri::State<'_, Procs>,
) -> Result<Vec<ProcStatus>, String> {
    let mut out = Vec::new();
    let mut dead: Vec<Arc<ProcHandle>> = Vec::new();
    {
        let map = procs.lock().await;
        for h in map.values() {
            let st = crate::watcher::snapshot(h).await;
            if !st.running {
                dead.push(h.clone());
            }
            out.push(st);
        }
    }
    // 死进程自清（事件化后的低频兜底路径；正常清理由 EOF 落实）
    if !dead.is_empty() {
        procs
            .lock()
            .await
            .retain(|_, cur| !dead.iter().any(|d| Arc::ptr_eq(d, cur)));
    }
    // 顺带刷新菜单栏图标（角标/菜单；前端低频兜底必经此处，零新增定时器）
    crate::tray::refresh(&app, procs.inner()).await;
    Ok(out)
}

/// 全局回收器：turn 完结（stdout result 帧）后 5 分钟无新输入 → kill。
/// turn 进行中（turn_done_at=None）永不回收——长工具调用（构建/下载十几分钟）
/// 是合法的 turn 内静默（2026-10-12 定案：turn 边界事件驱动，取代静默时长猜测）
pub fn spawn_reaper(app: AppHandle, procs: Procs) {
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(REAP_INTERVAL);
        loop {
            tick.tick().await;
            let mut to_kill: Vec<Arc<ProcHandle>> = Vec::new();
            {
                let map = procs.lock().await;
                for h in map.values() {
                    if h.perms.lock().await.is_empty()
                        && h.turn_done_at
                            .lock()
                            .await
                            .is_some_and(|t| t.elapsed() > IDLE_KILL)
                    {
                        to_kill.push(h.clone());
                    }
                }
            }
            for h in to_kill {
                let _ = h.child.lock().await.kill().await;
                // idle 回收同样清场：cc 生前的子进程组一并终止
                kill_group_graceful(h.pid);
                // 按值删（re-key 后 map 键是 session_id，h.key 可能还是旧 uuid）
                procs.lock().await.retain(|_, cur| !Arc::ptr_eq(cur, &h));
                let l = h.live_sid.lock().await.clone();
                let out_key = l.clone().unwrap_or_else(|| h.key.clone());
                emit(
                    &app,
                    &out_key,
                    &l,
                    "exit",
                    json!({ "reason": "idle-timeout" }),
                );
                crate::watcher::emit_proc_status(&app, &procs, &out_key).await;
            }
        }
    });
}
