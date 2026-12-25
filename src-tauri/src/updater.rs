//! 应用内更新（桌面端）：官方 tauri-plugin-updater 的 Rust 驱动封装。
//!
//! 单一数据源在 Rust：状态机持在这里，前端只 invoke 命令拿快照、listen
//! `updater_changed` 收广播（与 proc_changed 等既有事件同构，禁止轮询）；
//! 远程端（手机）经 http.rs 的 app_info op 只读展示版本信息，不自检不自装。
//!
//! 版本号单一来源：tauri.conf.json（经 package_info 注入运行时）。Cargo.toml
//! 与前端 package.json 的版本字段由单测 version_single_source 钉死同步——
//! 三处手工各写一份必然在测试里暴露。
//!
//! manifest 端点协议（与 unified-collector 同约定，参考其 web/worker-site.ts）：
//!   GET  <endpoint> → tauri updater 标准 manifest：
//!     { "version": "x.y.z", "notes": "更新日志（可省）",
//!       "platforms": { "darwin-aarch64": { "signature": "…", "url": "https://…" } } }
//!   PUT  <endpoint>（Bearer token 鉴权）→ 发版脚本写 manifest
//! 部署方式：任意静态托管或 Cloudflare Worker KV 路由均可（GET 公开、PUT
//! 鉴权、Cache-Control: no-store）；更新产物（.app.tar.gz＋.sig）放任意公网
//! 可下载处，url 写进 manifest。默认端点在 tauri.conf.json
//! plugins.updater.endpoints；环境变量 CCHIVE_UPDATE_MANIFEST 可运行时覆盖
//! （内网／自建分发用）。
//!
//! 未签名 app 的 macOS 语义：更新包由插件 reqwest 下载（不触发 quarantine
//! 标记），覆盖安装不经 Gatekeeper 二次弹窗；首次安装仍需右键打开一次。
//! 与 unified-collector 生产同款，已在其真机长期验证。

use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

#[cfg(desktop)]
use tauri::Emitter;

/// 状态广播事件名（前端 listen／远程 SSE 桥转发同名事件）
pub const UPDATER_CHANGED: &str = "updater_changed";

/// 更新状态快照（Rust 单一数据源；序列化结构即前端／远程端的展示契约）
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    /// 当前版本（tauri.conf.json 单一来源）
    pub current: String,
    /// idle｜checking｜uptodate｜available｜downloading｜ready｜installing｜error
    pub status: String,
    /// 最新版本（检查过才有）
    pub latest: Option<String>,
    /// 更新日志（manifest 的 notes，可能有）
    pub notes: Option<String>,
    /// 已下载字节（downloading 期间递增）
    pub downloaded: u64,
    /// 总字节（服务端缺 Content-Length 时为 0——前端走不确定进度）
    pub total: u64,
    /// 最近一次错误（检查／下载／安装）
    pub error: Option<String>,
    /// 最近一次检查时刻（unix 秒；0＝从未检查）
    pub checked_at: i64,
}

#[cfg(desktop)]
fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 进度推送节流台阶（字节）：每个 chunk 一条事件会刷屏（对齐
/// unified-collector 的 128KB 节流）
#[cfg(any(desktop, test))]
const PROGRESS_STEP: u64 = 128 * 1024;

/// 下载进度节流阀（纯逻辑，单测覆盖）：累计 chunk，仅在跨过 128KB 台阶或
/// 到达总量时放行一次——插件 on_chunk 每 chunk 都回调，直发事件太密
#[cfg(any(desktop, test))]
pub(crate) struct ProgressGate {
    loaded: u64,
    total: u64,
    last_sent: u64,
}

#[cfg(any(desktop, test))]
impl ProgressGate {
    pub(crate) fn new() -> Self {
        Self {
            loaded: 0,
            total: 0,
            last_sent: 0,
        }
    }

    /// 喂一个 chunk（总量未知传 None）：返回 Some((loaded, total)) 表示本次应推送
    pub(crate) fn push(&mut self, chunk: u64, total: Option<u64>) -> Option<(u64, u64)> {
        self.loaded += chunk;
        if let Some(t) = total {
            self.total = t;
        }
        if self.loaded - self.last_sent >= PROGRESS_STEP
            || (self.total > 0 && self.loaded >= self.total)
        {
            self.last_sent = self.loaded;
            Some((self.loaded, self.total))
        } else {
            None
        }
    }
}

// ==================== 桌面实现（macOS／Windows／Linux） ====================

