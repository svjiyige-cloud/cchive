mod activity;
mod ask;
mod autostart;
mod blocks;
mod ccproc;
mod execution;
mod chatline;
mod chatlog;
mod cli;
mod completion;
mod devices;
mod delegate;
mod project_sync;
mod dispatch_log;
mod env_push;
mod device_ops;
mod recall;
mod digest;
mod hooks;
mod http;
mod http_remote;
// 侧栏分组聚合（设备分组＋父级目录视图）：store 扫描与 subs 拼装共用
mod grouping;
mod jsonline;
// 会话分发关联（子→主）：分发路径记录、子会话侧跳转主会话
mod lineage;
mod metacache;
pub mod search;
// 桌面专属三件：集成终端（PTY）＋终端窗口＋新建项目快捷键——依赖 desktop-only
// 插件（global-shortcut/portable-pty），mobile 下整模块不编译（Android 远程
// 客户端不调这些 command，invoke_handler 按 target 拆两份）
#[cfg(desktop)]
mod newproj;
// 跨平台主目录（HOME → USERPROFILE）：Windows 无 HOME，全仓路径收敛于此
mod paths;
// MCP 一键安装（设置 →「MCP」）：自更新通道 tarball → current 链接 → claude mcp add
#[cfg(desktop)]
mod mcp_install;
mod providers;
mod remote;
// 异机会话实时活跃：轮询设备 agent statuses，绿点/活跃筛选不再等 5 分钟同步档
mod remote_activity;
// 会话消息路由（异机会话桌面插话：本机 / 远端设备归属判定＋远端直发）
mod remote_route;
mod resources;
// 侧栏自定义分组（按目录显示配置＋自定义目录）：cchive.json 持久化，单一数据源
mod smartdirs;
// 移动端文件 IPC 与更新下载（Android 应用内更新）：mobile 下整模块编译
#[cfg(mobile)]
mod mobile_ipc;
// 远程客户端（HTTP+SSE 连 Mac 桌面端）：Android 形态专属——desktop 目标下
// 全模块 dead_code（命令只进 mobile 的 invoke_handler），cfg 门控免 17 条警告
#[cfg(mobile)]
mod remote_client;
mod store;
mod subs;
#[cfg(desktop)]
mod term;
#[cfg(desktop)]
mod termwin;
// 原子窗口 frame（macOS setFrame 一次改位置+宽度）：侧栏收起防多跳闪烁
#[cfg(desktop)]
mod winframe;
mod updater;
// 窗口控制命令（js_log/set_window_theme/toggle_maximize/set_dock_hidden）
mod winctl;
// 外链打开（markdown 链接交系统浏览器，不在 WebView 内导航）
mod openlink;
mod watcher;
// 闲置销毁/冷建是桌面常驻语义（mobile 无窗口生命周期，Android 端曾因
// ensure_main 的 unminimize（desktop-only API）编译失败）
#[cfg(desktop)]
mod winidle;
mod webfetch;
// 订阅白名单自愈（断供修复：改名入盘/停机窗口/漏事件的对账层）
mod whitelist;

// 菜单栏图标是桌面专属（tray-icon 不支持 Android）：mobile 下给同名空壳
// （tray_stub.rs），ccproc/watcher 里的 tray::refresh 调用点无需条件编译
#[cfg(desktop)]
mod tray;
#[cfg(mobile)]
#[path = "tray_stub.rs"]
mod tray;

use activity::Orphans;
use ccproc::Procs;
// 应用菜单仅 macOS（Windows 见 setup 内注释；mobile 本就不编）
#[cfg(all(desktop, target_os = "macos"))]
use tauri::menu::{MenuBuilder, MenuItem, SubmenuBuilder};
use tauri::Manager;

