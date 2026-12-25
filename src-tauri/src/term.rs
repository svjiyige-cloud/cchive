//! 集成终端 PTY 管理：
//! - portable-pty 拉起 $SHELL -l：登录 shell 读 .zprofile 拿到完整 PATH
//!   （GUI 启动的精简 PATH 下 node/git 会 127）；PTY 下 zsh 自动判定
//!   交互式，.zshrc 的别名与提示符同样生效
//! - reader 线程同步读 master：缓冲打满即续读（高频输出天然合批），按
//!   UTF-8 安全边界切分后 emit——多字节中文被 chunk 切断的尾字节挂
//!   pending，拼齐了再发
//! - 生命周期：关面板/关窗 → term_kill（组杀复用 ccproc）；child 退出 →
//!   reader 读到 EOF → emit exit → 注册表自清；app 退出 → kill_all

#[cfg(desktop)]
use serde_json::{json, Value};
#[cfg(desktop)]
use std::collections::HashMap;
#[cfg(desktop)]
use std::io::{Read, Write};
#[cfg(desktop)]
use std::sync::{Arc, Mutex};
#[cfg(desktop)]
use tauri::{AppHandle, Emitter};

/// 终端事件单通道：信封 { id, kind: "out"|"exit", data }
#[cfg(desktop)]
pub const EVT: &str = "term://evt";
/// PTY 单次读缓冲：再大内核也不会一次给更多（macOS 单次原子上限附近）
#[cfg(desktop)]
const BUF: usize = 32 * 1024;
/// 单事件载荷上限：超过即切批发，防一条事件撑爆 webview 消息
#[cfg(desktop)]
const MAX_BATCH: usize = 512 * 1024;

#[cfg(desktop)]
pub struct TermHandle {
    pub id: String,
    /// child.process_id() spawn 后立即捕获（退出后拿不到）
    pub pid: u32,
    /// master 写端：term_write 的键盘输入通道（独立锁，与 resize 互不干扰）
    pub writer: Mutex<Box<dyn Write + Send>>,
    /// master 本体：resize 用（Mutex 是为 Sync——MasterPty 本身只有 Send）；
    /// 随 Arc 归零 drop，PTY 通道随之关闭
    pub master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
}

#[cfg(desktop)]
pub type Terms = Arc<Mutex<HashMap<String, Arc<TermHandle>>>>;

#[cfg(desktop)]
pub fn new_state() -> Terms {
    Arc::new(Mutex::new(HashMap::new()))
}

/// 杀一个终端：移表 + 组杀（TERM→2s→KILL，复用 ccproc）。PTY 子进程经
/// setsid 成为会话首进程，pid==pgid，shell 里跑起来的命令默认同组一并
/// 收走；shell 死后 master 读到 EOF，reader 自行收尾
#[cfg(desktop)]
pub fn kill_by_id(terms: &Terms, id: &str) {
    if let Some(h) = terms.lock().unwrap().remove(id) {
        crate::ccproc::kill_group_graceful(h.pid);
    }
}

/// app 退出兜底：全量清杀，不留看不见的后台 shell
#[cfg(desktop)]
pub fn kill_all(terms: &Terms) {
    let pids: Vec<u32> = {
        let mut map = terms.lock().unwrap();
        let pids = map.values().map(|h| h.pid).collect();
        map.clear();
        pids
    };
    for pid in pids {
        crate::ccproc::kill_group_graceful(pid);
    }
}

