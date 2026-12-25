export interface SessionMeta {
	id: string;
	file: string;
	cwd: string;
	title: string;
	last_active: number;
	msg_count: number;
	size_bytes: number;
	is_empty: boolean;
	/** 路由判定会话（collector-router 每批判定产生）：标题前带路由指示，
	 *  搜索「路由／判定／router／judge」直达；派发出去干活的会话不带这个标记 */
	judge?: boolean;
	/** 路由派发会话（collector-router 派到本项目执行的任务书会话）：
	 *  普通视图可见，标题前带专属派发图标（与判定会话的 Route 图标区分）；
	 *  搜索「派发／dispatch」直达 */
	dispatch?: boolean;
	/** 外部打开的会话：用户在终端直接跑 cc（ghostty 里 p 命令等交互式），
	 *  而非本应用/sdk 拉起。判据＝jsonl 首条用户行 entrypoint=cli（Rust 侧）；
	 *  侧栏「外部」筛选与搜索「外部／external／终端」直达 */
	external?: boolean;
	/** 系统会话：定时任务／统筹发版／通知续做／巡检告警等自动化体系派出的
	 *  会话（判据＝显示标题以 `【` 开头，Rust 侧）。最近活跃区「隐藏系统
	 *  会话」滤它；搜索「系统／定时／system」直达 */
	system?: boolean;
}

/** 分发关联的主会话快照（Rust lineage::ParentLink 同构） */
export interface ParentLink {
	sid: string;
	title: string;
	at: number;
}

export interface ProjectGroup {
	cwd: string;
	sessions: SessionMeta[];
	last_active: number;
}

export interface Block {
	type: "text" | "thinking" | "tool_use" | "tool_result" | "image";
	text?: string | null;
	name?: string | null;
	input?: string | null;
	is_error?: boolean;
	/** image: media_type（image/png 等），拼 data URL 用 */
	media?: string | null;
	/** image: base64 数据 */
	data?: string | null;
}

/** 输入框粘贴的附件图（发送链路用）：media＝media_type，data＝base64 */
export interface ImageAttach {
	media: string;
	data: string;
}

/** 待发队列条目：遗留补发时图片随文本一起保真（旧版 localStorage 是纯
 *  string[]，读取时归一化为 { text } 形态） */
export interface QueueItem {
	text: string;
	images?: ImageAttach[];
}

export interface ChatMessage {
	uuid: string;
	role: "user" | "assistant";
	ts?: string | null;
	blocks: Block[];
	local?: boolean; // 前端乐观渲染，未被流回显确认
	queued?: boolean; // 生成中插入（cc 队列吸收，jsonl 无独立 user 行；编辑/回退定位跳过）
	compact?: boolean; // cc 上下文压缩续接（isCompactSummary）：系统注入总结，非用户输入
	tokens?: number | null; // assistant 轮 usage 合计（input+output+cache 读/建）
	model?: string | null; // assistant 行的生成模型（message.model）——品牌徽标用
}

export type CcEventKind =
	| "init"
	| "assistant"
	| "user"
	| "result"
	| "permission"
	| "ask"
	| "permission_cleared"
	| "inject"
	| "queue_cancel"
	| "queue_lifecycle" // 插话队列生命周期（command_lifecycle 转发）：queued→started（消费开始，撤回窗口关闭）→completed
	| "provider_info" // /provider 无参：当前渠道＋可用名单回显
	| "provider_switched" // /provider 切换完成（头部徽章由 statuses 自动刷新）
	| "stderr"
	| "exit"
	| "system"
	| "log";

export interface CcEvent {
	key: string;
	liveSid: string | null;
	kind: CcEventKind;
	data: any;
}

export interface ProcStatus {
	execution?: ActiveView["execution"];
	key: string;
	live_sid: string | null;
	cwd: string;
	running: boolean;
	idle_secs: number;
	kill_in_secs: number;
	pending_perms: number;
	/** turn 进行中（Rust turn_done_at=None 同口径；turn 边界 proc_changed 广播）。
	 *  外部发起的 turn（路由派发/agent 注入/队列消费）没有本 UI 发送动作给
	 *  generating 置位，靠它对齐；旧远端缺省 undefined＝false 不生效 */
	turn_running?: boolean;
	/** 溢出 provider 名（null＝默认渠道继承 settings.json） */
	provider: string | null;
}

/** 会话委托标记（Rust SubsFile.delegated 同构）：sid → 目标设备 */
export interface DelegatedInfo {
	device: string;
	device_name: string;
	at: number;
}

/** 崩溃/强退遗留的 claude 进程（app 重启后凭注册表 pid 找回） */
export interface OrphanStatus {
	sid: string | null;
	pid: number;
	cwd: string;
	file: string | null;
}

export interface AskOption {
	label: string;
	description?: string;
}

/** AskUserQuestion 的单题（有 options 走选项点选，无 options 走自由输入） */
export interface AskQuestion {
	question: string;
	header?: string;
	options?: AskOption[];
	multiSelect?: boolean;
	kind?: string; // choice（默认）/ text / number
}

export interface PermReq {
	id: string;
	/** ask = AskUserQuestion 类提问（questions 渲染答题卡）；缺省 = 普通权限请求 */
	kind?: "ask" | "permission";
	tool_name?: string;
	input?: unknown;
	questions?: AskQuestion[];
}

export interface ActiveView {
	execution?: { agent: "claude" | "codex"; model?: string; effort?: string };
	/** 事件路由键：已有会话 = 会话 id；新会话 = 前端生成的 uuid */
	key: string;
	/** 真实 cc 会话 id（进程 init 后写入；已有会话 = key） */
	sessionId: string | null;
	cwd: string;
	file: string | null;
	title: string;
	/** 新会话目标设备：null/缺省 = 本机；设备 id = 首条消息经 dispatch_task 派远端 */
	device?: string | null;
}

export type PermissionMode =
	| "default"
	| "acceptEdits"
	| "plan"
	| "bypassPermissions";

/** 输入框发送方式：send = ⏎ 发送 / ⇧⏎ 换行；newline = ⏎ 换行 / ⌘⏎ 发送 */
export type SendMode = "send" | "newline";

/** 消息级回退（/rewind 等价物）：both＝代码＋会话（重来）；files＝只回滚磁盘文件 */
export type RewindMode = "both" | "conversation" | "files";

/** 总结段卡片（digest 视图）：回合收尾的总结性文本；会话定位在 DigestSession 层 */
export interface DigestItem {
	uuid: string;
	/** 消息 ISO 时间戳（原始串，展示用；可能为空） */
	ts: string | null;
	/** 排序键（消息时间 unix 秒，缺省回会话 mtime） */
	ts_unix: number;
	/** 第几轮（按真实用户输入计，１起） */
	turn: number;
	/** 命中原因：len＝长度达标／structure＝结构化 */
	reason: string;
	text: string;
}

/** 会话分组：一个会话的全部总结段（轮次升序，顺着读演进） */
export interface DigestSession {
	session_id: string;
	title: string;
	file: string;
	last_active: number;
	items: DigestItem[];
}

/** 深入搜索单会话命中（全局搜索第三级）：定位信息＋命中规模＋首条预览 */
export interface ContentHit {
	session_id: string;
	title: string;
	file: string;
	cwd: string;
	count: number;
	preview: string;
}

/** 总结段项目分组（会话按最新降序，项目组间也按最新降序） */
export interface DigestGroup {
	cwd: string;
	last_active: number;
	sessions: DigestSession[];
}