/// 平台探针：前端据此选择本地（桌面直连 Rust）或远程（HTTP＋SSE 连 Mac）模式
#[tauri::command]
fn app_runtime() -> String {
    if cfg!(desktop) {
        "desktop".into()
    } else {
        "mobile".into()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            // 主窗口点 X → 隐藏而非退出（常驻语义：菜单栏图标常驻入口，真正的
            // 退出只走菜单栏右键「退出」/Cmd+Q；常规 Dock 模式下点 Dock 图标
            // 经 RunEvent::Reopen 唤回）。终端窗口不在此列（见下）
            #[cfg(desktop)]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                    // 常驻语义的内存代价回收：持续隐藏 30min 且无生成中会话
                    // → 销毁 WebView，唤起时冷建（winidle）
                    winidle::arm(window.app_handle());
                }
            }
            // 终端窗口红灯＝真关闭：放行前先杀该窗口的 PTY（shell 与其中
            // 跑着的命令一并收走）；快捷键 toggle 的隐藏路径不经这里
            #[cfg(desktop)]
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if window.label() == termwin::WIN {
                    termwin::on_close(window.app_handle());
                }
            }
        })
        .setup(|app| {
            // Android：清更新遗留旧 APK（比当前版本旧的 + .part 半成品）
            #[cfg(mobile)]
            mobile_ipc::cleanup_old_update_apks(app.handle());
            #[cfg(desktop)]
            {
                // 启动灰屏治理：首帧（WKWebView 绘制前）露出的是 NSWindow 原生背景（系统灰），
                // 按系统外观预设成会话区 --background token 色（窗口 hidden 创建、设完色才 show）。
                // wry 的 set_background_color 只作用于 WKWebView（underPage 一层），
                // 窗口本体/titlebar（Overlay 透出）必须直设 NSWindow.backgroundColor
                if let Some(w) = app.get_webview_window("main") {
                    // 底色预设/dev 标题抽到 winidle::paint_main（闲置销毁后的
                    // 冷建复用同款，见 winidle::ensure_main）
                    winidle::paint_main(&w);
                    // 配置里窗口 visible:false：设完底色再显示，第一帧即正确色
                    let _ = w.show();
                }

                // 原生菜单：webview 卡死时的自愈通道（Cmd+R 重载不依赖 JS 存活）。
                // macOS 的编辑快捷键（⌘A/Z/X/C/V）经菜单 responder chain 分发到 webview——
                // 自定义菜单会顶掉系统默认 Edit 菜单，必须显式补回这些预定义项，
                // 否则输入框的全选/撤销/复制粘贴全部失效。
                // Windows 不设应用菜单（set_menu 会在窗口顶渲染菜单栏，与 Overlay
                // 标题栏 UI 冲突）：reload 通道收进托盘右键菜单（tray.rs）
                #[cfg(target_os = "macos")]
                {
                    let edit = SubmenuBuilder::new(app, "编辑")
                        .undo()
                        .redo()
                        .separator()
                        .cut()
                        .copy()
                        .paste()
                        .select_all()
                        .build()?;
                    let reload = MenuItem::with_id(
                        app,
                        "cchive-reload",
                        "重新加载界面",
                        true,
                        Some("CmdOrCtrl+R"),
                    )?;
                    let menu = MenuBuilder::new(app).item(&edit).item(&reload).build()?;
                    app.set_menu(menu)?;
                }

                // 菜单栏常驻图标（等待确认置顶 + 数字角标；失焦通知的权限请求在 setup 顺带授权）
                tray::setup(app.handle())?;
                {
                    use tauri::plugin::PermissionState;
                    use tauri_plugin_notification::NotificationExt;
                    if app.notification().permission_state()? == PermissionState::Prompt {
                        let _ = app.notification().request_permission();
                    }
                }

                let procs: Procs = ccproc::new_state();
                app.manage(procs.clone());
                app.manage(winidle::MainIdle::default());
                ccproc::spawn_reaper(app.handle().clone(), procs);

                // 集成终端：PTY 注册表注入 + 全局快捷键注册（cchive-term.json）
                #[cfg(desktop)]
                {
                    let terms: term::Terms = term::new_state();
                    app.manage(terms);
                    termwin::init(app.handle());
                    // 新建项目全局快捷键：注册在 newproj::init（setup 阶段）
                    newproj::init(app.handle());
                }

                // 目录监听（FSEvents）：jsonl 写入/增删 → activity/store 事件广播，
                // 前端轮询全部退化为事件维护 + 低频兜底。句柄先注入再启动线程
                watcher::set_app(app.handle().clone());
                watcher::start();

                // 异机会话实时活跃（2026-11-11）：轮询注册设备 agent 的 statuses，
                // 结果并入 activity::active_ids 并经 activity_changed 即时广播
                remote_activity::start();

                // 启动白名单对账：停机期间（重启/睡眠）新建的会话没有事件可收，
                // 这里补「订阅表落盘之后出现」的会话进勾选（显式取消的不复活）
                {
                    let app_e = app.handle().clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if whitelist::reconcile_dir_sessions(true) > 0 {
                            watcher::emit_store_changed(&app_e);
                        }
                    });
                }

                // 进程注册表对账：崩溃/强退遗留的 claude 孤儿进程识别入册
                // （UI 标「后台运行」，跑完或手动停止后自动清除）
                let orphans: Orphans = activity::new_orphans();
                *orphans.blocking_lock() = activity::reconcile_orphans();
                app.manage(orphans);

                // 回收站清扫：启动即扫 + 每小时（7 天未恢复彻底删除）
                store::sweep_trash();

                // hook 打点已启用则重刷一次 command：node 绝对路径探测在版本升级后可能
                // 变化（旧版裸 node 在 GUI 拉起的 cc 里 127 失败）；幂等替换，无变化不写盘
                if hooks::hook_installed_at_inner() {
                    let _ = hooks::hook_install_inner();
                }
                tauri::async_runtime::spawn(async {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                        store::sweep_trash();
                    }
                });

                // MCP 后端：localhost HTTP（mcp/dist/index.js 通过端口文件接入）
                http::spawn(app.handle().clone());

                // 应用内更新：启动静默检查（结果走 updater_changed 事件广播）
                updater::spawn_auto_check(app.handle().clone());
                autostart::setup(app.handle());

                // 远程访问（手机客户端）：配置开启则拉起 0.0.0.0 鉴权通道 + SSE 事件桥
                if remote::read_cfg().enabled {
                    http_remote::spawn_remote(app.handle().clone());
                }
            }

            #[cfg(mobile)]
            {
                // Android 形态是远程客户端：无本地数据源与 cc 进程，只求通知权限
                // 与 state 骨架齐整（误 invoke 不至于 panic），业务全走远程 HTTP
                use tauri::plugin::PermissionState;
                use tauri_plugin_notification::NotificationExt;
                if app.notification().permission_state()? == PermissionState::Prompt {
                    let _ = app.notification().request_permission();
                }
                let procs: Procs = ccproc::new_state();
                app.manage(procs);
                let orphans: Orphans = activity::new_orphans();
                app.manage(orphans);
            }
            Ok(())
        });
    // 应用内更新是桌面专属插件（mobile 不注册——Android 远程客户端无本地
    // 更新，命令空壳见 updater.rs；端点与签名公钥配置在 tauri.conf.json）
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent, None,
    ));
    // 全局快捷键：终端（termwin::init 注册）与新建项目（newproj::init 注册）
    // 共用 handler，按触发键分流；快捷键字符串可运行时在设置里改（各自
    // 的 set_settings 重注册）
    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(|app, shortcut, event| {
                if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                    if newproj::is_mine(shortcut) {
                        newproj::fire(app);
                    } else {
                        termwin::toggle(app);
                    }
                }
            })
            .build(),
    );
    // 菜单事件是桌面专属 Builder 方法：cfg shadowing 接回链上（mobile 无此方法）
    #[cfg(desktop)]
    let builder = builder.on_menu_event(|app, event| {
        if event.id == "cchive-reload" {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.eval("location.reload()");
            }
        }
    });
    builder
        .invoke_handler({
            // generate_handler 需编译期完整列表——桌面专属 command（集成终端/
            // 新建项目）按 target 拆两份（mobile 客户端不调用，前端按平台裁剪）
            #[cfg(desktop)]
            {
                tauri::generate_handler![
                    store::list_projects,
                    store::find_session_by_id,
                    digest::digest_groups,
                    search::content_search,
                    store::clean_empty_sessions,
                    store::delete_sessions,
                    store::trash_sessions,
                    activity::active_sessions,
                    activity::orphan_statuses,
                    activity::kill_orphan,
                    hooks::hook_set,
                    hooks::hook_installed,
                    chatlog::read_session,
                    chatlog::follow_session,
                    chatlog::session_tail,
                    chatlog::append_user_message,
                    chatlog::edit_resend,
                    chatlog::rewind_conversation,
                    ccproc::rewind_files,
                    subs::get_subs,
                    subs::set_archived,
                    subs::set_delegated,
                    subs::set_watch,
                    delegate::delegate_session,
                    recall::recall_session,
                    recall::recall_project,
                    delegate::sync_project,
                    project_sync::project_sync,
                    project_sync::sync_status,
                    devices::dispatch_task,
                    devices::device_list,
                    devices::device_save,
                    devices::device_remove,
                    device_ops::device_sessions,
                    device_ops::device_session_tail,
                    device_ops::device_send,
                    device_ops::device_interrupt,
                    remote_route::session_route,
                    remote_route::session_send_remote,
                    dispatch_log::dispatch_log,
                    env_push::env_push,
                    subs::save_dir_sub,
                    subs::remove_dir_sub,
                    subs::remove_import_sub,
                    subs::remove_import_group,
                    subs::import_sessions,
                    subs::side_groups,
                    subs::side_groups_fast,
                    smartdirs::dir_view_add,
                    smartdirs::dir_view_disband,
                    smartdirs::aggregate_siblings,
                    smartdirs::smart_create,
                    smartdirs::smart_remove,
                    smartdirs::smart_disband,
                    ccproc::start_session,
                    ccproc::send_message,
                    ccproc::cancel_queued_message,
                    ccproc::respond_permission,
                    ccproc::set_auto_exit_plan,
                    ccproc::set_auto_tools,
                    ask::respond_ask,
                    ask::pending_requests,
                    ccproc::stop_session,
                    ccproc::interrupt_session,
                    ccproc::session_statuses,
                    cli::resolve_claude,
                    cli::cc_check_update,
                    cli::cc_update,
                    updater::updater_status,
                    updater::updater_check,
                    updater::updater_install,
                    resources::project_resources,
                    resources::read_text_file,
                    winctl::js_log,
                    winctl::set_window_theme,
                    winctl::toggle_maximize,
                    winctl::set_dock_hidden,
                    openlink::open_external,
                    autostart::autostart_status,
                    autostart::set_autostart,
                    remote::remote_access_status,
                    remote::remote_access_set,
                    term::term_create,
                    term::term_write,
                    term::term_resize,
                    term::term_kill,
                    termwin::term_get_settings,
                    termwin::term_set_settings,
                    winframe::set_window_frame,
                    providers::providers_get,
                    providers::providers_set,
                    newproj::newproj_suggest,
                    newproj::newproj_create,
                    newproj::newproj_get_settings,
                    newproj::newproj_set_settings,
                    mcp_install::mcp_install_status,
                    mcp_install::mcp_install_latest,
                    mcp_install::mcp_register_claude,
                    app_runtime,
                    webfetch::http_json,
                ]
            }
            #[cfg(mobile)]
            {
                tauri::generate_handler![
                    store::list_projects,
                    store::find_session_by_id,
                    digest::digest_groups,
                    search::content_search,
                    store::clean_empty_sessions,
                    activity::orphan_statuses,
                    activity::kill_orphan,
                    hooks::hook_set,
                    hooks::hook_installed,
                    chatlog::read_session,
                    chatlog::follow_session,
                    chatlog::session_tail,
                    chatlog::append_user_message,
                    chatlog::edit_resend,
                    chatlog::rewind_conversation,
                    ccproc::rewind_files,
                    subs::get_subs,
                    subs::set_archived,
                    subs::set_delegated,
                    subs::set_watch,
                    delegate::delegate_session,
                    recall::recall_session,
                    recall::recall_project,
                    delegate::sync_project,
                    project_sync::project_sync,
                    project_sync::sync_status,
                    devices::dispatch_task,
                    devices::device_list,
                    devices::device_save,
                    devices::device_remove,
                    device_ops::device_sessions,
                    device_ops::device_session_tail,
                    device_ops::device_send,
                    device_ops::device_interrupt,
                    remote_route::session_route,
                    remote_route::session_send_remote,
                    dispatch_log::dispatch_log,
                    env_push::env_push,
                    subs::save_dir_sub,
                    subs::remove_dir_sub,
                    subs::remove_import_sub,
                    subs::remove_import_group,
                    subs::import_sessions,
                    subs::side_groups,
                    subs::side_groups_fast,
                    smartdirs::dir_view_add,
                    smartdirs::dir_view_disband,
                    smartdirs::aggregate_siblings,
                    smartdirs::smart_create,
                    smartdirs::smart_remove,
                    smartdirs::smart_disband,
                    ccproc::start_session,
                    ccproc::send_message,
                    ccproc::cancel_queued_message,
                    ccproc::respond_permission,
                    ccproc::set_auto_exit_plan,
                    ccproc::set_auto_tools,
                    ask::respond_ask,
                    ask::pending_requests,
                    ccproc::stop_session,
                    ccproc::interrupt_session,
                    ccproc::session_statuses,
                    cli::resolve_claude,
                    cli::cc_check_update,
                    cli::cc_update,
                    updater::updater_status,
                    updater::updater_check,
                    updater::updater_install,
                    resources::project_resources,
                    resources::read_text_file,
                    winctl::js_log,
                    winctl::set_window_theme,
                    winctl::toggle_maximize,
                    winctl::set_dock_hidden,
                    openlink::open_external,
                    autostart::autostart_status,
                    autostart::set_autostart,
                    remote::remote_access_status,
                    remote::remote_access_set,
                    app_runtime,
                    mobile_ipc::download_to_cache,
                    mobile_ipc::write_cache_flag,
                    mobile_ipc::read_cache_flag,
                    remote_client::remote_call,
                    remote_client::pair_probe,
                    remote_client::auto_pair,
                    remote_client::remote_set,
                    remote_client::remote_clear,
                    webfetch::http_json,
                ]
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // 正常退出（关窗/Cmd+Q/app.exit/restart 全部路径）：
            // 杀掉注册表里全部进程并清空——不留看不见的后台孤儿
            #[cfg(desktop)]
            if let tauri::RunEvent::Exit = event {
                activity::shutdown_cleanup();
                // 集成终端同样全清：会话面板/独立窗口的所有 shell 一并收走
                if let Some(terms) = app.try_state::<term::Terms>() {
                    term::kill_all(&terms);
                }
                // 关闭留快照：下次启动侧栏零扫描秒渲染（扫描线程也会中途落盘，双保险）
                metacache::persist_meta_cache();
                digest::persist_digest_cache();
            }
            // 常驻语义的唤回：主窗口点 X 只是隐藏，常规 Dock 模式下点 Dock 图标
            // 重开主窗（macOS Reopen；菜单栏「打开 CCHive」走 tray::show_main）。
            // 主窗可能已被闲置回收（winidle），统一走 ensure_main 冷建
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                winidle::ensure_main(app);
            }
            // 闲置回收销毁主窗（唯一窗口）触发的退出请求：拦下保托盘常驻；
            // 用户主动退出（Cmd+Q／菜单）不走此分支，放行
            #[cfg(desktop)]
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
                winidle::guard_exit(&api);
            }
        });
}