/// 启动（或复用）一个终端。id 由前端生成（会话面板＝view.key，独立窗口＝
/// 常量 "termwin"），幂等：同 id 已存活直接 reused（StrictMode 双挂载安全）
#[cfg(desktop)]
#[tauri::command]
pub fn term_create(
    app: AppHandle,
    terms: tauri::State<'_, Terms>,
    id: String,
    cwd: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<Value, String> {
    if terms.lock().unwrap().contains_key(&id) {
        return Ok(json!({ "reused": true }));
    }
    // shell 选择：unix 用 $SHELL（登录态读 .zprofile 补 PATH）；Windows 无
    // SHELL 变量，powershell.exe 恒在（Windows PowerShell 5.1；pwsh 装了也
    // 不强求）。PowerShell 无 -l 登录概念（-Login 是 pwsh 7 专属），不传
    #[cfg(windows)]
    let (shell, login) = ("powershell.exe", false);
    #[cfg(not(windows))]
    let (shell, login) = (
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into()),
        true,
    );
    // 会话目录可能已被删除：兜底 $HOME，绝不让终端开不出来
    let cwd = if std::path::Path::new(&cwd).is_dir() {
        cwd
    } else {
        crate::paths::home_str()
    };
    let pair = portable_pty::native_pty_system()
        .openpty(portable_pty::PtySize {
            rows: rows.unwrap_or(24),
            cols: cols.unwrap_or(80),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty: {e}"))?;
    let mut cmd = portable_pty::CommandBuilder::new(&shell);
    if login {
        cmd.arg("-l");
    }
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // GUI 进程常无 LANG（launchd 不跑 shell 配置），locale 敏感工具会退回
    // ASCII 输出；补个安全默认，用户 .zshrc 自设的值优先（已设不覆盖）
    if std::env::var("LANG").is_err() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn {shell}: {e}"))?;
    let pid = child.process_id().ok_or("spawn 后拿不到 pid")?;
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("clone reader: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("take writer: {e}"))?;
    drop(pair.slave); // slave 端全部关闭后，child 退出才会让 master 读到 EOF

    let h = Arc::new(TermHandle {
        id: id.clone(),
        pid,
        writer: Mutex::new(writer),
        master: Mutex::new(pair.master),
    });
    // 同 id 并发创建的败者直接杀掉留新（正常流程不会走到，纯防御）
    if let Some(old) = terms.lock().unwrap().insert(id.clone(), h.clone()) {
        crate::ccproc::kill_group_graceful(old.pid);
    }
    spawn_reader(app, terms.inner().clone(), h, reader, child);
    Ok(json!({ "reused": false }))
}

/// 键盘输入：xterm onData 是完整 UTF-8 字符串，无边界问题。终端已退出时
/// 静默丢弃（前端 exit 浮层已提示）
#[cfg(desktop)]
#[tauri::command]
pub fn term_write(terms: tauri::State<'_, Terms>, id: String, data: String) -> Result<(), String> {
    if let Some(h) = terms.lock().unwrap().get(&id).cloned() {
        let mut w = h.writer.lock().unwrap();
        w.write_all(data.as_bytes())
            .and_then(|_| w.flush())
            .map_err(|e| format!("write: {e}"))?;
    }
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
pub fn term_resize(
    terms: tauri::State<'_, Terms>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if let Some(h) = terms.lock().unwrap().get(&id).cloned() {
        h.master
            .lock()
            .unwrap()
            .resize(portable_pty::PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("resize: {e}"))?;
    }
    Ok(())
}

/// 幂等：不存在也 Ok（关面板与 exit 自清可能交错）
#[cfg(desktop)]
#[tauri::command]
pub fn term_kill(terms: tauri::State<'_, Terms>, id: String) -> Result<(), String> {
    kill_by_id(terms.inner(), &id);
    Ok(())
}

/// reader 线程：PTY 的 master 读端是同步 Read，放 std::thread。退出路径
/// （自然退出/被杀）都汇聚到 read 返回 0：wait 收尸 → 按实例身份清注册表
/// → emit exit（前端可能已卸载，无监听者＝无操作，无害）
#[cfg(desktop)]
fn spawn_reader(
    app: AppHandle,
    terms: Terms,
    h: Arc<TermHandle>,
    mut reader: Box<dyn Read + Send>,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; BUF];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            let n = match reader.read(&mut buf) {
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&buf[..n]);
            // 缓冲打满＝大概率还有数据跟上，同批继续读——cat 大文件这类
            // 高频输出天然合批，不做定时器（交互场景零延迟代价）
            if n == buf.len() && pending.len() < MAX_BATCH {
                continue;
            }
            let _ = app.emit(
                EVT,
                json!({ "id": h.id, "kind": "out", "data": drain_utf8(&mut pending) }),
            );
        }
        let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(-1);
        // 按 Arc 身份删而非按 id：同 id 重建的新实例不会被误清
        terms.lock().unwrap().retain(|_, cur| !Arc::ptr_eq(cur, &h));
        let _ = app.emit(
            EVT,
            json!({ "id": h.id, "kind": "exit", "data": { "code": code } }),
        );
    });
}

/// 按 UTF-8 安全边界切出可发送部分：尾部不完整的多字节序列（中文被
/// chunk 切断）留在 pending 等下一批拼齐；流中间的非法字节用替换字符
/// 兜底，绝不永久卡死
#[cfg(desktop)]
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    match std::str::from_utf8(pending) {
        Ok(s) => {
            let out = s.to_owned();
            pending.clear();
            out
        }
        Err(e) => {
            let valid = e.valid_up_to();
            if e.error_len().is_none() {
                // 尾部是被切断的多字节序列：取前段，残字节留下批拼
                let out = String::from_utf8_lossy(&pending[..valid]).into_owned();
                pending.drain(..valid);
                out
            } else {
                // 中部非法字节：整批 lossy 吞掉，不卡流
                let out = String::from_utf8_lossy(pending).into_owned();
                pending.clear();
                out
            }
        }
    }
}

// ==================== mobile 空壳（Android 远程客户端） ====================
// PTY 是桌面能力（portable-pty 随桌面目标门控）；命令名保留注册以免
// invoke 报 unknown，远程模式下前端也不展示终端入口。

#[cfg(mobile)]
#[tauri::command]
pub fn term_create(
    id: String,
    cwd: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<Value, String> {
    Err("集成终端仅桌面端支持".into())
}

#[cfg(mobile)]
#[tauri::command]
pub fn term_write(id: String, data: String) -> Result<(), String> {
    Err("集成终端仅桌面端支持".into())
}

#[cfg(mobile)]
#[tauri::command]
pub fn term_resize(id: String, cols: u16, rows: u16) -> Result<(), String> {
    Err("集成终端仅桌面端支持".into())
}

#[cfg(mobile)]
#[tauri::command]
pub fn term_kill(id: String) -> Result<(), String> {
    Err("集成终端仅桌面端支持".into())
}