/// 启动静默检查延迟：给首屏渲染与数据连接让路
#[cfg(desktop)]
const AUTO_CHECK_DELAY: std::time::Duration = std::time::Duration::from_secs(8);

#[cfg(desktop)]
static STATE: std::sync::OnceLock<std::sync::Mutex<UpdateState>> = std::sync::OnceLock::new();

/// 惰性初始化的状态仓（首访注入 package_info 的当前版本）
#[cfg(desktop)]
fn state(app: &AppHandle) -> std::sync::MutexGuard<'static, UpdateState> {
    let m = STATE.get_or_init(|| {
        std::sync::Mutex::new(UpdateState {
            current: app.package_info().version.to_string(),
            status: "idle".into(),
            latest: None,
            notes: None,
            downloaded: 0,
            total: 0,
            error: None,
            checked_at: 0,
        })
    });
    m.lock().unwrap()
}

/// 改状态＋广播快照（唯一写入口——快照与事件永远同源）
#[cfg(desktop)]
fn set(app: &AppHandle, f: impl FnOnce(&mut UpdateState)) {
    let snap = {
        let mut st = state(app);
        f(&mut st);
        st.clone()
    };
    let _ = app.emit(UPDATER_CHANGED, snap);
}

#[cfg(desktop)]
fn snapshot(app: &AppHandle) -> UpdateState {
    state(app).clone()
}

/// 环境变量覆盖 manifest 端点（内网／自建分发；不设走 tauri.conf.json 配置）
#[cfg(desktop)]
fn manifest_override() -> Option<String> {
    std::env::var("CCHIVE_UPDATE_MANIFEST")
        .ok()
        .filter(|s| !s.trim().is_empty())
}

/// 官方 updater 检查：返回 Some(update)＝有新版（插件按 semver 判新，
/// 版本比较不在这里重做）；端点默认 tauri.conf.json，可被环境变量覆盖
#[cfg(desktop)]
async fn fetch_latest(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let builder = app.updater_builder();
    let builder = match manifest_override() {
        Some(u) => builder
            .endpoints(vec![u
                .parse::<tauri::Url>()
                .map_err(|e| format!("CCHIVE_UPDATE_MANIFEST 端点无效：{e}"))?])
            .map_err(|e| format!("更新端点被拒：{e}"))?,
        None => builder,
    };
    builder
        .build()
        .map_err(|e| format!("updater 构建失败：{e}"))?
        .check()
        .await
        .map_err(|e| e.to_string())
}

/// 检查并落状态（手动命令与启动静默检查共用；结果经事件广播）
#[cfg(desktop)]
async fn check_inner(app: &AppHandle) -> Result<UpdateState, String> {
    set(app, |s| {
        s.status = "checking".into();
        s.error = None;
    });
    match fetch_latest(app).await {
        Ok(Some(u)) => {
            let (v, notes) = (u.version.clone(), u.body.clone());
            set(app, |s| {
                s.status = "available".into();
                s.latest = Some(v);
                s.notes = notes;
                s.downloaded = 0;
                s.total = 0;
                s.checked_at = now_secs();
            });
        }
        Ok(None) => set(app, |s| {
            s.status = "uptodate".into();
            s.latest = None;
            s.notes = None;
            s.checked_at = now_secs();
        }),
        Err(e) => {
            // 「检查失败」≠「已是最新」——错误显式上抛（误导过用户的教训）
            set(app, |s| {
                s.status = "error".into();
                s.error = Some(e.clone());
            });
            return Err(e);
        }
    }
    Ok(snapshot(app))
}

/// 启动静默检查（lib.rs 的 setup 调用）：延迟 8s 让首屏与数据连接先行；
/// 结果只走事件广播——发现新版由设置图标红点提示，失败静默（面板里可见原因）
#[cfg(desktop)]
pub fn spawn_auto_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(AUTO_CHECK_DELAY).await;
        let _ = check_inner(&app).await;
    });
}

/// 状态快照（前端／远程面板打开时拉一次初值，之后靠事件）
#[cfg(desktop)]
#[tauri::command]
pub async fn updater_status(app: AppHandle) -> Result<UpdateState, String> {
    Ok(snapshot(&app))
}

/// 手动检查更新（设置面板按钮）
#[cfg(desktop)]
#[tauri::command]
pub async fn updater_check(app: AppHandle) -> Result<UpdateState, String> {
    // checking 中的重复触发直接回快照（按钮也已禁用，双保险）
    if snapshot(&app).status == "checking" {
        return Ok(snapshot(&app));
    }
    check_inner(&app).await
}

