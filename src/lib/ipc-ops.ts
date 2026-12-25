/**
 * command → 远程 HTTP op 映射表（从 ipc.ts 拆出，纯数据层）。
 * null op＝远程通道未开放；参数名差异（requestId → request_id）在 args
 * 转换里显式处理（tauri invoke 自动转蛇形，HTTP op 侧手写解析）。
 */

export interface OpSpec {
	op: string | null;
	args?: (a: Record<string, unknown>) => Record<string, unknown>;
	ret?: (d: unknown) => unknown;
	silent?: boolean; // 远程下无意义：静默成功（不报 Unsupported）
}

export const OPS: Record<string, OpSpec> = {
	read_session: { op: "read_session" },
	// 增量跟随 + 尾锚（主视图外部写入跟随）：args 蛇形转换同 respond_* 惯例
	// （HTTP op 侧手写解析，tauri invoke 侧自动转）
	session_tail: { op: "session_tail" },
	follow_session: {
		op: "follow_session",
		args: (a) => ({ file: a.file, offset: a.offset, tail_uuid: a.tailUuid }),
	},
	list_projects: { op: "projects" },
	side_groups: { op: "side_groups" },
	// 会话总结段（digest 视图）：订阅集合的回合收尾总结，按项目分组
	digest_groups: { op: "digest_groups" },
	// 会话内容深入搜索（全局搜索第三级，人工触发）：订阅集合流式扫描
	content_search: { op: "content_search" },
	side_groups_fast: { op: "side_groups_fast" },
	session_statuses: { op: "statuses" },
	active_sessions: { op: "active", ret: (d) => (d as { ids?: string[] })?.ids ?? [] },
	find_session_by_id: { op: "find_session" },
	// 孤儿进程是 Mac 本机注册表概念，远程无对应 op：空清单兜底（UI 无孤儿态）
	orphan_statuses: { op: null, silent: true, ret: () => [] },
	kill_orphan: { op: null },
	append_user_message: { op: "append_user_message" },
	start_session: { op: "start" },
	send_message: { op: "send" },
	interrupt_session: { op: "interrupt" },
	stop_session: { op: "stop" },
	pending_requests: { op: "pending_requests" },
	respond_permission: {
		op: "respond_permission",
		args: (a) => ({ ...a, request_id: a.requestId, requestId: undefined }),
	},
	respond_ask: {
		op: "respond_ask",
		args: (a) => ({ ...a, request_id: a.requestId, requestId: undefined }),
	},
	edit_resend: { op: null },
	// 回退（/rewind 等价物）：会话截断＋代码快照回滚，远程开放
	rewind_conversation: { op: "rewind_conversation" },
	rewind_files: { op: "rewind_files" },
	save_dir_sub: { op: "save_dir" },
	// 侧栏自定义分组（目录视图管理＋自定义目录管理）
	dir_view_add: { op: "dir_view_add" },
	dir_view_disband: { op: "dir_view_disband" },
	aggregate_siblings: { op: "aggregate_siblings" },
	smart_create: { op: "smart_create" },
	smart_remove: { op: "smart_remove" },
	smart_disband: { op: "smart_disband" },
	remove_dir_sub: { op: null },
	remove_import_sub: { op: null },
	remove_import_group: { op: null },
	trash_sessions: { op: "trash" },
	import_sessions: { op: "import" },
	// get_subs 只用 archived 字段：archived_get 包装成同构返回
	get_subs: { op: "archived_get", ret: (d) => ({ archived: (d as { ids?: string[] })?.ids ?? [] }) },
	set_archived: { op: "archive_set", ret: (d) => (d as { ids?: string[] })?.ids ?? [] },
	// 会话委托标记（远程态手动修正入口；side_groups 载荷已随带 delegated）
	delegated_get: {
		op: "delegated_get",
		ret: (d) => (d as Record<string, unknown>) ?? {},
	},
	set_delegated: {
		op: "delegated_set",
		args: (a) => ({
			ids: a.ids,
			delegated: a.delegated,
			device: a.device,
			deviceName: a.deviceName,
		}),
		ret: (d) => (d as Record<string, unknown>) ?? {},
	},
	// 完成提醒打/清（会话右键/组头目录菜单；side_groups 载荷已随带 watch 集合）
	set_watch: { op: "watch_set" },
	hook_installed: { op: "hook_status", ret: (d) => !!(d as { installed?: boolean })?.installed },
	// 桌面本地行为（配置开关/窗口/Dock/日志/更新/资源读取）：远程下静默或未开放
	hook_set: { op: null },
	set_auto_tools: { op: null, silent: true },
	set_auto_exit_plan: { op: null, silent: true },
	set_dock_hidden: { op: null, silent: true },
	set_window_theme: { op: null, silent: true },
	js_log: { op: null, silent: true },
	cc_check_update: { op: null },
	cc_update: { op: null },
	// 应用更新：状态快照远程只读开放（app_info——面板展示桌面端版本与最新版）；
	// 检查/安装是桌面本地行为，远程不开放（远程面板只做提示引导）
	updater_status: { op: "app_info" },
	updater_check: { op: null },
	updater_install: { op: null },
	// 资源只读清单（含 skills）：远程开放（输入框斜杠补全手机端同款可用）
	project_resources: { op: "project_resources" },
	// 资源内容读取（路径围栏在 Rust 侧：仅 ~/.claude 与项目子树）：远程同款放行，
	// 平板／宽屏手机的项目资源查看器可用
	read_text_file: { op: "read_text_file" },
	// 会话委托/回拉＋远端跟进（delegate.rs；桌面态 tauri command 同名，远程态 HTTP op）
	delegate_session: {
		op: "delegate_session",
		args: (a) => ({ sid: a.sid, device: a.device, message: a.message }),
	},
	recall_session: {
		op: "recall_session",
		args: (a) => ({
			sid: a.sid,
			device: a.device,
			stopRemote: a.stopRemote,
			cwd: a.cwd,
		}),
	},
	recall_project: {
		op: "recall_project",
		args: (a) => ({ cwd: a.cwd, device: a.device }),
	},
	sync_project: {
		op: "sync_project",
		args: (a) => ({ cwd: a.cwd, device: a.device, code: a.code, force: a.force, mode: a.mode }),
	},
	// 手动代码同步（tar 快照 / git GitHub 拉取两形态＋指纹门控；force 跳过门控）
	project_sync: {
		op: "project_sync",
		args: (a) => ({ cwd: a.cwd, device: a.device, force: a.force, mode: a.mode }),
	},
	// 同步状态面（订阅目录 × 设备逐项目门控判定；同步对话框数据源）
	sync_status: { op: "sync_status", args: (a) => ({ device: a.device }) },
	device_sessions: { op: "device_sessions", args: (a) => ({ cwd: a.cwd }) },
	device_session_tail: {
		op: "device_session_tail",
		args: (a) => ({ device: a.device, cwd: a.cwd, sid: a.sid, n: a.n }),
	},
	device_send: {
		op: "device_send",
		args: (a) => ({ device: a.device, sid: a.sid, text: a.text }),
	},
	// 会话消息路由（异机会话桌面插话）：本机返回 {local:true}，异机经远端直发
	session_deliver: {
		op: "session_deliver",
		args: (a) => ({ cwd: a.cwd, sid: a.sid, text: a.text }),
	},
	// 新会话派远端设备跑（UI 设备路由用；Rust 侧经 pathMap 映射 cwd）
	dispatch_task: {
		op: "dispatch_task",
		args: (a) => ({ cwd: a.cwd, text: a.text, device: a.device, execution: a.execution }),
	},
	device_interrupt: {
		op: "device_interrupt",
		args: (a) => ({ device: a.device, sid: a.sid }),
	},
	// 派发记录（dispatch_task/device_send/delegate 的落盘；Rust 单一数据源）
	dispatch_log: { op: "dispatch_log" },
	env_push: { op: "env_push", args: (a) => ({ device: a.device, force: a.force }) },
};