/// 下载＋校验＋安装＋重启（用户点「立即更新」）：进度经 updater_changed 广播。
/// 安装成功即 request_restart（macOS 覆盖 .app 后必须重启进程；退出路径
/// 复用 RunEvent::Exit 的清场逻辑——杀 cc 进程、落 meta 快照）
#[cfg(desktop)]
#[tauri::command]
pub async fn updater_install(app: AppHandle) -> Result<(), String> {
    if matches!(snapshot(&app).status.as_str(), "downloading" | "installing") {
        return Ok(()); // 已在进行（按钮也已禁用，双保险）
    }
    // 现查现装：manifest 才 1KB，比缓存待装实例更不易踩陈旧版本
    let upd = fetch_latest(&app)
        .await?
        .ok_or("无可用更新（请先检查更新）")?;
    set(&app, |s| {
        s.status = "downloading".into();
        s.downloaded = 0;
        s.total = 0;
        s.error = None;
    });
    let ah = app.clone();
    let mut gate = ProgressGate::new();
    let bytes = upd
        .download(
            move |chunk, total| {
                if let Some((loaded, t)) = gate.push(chunk as u64, total) {
                    set(&ah, |s| {
                        s.downloaded = loaded;
                        s.total = t;
                    });
                }
            },
            || {},
        )
        .await
        .map_err(|e| {
            // 下载失败（含签名校验失败）：状态回 error，允许重试
            set(&app, |s| {
                s.status = "error".into();
                s.error = Some(e.to_string());
            });
            e.to_string()
        })?;
    set(&app, |s| {
        s.status = "ready".into();
    });
    // Windows：install() shell-execute NSIS 安装器（装完 /R 自动重启）后进程
    // 直接 exit(0)——调用永不返回，也**不能** request_restart（collector 同款
    // 实测语义）；先把 installing 态广播出去再进 install，前端据此挂「正在重启」
    #[cfg(windows)]
    {
        set(&app, |s| {
            s.status = "installing".into();
        });
        return upd.install(bytes).map_err(|e| {
            let msg = format!("安装失败：{e}");
            set(&app, |s| {
                s.status = "error".into();
                s.error = Some(msg.clone());
            });
            msg
        });
    }
    // macOS：install() 就地替换 .app bundle 后返回——必须手动重启进程
    //（旧进程跑旧版本），退出路径复用 RunEvent::Exit 的清场逻辑
    #[cfg(not(windows))]
    {
        upd.install(bytes).map_err(|e| {
            let msg = format!("安装失败：{e}");
            set(&app, |s| {
                s.status = "error".into();
                s.error = Some(msg.clone());
            });
            msg
        })?;
        set(&app, |s| {
            s.status = "installing".into();
        });
        app.request_restart();
        Ok(())
    }
}

/// app_info op 实现（远程端只读展示：版本＋最近一次检查的最新版）
#[cfg(desktop)]
pub fn app_info_inner(app: &AppHandle) -> Result<Value, String> {
    serde_json::to_value(snapshot(app)).map_err(|e| e.to_string())
}

// ==================== mobile 空壳（Android 远程客户端） ====================
// 应用内更新是桌面能力（updater 插件 desktop-only 注册，见 lib.rs）；命令
// 名保留注册以免 invoke 报 unknown，业务全走远程 HTTP 的 app_info。

#[cfg(mobile)]
fn mobile_state(app: &AppHandle) -> UpdateState {
    UpdateState {
        current: app.package_info().version.to_string(),
        status: "idle".into(),
        latest: None,
        notes: None,
        downloaded: 0,
        total: 0,
        error: None,
        checked_at: 0,
    }
}

#[cfg(mobile)]
#[tauri::command]
pub async fn updater_status(app: AppHandle) -> Result<UpdateState, String> {
    Ok(mobile_state(&app))
}

#[cfg(mobile)]
#[tauri::command]
pub async fn updater_check() -> Result<UpdateState, String> {
    Err("应用内更新仅桌面端支持".into())
}

#[cfg(mobile)]
#[tauri::command]
pub async fn updater_install() -> Result<(), String> {
    Err("应用内更新仅桌面端支持".into())
}

#[cfg(mobile)]
pub fn spawn_auto_check() {}

#[cfg(mobile)]
pub fn app_info_inner(app: &AppHandle) -> Result<Value, String> {
    serde_json::to_value(mobile_state(app)).map_err(|e| e.to_string())
}

// 测试体量增长后独立文件维护（与 store/chatlog 同款 #[path] 模式）
#[cfg(test)]
#[path = "updater_tests.rs"]
mod tests;
