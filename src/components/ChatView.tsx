import {
	ArrowLeft,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	CloudDownload,
	CloudUpload,
	FolderOpen,
	Library,
	MessageSquare,
	PanelLeftClose,
	PanelLeftOpen,
	Search,
	Terminal as TerminalIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import AskCard, { emptyAskDraft, type AskDraft } from "@/components/AskCard";
import ChatComposer from "@/components/ChatComposer";
import ChatSearch from "@/components/ChatSearch";
import MessageItem, { ThinkingBlock, ToolBlock } from "@/components/MessageItem";
import PermCard from "@/components/PermCard";
import CompactJump from "@/components/CompactJump";
import ParentLinkBar from "@/components/ParentLinkBar";
import ProcessRun from "@/components/ProcessRun";
import ProjectResources from "@/components/ProjectResources";
import SessionEmptyState from "@/components/SessionEmptyState";
import ScrollToBottom from "@/components/ScrollToBottom";
import ScrollToTop from "@/components/ScrollToTop";
import StatusPill from "@/components/StatusPill";
import TerminalPanel from "@/components/TerminalPanel";
import { closeAllSessions } from "@/hooks/useTerminal";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import useChatSearch from "@/hooks/useChatSearch";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { isCommandMsg, isCompactMsg, isCrossSessionMsg, isInterruptMsg, isTaskNoticeMsg } from "@/lib/utils";
import { groupProcessRuns, type Row } from "@/lib/processRuns";
import { MODES } from "@/lib/permModes";
import { isWindows, modPrefix } from "@/lib/platform";
import { useT } from "@/i18n";
import { dragRegionProps, ipcMode, ipcRuntime } from "@/lib/ipc";
import type {
	ActiveView,
	ChatMessage,
	DelegatedInfo,
	ImageAttach,
	OrphanStatus,
	ParentLink,
	PermReq,
	PermissionMode,
	ProcStatus,
	QueueItem,
	RewindMode,
	SendMode,
} from "@/lib/types";

/** token 数紧凑格式：1234 → 1.2k，1234567 → 1.2M（头部一行小字，不占宽） */
function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

// 离开位置存档（重开窗口回到原处）：单 key map（viewKey → 行锚 rk + ts），
// 条目按 ts 淘汰防膨胀；贴底离开不存档（重开默认落底）
const SCROLL_POS_KEY = "cchive-scrollpos";
type ScrollPosMap = Record<string, { rk: string; ts: number }>;
const readPosMap = (): ScrollPosMap => {
	try {
		return JSON.parse(localStorage.getItem(SCROLL_POS_KEY) ?? "{}") ?? {};
	} catch {
		return {};
	}
};
const persistPosMap = (m: ScrollPosMap) => localStorage.setItem(SCROLL_POS_KEY, JSON.stringify(m));
const writePos = (viewKey: string, rk: string) => {
	const m = readPosMap();
	m[viewKey] = { rk, ts: Date.now() };
	const keys = Object.keys(m);
	if (keys.length > 150)
		for (const k of keys.sort((a, b) => m[a].ts - m[b].ts).slice(0, keys.length - 150))
			delete m[k];
	persistPosMap(m);
};
const dropPos = (viewKey: string) => {
	const m = readPosMap();
	if (viewKey in m) {
		delete m[viewKey];
		persistPosMap(m);
	}
};
// 会话滚动位置恢复（2026-12-13 用户定案升级）：每次进入有存档锚的会话都
// 恢复（切走再切回保持住）；贴底无档→钉底起步，跟进口径不变

interface ChatViewProps {
	view: ActiveView | null;
	/** 分发关联（lineage）：本会话由某主会话分发而来时置顶显示跳转条 */
	parentLink?: ParentLink | null;
	/** 点跳转条：打开主会话（已订阅则侧栏同步定位） */
	onOpenParent?: (link: ParentLink) => void;
	messages: ChatMessage[];
	loading: boolean;
	generating: boolean;
	/** 切换历史（浏览器式 back/forward）栈深：0 = 无历史不显示按钮 */
	navBackLen?: number;
	navFwdLen?: number;
	/** 头部后退/前进按钮（窄屏保留——触屏无键盘，这是移动端唯一入口） */
	onNavBack?: () => void;
	onNavFwd?: () => void;
	/** 跳入会话后要定位到的消息 uuid（digest「定位到原片段」）：滚到并高亮片刻，消费即清 */
	focusUuid?: string | null;
	/** focusUuid 已消费（定位执行完），调用方清除待消费态 */
	onFocused?: () => void;
	perms: PermReq[];
	status: ProcStatus | null;
	/** jsonl 活跃（外部终端的 cc 正在写入该会话） */
	active?: boolean;
	/** app 重启前拉起的进程还在跑（凭注册表找回） */
	orphan?: OrphanStatus | null;
	onKillOrphan?: (pid: number) => void;
	/** 立即终止当前会话进程（状态徽章点击；区别于 onStop 的优雅中断） */
	onKill?: () => void;
	/** 编辑上一条消息重发（uuid 定位 + 原文校验前缀 + 新文本） */
	onEditResend?: (uuid: string, originalText: string, newText: string) => void;
	/** 消息级回退（/rewind 等价物）：uuid 定位 user 消息，三档模式 */
	onRewind?: (uuid: string, mode: RewindMode) => void;
	/** 队列撤回成功后的回填信号（seq 变化触发 Composer 预填并聚焦）；
	 *  发送失败回填同走此通道，images 可选一并恢复附件 */
	recallPrefill?: { seq: number; text: string; images?: ImageAttach[] } | null;
	/** 召回还没被消费的队列消息（cancel_async_message；成败由 queue_cancel 事件
	 *  回）：edit＝回填输入框改写，delete＝直接撤掉不回填 */
	onRecallQueued?: (uuid: string, mode: "edit" | "delete") => void;
	/** 生成中的排队消息（本轮结束自动发；条目可带图） */
	queue?: QueueItem[];
	onQueueRemove?: (i: number) => void;
	/** 一键插入全部待发消息（合并成一条，唤醒进程发送） */
	onQueueSendAll?: () => void;
	permMode: PermissionMode;
	onPermMode: (m: PermissionMode) => void;
	sendMode: SendMode;
	/** 发送（含粘贴附件图；2026-11-04 修复：旧签名只收 text，images 在这层
	 *  包装被静默丢弃——「预览有图、发出无图」的根因） */
	onSend: (text: string, images?: ImageAttach[]) => void;
	onStop: () => void;
	onRespondPerm: (id: string, allow: boolean) => void;
	/** AskUserQuestion 答题（answers + 自由作答） */
	onRespondAsk: (p: PermReq, answers: Record<string, string>, response?: string) => void;
	onBackToList: () => void;
	/** 侧栏收起态（桌面宽屏；窄屏单栏无此概念）：头部/空态按钮的图标与文案随它切换 */
	sidebarCollapsed?: boolean;
	/** 切换侧栏显隐（⌘B 同款） */
	onToggleSidebar?: () => void;
	/** 会话委托标记：头部切回拉形态＋输入区冻结提示 */
	delegated?: DelegatedInfo | null;
	/** 在线设备（委托下拉；由父层菜单打开/头部交互前刷新） */
	devices?: { id: string; name: string }[];
	/** 新会话目标设备写回（输入框上方选择条 → App.setView） */
	onDeviceChange?: (device: string | null) => void;
	onExecutionChange?: (v: ActiveView["execution"]) => void;
	onDelegate?: (deviceId: string) => void;
	onRecall?: () => void;
}

/** CSS 虚拟化行壳：壳 DOM 恒在（滚动中行级结构零变化＝无插行无回收），内容
 *  仅在视口 ±RENDER_MARGIN 缓冲带内挂载——组件树/DOM 只在缓冲带内存在（内存
 *  与 Virtuoso 窗口化同级；纯 content-visibility 版全量挂载实测约 15MB/百行
 *  线性涨，不可持续）。缓冲带外的壳仍带 cc-cv-row（content-visibility 兜底，
 *  不参与布局），其内部挂/卸不触发布局变化，无滚动重定位风险。
 *  2000px ≈ 前后各 2 屏（原 10000 收紧：内存随缓冲带内 DOM 数线性涨，
 *  H1 落地后 append 只新增尾行，快速滚动外不再需要超远预渲染垫底） */
const RENDER_MARGIN = 2000;
function CvRow({ rk, children }: { rk: string; children: ReactNode }) {
	const [near, setNear] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const io = new IntersectionObserver(
			(entries) => entries.forEach((e) => setNear(e.isIntersecting)),
			{ root: el.parentElement as HTMLElement | null, rootMargin: `${RENDER_MARGIN}px 0px` },
		);
		io.observe(el);
		return () => io.disconnect();
	}, []);
	return (
		<div ref={ref} data-rk={rk} className="cc-cv-row mx-auto max-w-3xl pb-5">
			{near ? children : null}
		</div>
	);
}

export default function ChatView({
	view,
	parentLink,
	onOpenParent,
	messages,
	loading,
	generating,
	navBackLen,
	navFwdLen,
	onNavBack,
	onNavFwd,
	focusUuid,
	onFocused,
	perms,
	status,
	active,
	orphan,
	onKillOrphan,
	onKill,
	onEditResend,
	onRewind,
	recallPrefill,
	onRecallQueued,
	queue,
	onQueueRemove,
	onQueueSendAll,
	permMode,
	onPermMode,
	sendMode,
	onSend,
	onStop,
	onRespondPerm,
	onRespondAsk,
	onBackToList,
	sidebarCollapsed,
	onToggleSidebar,
	delegated,
	devices,
	onDeviceChange,
	onExecutionChange,
	onDelegate,
	onRecall,
}: ChatViewProps) {
	const { t } = useT();
	const narrow = useIsNarrow();
	// 侧栏显隐 tooltip 文案参数（⌘B 平台差异）
	const sidebarKeyTip = { key: isWindows ? "Ctrl+B" : "⌘B" };
	const [permOpen, setPermOpen] = useState(false);
	// AskCard 半成品草稿（按 request_id）：曾因 Virtuoso 内联 Footer 重挂载丢本地
	// state（任何 App 重渲染——如其他会话的 kill 倒计时每秒 tick——都会连挂清掉
	// 已选项），提升到本层受控；切会话即清（request_id 不跨会话复用）
	const [askDrafts, setAskDrafts] = useState<Record<string, AskDraft>>({});
	useEffect(() => {
		setAskDrafts({});
	}, [view?.key]);
	// 项目资源查看器（CLAUDE.md／记忆／MCP／Skills）
	const [showResources, setShowResources] = useState(false);
	// 底部终端面板：单一布尔，切会话保持开（每会话独立终端由 useTerminal
	// 的注册表保活）；关闭时全清（含切过的旧会话 shell）
	const [termOpen, setTermOpen] = useState(false);
	// 编辑态目标：入口按钮在消息流里、输入在 Composer——状态放共同父级
	const [editTarget, setEditTarget] = useState<{ uuid: string; text: string } | null>(null);
	// 切换会话：上个会话的编辑目标作废（它不属于新会话；输入框预填由 Composer 同步清）
	useEffect(() => {
		setEditTarget(null);
	}, [view?.key]);

	// 会话 token 合计（条数旁展示）：活跃分支各 assistant 轮 usage 累加，
	// 已加载消息上 O(n) 求和，无额外读取；流式侧新轮带 tokens 实时涨
	const totalTokens = useMemo(
		() =>
			messages.reduce((s, m) => s + (m.tokens ?? 0), 0) || null,
		[messages],
	);

	// 编辑目标 = 活跃分支上最后一条有文本的真实 user 消息（跳过 "[Request interrupted]"
	// 中断标记行、<task-notification> 后台任务通知、uds 跨会话转发与生成中插入的
	// queued 消息——jsonl 里无独立行，截断/回退定位找不到它）
	const lastUserMsg = useMemo(
		() =>
			[...messages]
				.reverse()
				.find(
					(m) =>
						m.role === "user" &&
						m.blocks.some((b) => b.type === "text") &&
						!isInterruptMsg(m) &&
						!isTaskNoticeMsg(m) &&
						!isCommandMsg(m) &&
						!isCrossSessionMsg(m) &&
						!isCompactMsg(m) &&
						!m.queued,
				) ?? null,
		[messages],
	);
	// 外部会话/孤儿在写 jsonl 时禁止编辑（截断会撕裂正在进行的写入）
	// 编辑重发的截断写文件（edit_resend）远程通道未开放：远程端不出编辑入口
	// （回退 rewind 三档已开放，仍可用）
	const canEdit =
		!!view?.file &&
		!!lastUserMsg &&
		!(active && !status?.running) &&
		!orphan &&
		ipcMode() !== "remote";
	// 编辑态：原文已进输入框，消息流里隐藏该条避免重复（Esc 取消即恢复）
	const visibleMessages = useMemo(
		() => (editTarget ? messages.filter((m) => m.uuid !== editTarget.uuid) : messages),
		[messages, editTarget],
	);
	// 渲染行：普通消息 + 过程折叠段（连续纯过程消息序列）
	const rows = useMemo(() => groupProcessRuns(visibleMessages), [visibleMessages]);
	const rowKey = (row: Row) => (row.kind === "process" ? `process-${row.ms[0].uuid}` : row.m.uuid);
	// 程序化定位统一入口（搜索命中／digest）：CSS 虚拟化下行 DOM 常驻，data-rk
	// 锚直接 scrollIntoView，无 Virtuoso 的测量等待/锚定校正。重定位＝离开跟随
	// （用户在读别处，新内容到达不该把人拉回底部）；程序基准一并清空，定位
	// 引发的 scroll 事件不会误stamp用户动作时钟
	const scrollToRow = (index: number, align: ScrollLogicalPosition = "center", smooth = false) => {
		if (index < 0 || index >= rows.length) return;
		followRef.current = false;
		progMarkRef.current = null;
		scrollerElRef.current
			?.querySelector(`[data-rk="${rowKey(rows[index])}"]`)
			?.scrollIntoView({ block: align, behavior: smooth ? "smooth" : "auto" });
	};
	// 行体渲染（全渲染 map 与 Virtuoso itemContent 共用同一口径）。
	// 下方 MessageItem 的回调传稳定引用（onRewind 透传 props、onEdit 是无外层
	// 捕获的 useCallback）——MessageItem.memo 按引用比较，闭包每渲染新建会让
	// memo 形同虚设；uuid 由组件自报（m 在手），语义不变
	const editLastMsg = useCallback((m: ChatMessage) => {
		setEditTarget({
			uuid: m.uuid,
			text: m.blocks
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n"),
		});
	}, []);
	const renderRowBody = (row: Row) =>
		row.kind === "process" ? (
			// 末行且会话在跑（本 UI 生成中／外部 cc 在写）＝过程未结束：展开逐个看
			<ProcessRun
				thinkCount={row.thinkCount}
				toolCount={row.toolCount}
				errCount={row.errCount}
				secs={row.secs}
				pending={(generating || !!active) && row === rows[rows.length - 1]}
				badges={row.badges}
				// 搜索命中／digest 定位落在段内：高亮摘要行并强制展开（否则只跳到一个折叠条）
				forceOpen={row.ms.some((m) => m.uuid === search.curUuid || m.uuid === flashUuid)}
				highlight={row.ms.some((m) => m.uuid === search.curUuid || m.uuid === flashUuid)}
			>
				{row.ms.flatMap((m) =>
					m.blocks.map((b, i) =>
						b.type === "thinking" ? (
							<ThinkingBlock
								key={`${m.uuid}-${i}`}
								b={b}
								// 段内只有一次思考且无工具：手动点开摘要行即见内容（流式
								// pending 挂载仍收着，ThinkingBlock 结合 live 判定）
								defaultOpen={row.thinkCount === 1 && row.toolCount === 0}
							/>
						) : (
							<ToolBlock key={`${m.uuid}-${i}`} b={b} />
						),
					),
				)}
			</ProcessRun>
		) : (
			<MessageItem
				m={row.m}
				highlight={row.m.uuid === search.curUuid || row.m.uuid === flashUuid}
				onRewind={
					row.m.role === "user" &&
						!row.m.local &&
						!row.m.queued &&
						!isInterruptMsg(row.m) &&
						!isTaskNoticeMsg(row.m) &&
						!isCommandMsg(row.m) &&
						!isCrossSessionMsg(row.m) &&
						!isCompactMsg(row.m) &&
						onRewind
						? onRewind
						: undefined
				}
				onEdit={
					canEdit && !generating && row.m.uuid === lastUserMsg?.uuid
						? editLastMsg
						: undefined
				}
				// 召回入口只给进程在跑时的 queued 条目（乐观态或 jsonl 的
				// queued_command 口径）：已被消费的点了也会有 cancelled:false
				// 提示兜底，进程停了队列不存在，入口无意义
				onRecallQueued={
					row.m.queued && status?.running ? onRecallQueued : undefined
				}
			/>
		);

	// 会话内搜索：命中计算在 hook，定位（uuid → 聚合行）与滚动在这里
	const search = useChatSearch(visibleMessages, view?.key);
	// 当前会话 key 的 ref 镜像（scroll listener 等不随会话重挂的闭包防过期用）
	const viewKeyRef = useRef<string | null>(null);
	viewKeyRef.current = view?.key ?? null;
	// loading 的 ref 镜像（onScroll 闭包不随 prop 重挂，读 ref 拿最新值）：
	// 切会话内容塌缩期间的 scroll 事件不许动滚动档
	const loadingRef = useRef(loading);
	loadingRef.current = loading;

	// 离开位置存档（重开窗口回到原处，4xx7aLUF）：scroll 节流 500ms 记视口
	// 顶行锚（rk）；贴底（<150px）删档＝重开默认落底。行锚不受后续 append
	// 影响（行还在锚就在），rewind 删行则锚失效自动落底
	const savePosTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	// 视口顶行锚（存档与 scroller 重挂保位共用口径）
	const topRowRkOf = (scroller: HTMLElement): string | null => {
		const top = scroller.getBoundingClientRect().top;
		for (const el of scroller.querySelectorAll<HTMLElement>("[data-rk]")) {
			if (el.getBoundingClientRect().bottom > top + 1) return el.dataset.rk ?? null;
		}
		return null;
	};
	const saveScrollPos = useCallback(
		(scroller: HTMLElement, vk: string) => {
			const rk = topRowRkOf(scroller);
			if (rk) writePos(vk, rk);
		},
		[],
	);
	// 「回到底部」箭头：距底足够远才出现（滞回带防抖）。不用 Virtuoso 的
	// atBottom（~4px 严格贴底）：跟随泵每帧收敛，但内容增长的瞬间到泵拉回
	// 之间有一帧窗口离开贴底线，atBottom 翻转会让箭头在生成中闪现——箭头
	// 该表达「你在回看」而非「这一帧没贴底」。切会话重置（新会话在底部）
	const [showBottomBtn, setShowBottomBtn] = useState(false);
	useEffect(() => setShowBottomBtn(false), [view?.key]);
	// 「回到顶部」箭头：离开顶部足够远才现身，回顶附近才隐去——同款滞回带
	// （顶部无内容增长干扰，纯防边界抖动）。切会话重置（新会话钉底起步）
	const [showTopBtn, setShowTopBtn] = useState(false);
	useEffect(() => setShowTopBtn(false), [view?.key]);

	// 跟随模型（2026-10-22 用户定案：「生成的时候我滑动看上边的内容还是会被
	// 拉回。你就永远不要拉回了！要看下边，我自己点下箭头」）。following=
	// true：新内容到达由泵直写贴底；false：新内容到达完全不写 scrollTop
	// （用户读哪儿是哪儿）。**跟随只经显式意图进入**——发消息（含队列补
	// 发／编辑重发）、切会话重置（钉底起步）、回底按钮；用户动过视口退出
	// 后**绝不自动恢复**：没有任何「滚回底部静止补进跟随」的判定，想跟进
	// 新输出只能再点箭头或发消息。退出跟随＝程序标记偏差统一口径——泵／
	// 回底按钮写 scrollTop 时记下真实落点（写后读回，浏览器按内容高
	// clamp），scroll 事件到达时位置偏离程序落点＝用户动了视口（wheel／
	// 拖滚动条／键盘／触摸移动一网打尽）→ 立即退出；搜索／digest 定位滚动
	// 在 scrollToRow 里显式退出（重定位≠跟随意图）。
	const followRef = useRef(true);
	// 恢复收敛任务（首载恢复/scroller 重挂保位共用）：rk＝要钉到视口顶的
	// 行锚，until＝收敛窗终点；收敛泵（见下）每帧把该行顶追平到视口顶，
	// 窗口到点或用户外力介入即终止
	const restoreSpecRef = useRef<{ rk: string; until: number } | null>(null);
	// 收敛泵启动入口（scroller effect 里填充）：恢复武装后显式重启 RAF 链——
	// 泵链一次性，切会话 scroller 不变时旧链已熄，不重启则恢复永不执行
	const pumpStartRef = useRef<() => void>(() => {});
	// 消息流容器快照（重挂保位用）：跟踪当前 DOM 元素/所属会话/卸载前
	// scrollTop——真重挂时据此判断「同会话回看中」并恢复
	const lastScrollerRef = useRef<{ el: HTMLElement | null; vk: string | null; st: number }>({
		el: null,
		vk: null,
		st: 0,
	});
	const scrollerElRef = useRef<HTMLElement | null>(null);
	const [scroller, setScroller] = useState<HTMLElement | null>(null);
	// 程序性滚动的落点标记（null＝无程序基准，偏离判定跳过）
	const progMarkRef = useRef<number | null>(null);
	// 跟随泵冷却窗终点（搜索／digest 定位滚动设置的 800ms）：定位后一小窗内
	// 泵不写 scrollTop，防止定位被立刻拉回底部；enterFollow 显式跟随意图会
	// 清零穿透（发消息／回底按钮不该被旧冷却拦住）
	const pumpCooldownRef = useRef(0);
	// 切会话：钉底起步＝跟随态，程序基准一并重置；上个会话未落盘的尾随
	// 存档一并作废——timer 闭包里的旧 vk 若放行到点，会拿新会话的 DOM 行
	// 写脏旧会话的档（留在档里的仍是 ≥500ms 前的有效锚，仅丢最后半秒）。
	// 已恢复过的同键不重置跟随（StrictMode 同键重挂自愈：恢复 effect 无
	// arm、必随后重跑重建 false）；离开本键时清 done 标记——重进同键无档
	// 时（贴底已删档）才能正确回到钉底起步，不携带上个会话的跟随残留
	useEffect(() => {
		if (restoreDoneRef.current !== (view?.key ?? null)) followRef.current = true;
		progMarkRef.current = null;
		return () => {
			restoreDoneRef.current = null;
			if (savePosTimer.current) {
				clearTimeout(savePosTimer.current);
				savePosTimer.current = null;
			}
		};
	}, [view?.key]);
	// 首载/切回恢复（2026-12-13 用户需求：切走再切回，滚动位置要保持住）：
	// 每次进入有存档锚的会话都恢复——档中 rk 仍在 rows → 交给恢复收敛泵追到
	// 该行顶；程序定位＝退出跟随＋泵冷却。**收敛泵取代旧三段定长校正**（即时/
	// raf/180ms）：大会话里 content-visibility 行高渐进落定远超 180ms，定长校正
	// 停在中途＝恢复位置偏早数屏（用户实录「重开回到会话开头」的主因之一）；
	// 收敛泵每帧量偏差追平，落定多少追多少。无档/锚失效（rewind 删行、贴底
	// 已删档）→ 不动，钉底起步兜底＝默认落底（跟随时切回仍在底，口径不变）
	// done 标记兼作重挂保位路径的跟随护栏（见下 scroller 快照恢复）
	const restoreDoneRef = useRef<string | null>(null);
	useEffect(() => {
		if (!view?.key || !rows.length) return;
		// 每次进入只恢复一次：本会话还在生成时 rows.length 会随新消息增长-
		// 重跑本 effect，不设闸会把用户正在看的位置反复拽回武装时的旧锚
		if (restoreDoneRef.current === view.key) return;
		const saved = readPosMap()[view.key];
		const idx = saved ? rows.findIndex((r) => rowKey(r) === saved.rk) : -1;
		if (idx < 0) return;
		followRef.current = false;
		restoreDoneRef.current = view.key;
		const until = performance.now() + 1400;
		restoreSpecRef.current = { rk: saved.rk, until };
		pumpCooldownRef.current = until;
		pumpStartRef.current(); // 显式重启收敛泵（切会话时 scroller 未变、旧链已熄）
	}, [view?.key, rows.length]);
	// 显式进入跟随（发消息／补发队列／编辑重发／回底按钮）：直接置 true
	// ——这些动作本身就是「我要盯着新输出」的意图；定位滚动留下的泵冷却
	// 一并清零（显式意图不受 800ms 冷却拦截）
	const enterFollow = useCallback(() => {
		followRef.current = true;
		progMarkRef.current = null;
		pumpCooldownRef.current = 0;
		// 显式跟随意图压过一切恢复收敛（发消息/回底按钮时人要看的是新输出）
		restoreSpecRef.current = null;
	}, []);
	// 瞬时钉底（「回到底部」按钮）：content-visibility 下行高先按预估参与
	// 布局，写一次 scrollTop=scrollHeight 后，视口附近的行按实高落定会让总高
	// 继续增长——单次写会停在中途（实测长会话差 200+ px，且箭头已隐去、人卡在
	// 半路）。短窗内逐帧重写到贴底（与跟随泵同款收敛，不依赖 800ms 短窗）；
	// 用户中途动视口（scroll 事件判定偏离 → followRef 翻 false）立即停手
	const snapToBottom = useCallback(() => {
		const el = scrollerElRef.current;
		if (!el) return;
		const deadline = performance.now() + 600;
		const tick = () => {
			if (!followRef.current) return;
			el.scrollTop = el.scrollHeight;
			progMarkRef.current = el.scrollTop;
			if (
				performance.now() < deadline &&
				el.scrollHeight - el.scrollTop - el.clientHeight > 0
			)
				requestAnimationFrame(tick);
		};
		tick();
	}, []);
	const sendAndFollow = useCallback(
		(text: string, images?: ImageAttach[]) => {
			enterFollow();
			onSend(text, images);
		},
		[enterFollow, onSend],
	);
	const queueSendAllAndFollow = useCallback(() => {
		enterFollow();
		onQueueSendAll?.();
	}, [enterFollow, onQueueSendAll]);
	useEffect(() => {
		if (!scroller) return;
		const onScroll = () => {
			const st = scroller.scrollTop;
			if (progMarkRef.current !== null && Math.abs(st - progMarkRef.current) > 2) {
				// 偏离程序落点＝用户滚动：立即退出跟随（容差 2px 吸收亚像素舍入）；
				// 退出后没有恢复路径（2026-10-22 定案）——用户滚回底部也不补进，
				// 想跟进新输出只能点箭头或发消息
				followRef.current = false;
				progMarkRef.current = null;
			}
			const dist = scroller.scrollHeight - st - scroller.clientHeight;
			// 「回到底部」箭头：离开足够远才现身（生成中间隙几十~两百 px 不闪），
			// 回到近处才隐去——滞回带防边界抖动；setState 同值 bail out 零成本
			setShowBottomBtn((prev) => (prev ? dist > 100 : dist > 200));
			// 「回到顶部」箭头：与底部对称的滞回判定，方向相反
			setShowTopBtn((prev) => (prev ? st > 100 : st > 200));
			// 离开位置存档：贴底删档（重开默认落底）；回看中尾随节流记顶行锚。
			// vk 取 ref（本 effect 不随会话重挂，闭包里的 view 会过期）。
			// 加载中（切会话内容塌缩成骨架，clamp 触发的贴底 scroll 事件）与
			// 恢复泵运行中不碰档——否则刚存好的锚被切走/切回瞬间的假贴底
			// 删掉，切回保位落空（2026-12-13 实测）
			const vk = viewKeyRef.current;
			if (!vk || loadingRef.current || restoreSpecRef.current) return;
			if (dist < 150) dropPos(vk);
			else if (!savePosTimer.current)
				savePosTimer.current = setTimeout(() => {
					savePosTimer.current = null;
					saveScrollPos(scroller, vk);
				}, 500);
		};
		scroller.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			scroller.removeEventListener("scroll", onScroll);
			if (savePosTimer.current) clearTimeout(savePosTimer.current);
		};
	}, [scroller]);

	// 关窗存档兜底：点 X 隐藏窗口 → WKWebView 很快挂起 JS，500ms 节流 timer
	// 可能永远不触发（生产实录：停在距底 240px 的位置却无档——timer 冻结，
	// 档停留在更早的旧位置，重开恢复到早已离开的地方）。visibilitychange
	// hidden 时同步 flush：清掉 pending timer 立即按当前视口记档/贴底删档
	useEffect(() => {
		const flush = () => {
			if (document.visibilityState !== "hidden") return;
			const sc = scrollerElRef.current;
			const vk = viewKeyRef.current;
			if (!sc || !vk) return;
			if (savePosTimer.current) {
				clearTimeout(savePosTimer.current);
				savePosTimer.current = null;
			}
			if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 150) dropPos(vk);
			else saveScrollPos(sc, vk);
		};
		document.addEventListener("visibilitychange", flush);
		return () => document.removeEventListener("visibilitychange", flush);
	}, [saveScrollPos]);

	// 恢复收敛泵：restoreSpecRef 有效期间每帧量「锚行顶 − 视口顶」偏差，
	// >4px 即增量直写追平（比 scrollIntoView 幂等可控），≤4px 视为已收敛
	// （零成本空转直到窗口到点——行高后续再落定漂了会继续追）。content-
	// visibility 的预估高跨帧渐进落定＋缓冲带渲染的级联展开都靠这个逐帧
	// 追平，定长校正（即时/raf/180ms 三段）在大会话上必停半路。**用户外力
	// 只认物理输入事件**（wheel/touch/滚动键）：scrollTop 读数变化不能当
	// 外力证据——总高落定收缩时浏览器 clamp 也会改读数（实测 41060→40771），
	// clamp 恰是收敛泵要追的东西，误判即提前终止、停在半路
	useEffect(() => {
		if (!scroller) return;
		let raf = 0;
		const stopByUser = () => {
			restoreSpecRef.current = null;
		};
		const tick = () => {
			const spec = restoreSpecRef.current;
			const el = scrollerElRef.current;
			if (!spec || !el) return;
			if (performance.now() > spec.until) {
				restoreSpecRef.current = null;
				return;
			}
			// 锚行壳恒在（CvRow 全量渲染）；万一列表 DOM 尚未插到位（重挂保位
			// 的竞态帧），续帧等它，不熄泵
			const anchor = el.querySelector<HTMLElement>(`[data-rk="${spec.rk}"]`);
			if (anchor) {
				const delta = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top;
				if (Math.abs(delta) > 4) el.scrollTop += delta;
			}
			raf = requestAnimationFrame(tick);
		};
		// 泵启动入口：RAF 链一次性，无 spec 即熄——但切会话时 scroller 元素
		// 不变（同组件重填内容），武装在后的恢复会落到已熄的泵上（2026-12-13
		// 实测：spec 在、scrollTop 恒 0）。武装处经 pumpStartRef 显式重启链
		const start = () => {
			cancelAnimationFrame(raf);
			raf = requestAnimationFrame(tick);
		};
		pumpStartRef.current = start;
		start(); // 换 scroller/挂载时若已有 spec（首载武装在前）立即起泵
		scroller.addEventListener("wheel", stopByUser, { passive: true });
		scroller.addEventListener("touchstart", stopByUser, { passive: true });
		scroller.addEventListener("keydown", stopByUser);
		return () => {
			cancelAnimationFrame(raf);
			pumpStartRef.current = () => {};
			scroller.removeEventListener("wheel", stopByUser);
			scroller.removeEventListener("touchstart", stopByUser);
			scroller.removeEventListener("keydown", stopByUser);
		};
	}, [scroller]);

	// 跟随泵：短窗内每帧直写 scrollTop 硬贴底（直写用 DOM 真实 scrollHeight，
	// 每帧收敛，免疫 react-markdown 异步分帧渲染造成的「跟了但停在半路」）。
	// 窗随每次内容到达重开（messages 身份变化／active 跃迁），流式 append 连续
	// 到达时窗口无缝续期＝持续贴底。**只在 following=true 时写**：跟随只经
	// 显式意图进入（发消息／切会话重置／回底按钮），用户动过视口或程序重
	// 定位退出后绝不自动恢复——新内容到达不做任何「补进跟随」的评估，
	// 再怎么长都不碰 scrollTop，想回底点箭头（2026-10-22 用户定案：「你
	// 就永远不要拉回了！要看下边，我自己点下箭头」）。
	useEffect(() => {
		if (!scroller) return;
		const deadline = performance.now() + 800;
		let raf = 0;
		const tick = () => {
			const h = scroller.scrollHeight;
			if (
				followRef.current &&
				performance.now() >= pumpCooldownRef.current &&
				h - scroller.scrollTop - scroller.clientHeight > 0
			) {
				scroller.scrollTop = h;
				// 记程序落点供偏差判定：写后读回（浏览器按内容高 clamp 出真实值）
				progMarkRef.current = scroller.scrollTop;
			}
			if (performance.now() < deadline) raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(raf);
		// active／messages 体内不读：纯作重开短窗的触发器（active 跃迁＝刚有
		// 写入动静，messages 身份变化＝内容真落了），deps 缺了短窗开不出来
	}, [scroller, active, messages]);
	const hitRowIndex = search.curUuid
		? rows.findIndex((r) =>
				r.kind === "process" ? r.ms.some((m) => m.uuid === search.curUuid) : r.m.uuid === search.curUuid,
			)
		: -1;
	useEffect(() => {
		if (hitRowIndex < 0) return;
		// 程序性定位：跟随泵冷却一小窗，别把定位滚动立刻拉回底部
		pumpCooldownRef.current = performance.now() + 800;
		// 未渲染过的行只有 contain-intrinsic-size 预估高度，scrollIntoView 按
		// 佔位算落点，行进视口渲染后实际高度撑开 → 目标贴边而非居中、周边行
		// 跳渲染半截（「高亮块周边被截断」）。瞬时跳 + 目标行渲染落定后再校正
		// 一次（幂等居中），两帧与一短兜底覆盖 content-visibility 的跨帧布局
		scrollToRow(hitRowIndex, "center", false);
		const raf2 = requestAnimationFrame(() => scrollToRow(hitRowIndex, "center", false));
		const t = setTimeout(() => scrollToRow(hitRowIndex, "center", false), 180);
		return () => {
			cancelAnimationFrame(raf2);
			clearTimeout(t);
		};
	}, [hitRowIndex]);

	// digest 定位：跳入会话后滚到目标消息（与搜索命中同款行查找），高亮闪现数秒。
	// 消费即清（onFocused），流式 rows 更新不会重复触发
	const [flashUuid, setFlashUuid] = useState<string | null>(null);
	const focusRowIndex = useMemo(() => {
		if (!focusUuid || loading) return -1;
		return rows.findIndex((r) =>
			r.kind === "process" ? r.ms.some((m) => m.uuid === focusUuid) : r.m.uuid === focusUuid,
		);
	}, [focusUuid, loading, rows]);
	useEffect(() => {
		if (focusRowIndex < 0) return;
		setFlashUuid(focusUuid ?? null);
		onFocused?.();
		// 程序性定位：跟随泵冷却一小窗，别把定位滚动立刻拉回底部
		pumpCooldownRef.current = performance.now() + 800;
		// Virtuoso 首帧测量完成前 scrollToIndex 不精确，缓一帧再跳
		const raf = requestAnimationFrame(() => {
			scrollToRow(focusRowIndex, "center");
		});
		const t = setTimeout(() => setFlashUuid(null), 4000);
		return () => {
			cancelAnimationFrame(raf);
			clearTimeout(t);
		};
	}, [focusRowIndex, focusUuid, onFocused]);

	// 总结块跳转（compact 压缩续接行）：右侧浮钮上/下快速定位。当前基准＝
	// 视口顶行（topRowRkOf 同口径），prev/next 取严格小于/大于它的最近总结块
	// （顶行本身是总结块时两向语义仍成立）；到头方向静默不动作（不环绕）。
	// 跳转走 scrollToRow（退出跟随＋清程序标记）＋搜索命中同款校正（content-
	// visibility 预估高跨帧落定，瞬时跳后两帧/180ms 兜底幂等居中），跟随泵
	// 同步冷却；目标胶囊借 flashUuid 通道闪现数秒确认落点
	const compactRowIdx = useMemo(
		() =>
			rows.reduce<number[]>((acc, r, i) => {
				if (r.kind === "single" && isCompactMsg(r.m)) acc.push(i);
				return acc;
			}, []),
		[rows],
	);
	const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
	}, []);
	const jumpCompact = (dir: 1 | -1) => {
		const el = scrollerElRef.current;
		if (!el || !compactRowIdx.length) return;
		const rk = topRowRkOf(el);
		const cur = rk ? rows.findIndex((r) => rowKey(r) === rk) : -1;
		const from = cur >= 0 ? cur : rows.length - 1;
		const target =
			dir === 1
				? compactRowIdx.find((i) => i > from)
				: [...compactRowIdx].reverse().find((i) => i < from);
		if (target === undefined) return;
		pumpCooldownRef.current = performance.now() + 800;
		scrollToRow(target, "center", false);
		requestAnimationFrame(() => scrollToRow(target, "center", false));
		// 校正定时器幂等（scrollToRow 带索引越界保护），fire-and-forget
		setTimeout(() => scrollToRow(target, "center", false), 180);
		const m = rows[target].kind === "single" ? rows[target].m : null;
		if (m) {
			if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
			setFlashUuid(m.uuid);
			flashTimerRef.current = setTimeout(() => setFlashUuid(null), 4000);
		}
	};

	// ⌘F / Ctrl+F 打开会话内搜索（侧栏聚焦是 ⌘K；排除 shift 变体防误触；
	// 已打开时由 ChatSearch 内部接管重新聚焦）
	const openSearch = search.setOpen;
	useEffect(() => {
		if (!view) return;
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f") {
				e.preventDefault();
				openSearch(true);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [view, openSearch]);

	if (!view) {
		return (
			// 无会话态没有 header，窗口顶（含红绿灯让位带）没有可拖区：main
			// 自身铺拖拽属性兜底——空态无任何可点元素，整片背景可拖不碍事
			<main className="relative flex flex-1 items-center justify-center p-10" {...dragRegionProps()}>
				{/* 空态侧栏把手：无 header，这里承担空态的收起/展开入口（有会话
				    态由 header 最左的 toggle 负责——全应用唯一一处按钮）。top-9
				    避开桌面红绿灯让位带（28px）；窄屏不渲染本组件 */}
				{onToggleSidebar && (
					<Button
						variant="ghost"
						size="icon-sm"
						className="absolute left-3 top-9"
						title={sidebarCollapsed ? t("sidebar.show", sidebarKeyTip) : t("sidebar.hide", sidebarKeyTip)}
						onClick={onToggleSidebar}
					>
						{/* 箭头方向按按钮动作取向（2026-12-14 用户反馈）：收起侧栏→向右、
						    展开侧栏→向左。PanelLeftClose 箭头朝左、PanelLeftOpen 朝右 */}
						{sidebarCollapsed ? (
							<PanelLeftClose className="size-4" />
						) : (
							<PanelLeftOpen className="size-4" />
						)}
					</Button>
				)}
				<Empty>
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<MessageSquare />
						</EmptyMedia>
						<EmptyTitle>选择一个会话</EmptyTitle>
						<EmptyDescription>
							从左侧目录树点开任意项目下的会话，浏览完整聊天记录；直接输入消息即可唤醒
							Claude Code 继续这个会话。
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			</main>
		);
	}

	return (
		<main className="relative flex min-w-0 flex-1 flex-col">
			{/* 分发关联跳转条（本会话由主会话分发而来时置顶，2026-10-20）：
			    放 ChatView 内部 header 之上——外层包列容器会切断 flex 高度链
			    （侧栏消失/消息流滚动塌穿的实锤教训），组件内部挂行不碰布局 */}
			{parentLink && onOpenParent && (
				<ParentLinkBar link={parentLink} onOpen={onOpenParent} />
			)}
			{/* header（桌面态上移 28px 让位红绿灯：titleBarStyle Overlay 后内容延伸到标题栏，配色一体）。
			    让位用 padding 不用 margin——28px 空隙也是标题栏可双击区 */}
			{/* Overlay 无原生标题栏：整个 header 交给 Tauri 内置 drag region——
			    官方行为是属性只对直接挂的元素生效（文档原文「will only work on
			    the element to which it is directly applied」）、不继承子树，非交互
			    子元素（标题／条数／cwd 行的 div／span）逐个铺 dragRegionProps()，
			    button／StatusPill 等可点元素天然不挂；图标内部 path 才是点击
			    目标，配 pointer-events-none 穿透到父 div。曾用「deep」值声称
			    子树全算拖拽区——任何版本都不识别该值，是误判（2026-10-22 改
			    逐元素铺）。单击拖窗口、双击最大化由内置脚本触发且只触发一次
			    （macOS 在 mouseup 判定、移出即取消，同系统行为）；曾叠加
			    onDoubleClick 调 toggle_maximize 与内置的 internal_toggle_maximize
			    连 toggle 两回——「双击放大又马上缩小」的根因，已删（2026-10-21） */}
			<header
				{...dragRegionProps()}
				className={
					"flex shrink-0 items-center gap-3 border-b border-border/70 px-4 select-none " +
					(ipcRuntime() === "desktop" ? "h-[5rem] pt-7" : "h-13")
				}
			>
				{narrow && (
					<Button variant="ghost" size="icon-sm" title="返回列表" onClick={onBackToList}>
						<ArrowLeft className="size-4" />
					</Button>
				)}
				{/* 侧栏显隐切换（宽屏；窄屏单栏切换走上面的返回按钮） */}
				{!narrow && onToggleSidebar && (
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									title={sidebarCollapsed ? t("sidebar.show", sidebarKeyTip) : t("sidebar.hide", sidebarKeyTip)}
									onClick={onToggleSidebar}
								>
									{/* 箭头方向按按钮动作取向：收起侧栏→向右、展开侧栏→向左 */}
									{sidebarCollapsed ? (
										<PanelLeftClose className="size-4" />
									) : (
										<PanelLeftOpen className="size-4" />
									)}
								</Button>
							)}
						/>
						<TooltipContent>
							{sidebarCollapsed ? t("sidebar.show", sidebarKeyTip) : t("sidebar.hide", sidebarKeyTip)}
						</TooltipContent>
					</Tooltip>
				)}
				<div className="min-w-0 flex-1" {...dragRegionProps()}>
					<div className="flex items-baseline gap-2" {...dragRegionProps()}>
						{/* aiTitle 常是长句：限宽截断，标题区不占满整行；窄屏靠
						   truncate 兜底——放得下就显示（2026-10-15 实机定案） */}
						<span
							className="min-w-0 max-w-[26rem] truncate text-[13px] font-medium"
							{...dragRegionProps()}
						>
							{view.title}
						</span>
						{!narrow && !loading && messages.length > 0 && (
							<span
								className="shrink-0 text-[11px] text-muted-foreground tabular-nums"
								{...dragRegionProps()}
							>
								{messages.length} 条{totalTokens !== null && ` · ${fmtTokens(totalTokens)}`}
							</span>
						)}
					</div>
					{/* 窄屏藏 cwd 行：路径长价值低，一行标题让位给状态 pill 与操作 */}
					{!narrow && (
						<div
							className="flex items-center gap-1 font-mono text-[11px] text-muted-foreground"
							{...dragRegionProps()}
						>
							{/* svg 内部的 path 才是点击目标、svg 挂属性够不着——
							    pointer-events-none 让命中穿透到挂了属性的父 div */}
							<FolderOpen className="pointer-events-none size-3 shrink-0" />
							<span className="min-w-0 max-w-[22rem] truncate" {...dragRegionProps()}>
								{view.cwd.replace(/^\/Users\/[^/]+/, "~")}
							</span>
						</div>
					)}
				</div>
				<StatusPill status={status} active={!!active} orphan={orphan} onStop={onKill} />
				{/* 切换历史回放（浏览器式 back/forward）：有历史才出现；窄屏保留
				    ——触屏无键盘，头部按钮是移动端唯一入口 */}
				{(navBackLen ?? 0) > 0 && onNavBack && (
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									title={t("chat.nav.back", { mod: modPrefix })}
									onClick={onNavBack}
								>
									<ChevronLeft className="size-4" />
								</Button>
							)}
						/>
						<TooltipContent>{t("chat.nav.back", { mod: modPrefix })}</TooltipContent>
					</Tooltip>
				)}
				{(navFwdLen ?? 0) > 0 && onNavFwd && (
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									title={t("chat.nav.forward", { mod: modPrefix })}
									onClick={onNavFwd}
								>
									<ChevronRight className="size-4" />
								</Button>
							)}
						/>
						<TooltipContent>{t("chat.nav.forward", { mod: modPrefix })}</TooltipContent>
					</Tooltip>
				)}
			{/* 委托/回拉（窄屏保留——移动端无右键，这是出门场景的保底入口） */}
			{delegated ? (
				<Tooltip>
					<TooltipTrigger
						render={(props) => (
							<Button
								{...props}
								variant="ghost"
								size="icon-sm"
								title="回拉"
								onClick={() => onRecall?.()}
							>
								<CloudDownload className="size-4" />
							</Button>
						)}
					/>
					<TooltipContent>从 {delegated.device_name} 回拉（覆盖本机冻结版）</TooltipContent>
				</Tooltip>
			) : (
				(devices ?? []).length > 0 && (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={(props) => (
								<Button {...props} variant="ghost" size="icon-sm" title="委托到设备">
									<CloudUpload className="size-4" />
								</Button>
							)}
						/>
						<DropdownMenuContent align="end" className="min-w-56">
							<DropdownMenuLabel>委托到设备（本机冻结，远端续跑）</DropdownMenuLabel>
							{devices!.map((dv) => (
								<DropdownMenuItem key={dv.id} onClick={() => onDelegate?.(dv.id)}>
									<CloudUpload className="size-4 text-muted-foreground" />
									{dv.name}
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
				)
			)}
				{/* 搜索在窄屏保留：⌘F 移动端无键盘，头部按钮是会话内搜索唯一入口。
				    项目资源仍窄屏藏（低频让位） */}
				{messages.length > 0 && (
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									onClick={() => search.setOpen(!search.open)}
								>
									<Search className="size-4" />
								</Button>
							)}
						/>
						<TooltipContent>搜索会话内容（⌘F）</TooltipContent>
					</Tooltip>
				)}
				{!narrow && (
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									title="项目资源"
									onClick={() => setShowResources(true)}
								>
									<Library className="size-4" />
								</Button>
							)}
						/>
						<TooltipContent>项目资源（CLAUDE.md／记忆／MCP／Skills）</TooltipContent>
					</Tooltip>
				)}
				{ipcRuntime() === "desktop" && (
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									onClick={() => setTermOpen((v) => !v)}
								>
									<TerminalIcon className="size-4" />
								</Button>
							)}
						/>
						<TooltipContent>终端（当前会话目录）</TooltipContent>
					</Tooltip>
				)}
				<DropdownMenu open={permOpen} onOpenChange={setPermOpen}>
					<DropdownMenuTrigger
						render={(props) => (
							<Button {...props} variant="outline" size="sm">
								{(() => {
									const m = MODES.find((x) => x.value === permMode) ?? MODES[0];
									return <m.Icon className="size-3.5" data-icon="inline-start" />;
								})()}
								{/* 窄屏只留图标：文字标签挤空间（下拉里仍有全名） */}
								{!narrow && t(MODES.find((x) => x.value === permMode)?.label ?? "")}
								<ChevronDown className="size-3.5 opacity-50" />
							</Button>
						)}
					/>
					<DropdownMenuContent align="end" className="min-w-64">
						<DropdownMenuLabel>{t("chat.perm.label")}</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={permMode}
							onValueChange={(v) => {
								onPermMode(v as PermissionMode);
								setPermOpen(false); // 选中即收起
							}}
						>
							{MODES.map((m) => (
								<DropdownMenuRadioItem key={m.value} value={m.value}>
									<m.Icon className="size-4 text-muted-foreground" />
									<span className="flex flex-col gap-0.5 py-0.5">
										<span>{t(m.label)}</span>
										<span className="text-xs font-normal text-muted-foreground">
											{t(m.desc)}
										</span>
									</span>
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			</header>

			{/* 会话内搜索条（空会话无内容可搜，不出现） */}
			{search.open && messages.length > 0 && (
				<ChatSearch
					query={search.query}
					onQuery={search.setQuery}
					hits={search.hits}
					idx={search.idx}
					onPrev={search.prev}
					onNext={search.next}
					onClose={() => search.setOpen(false)}
				/>
			)}

			{/* 总结块跳转浮钮（右侧垂直居中）：会话里有 compact 压缩续接行才有
			    意义；absolute 贴 relative 的 main，不占布局流 */}
			{compactRowIdx.length > 0 && !loading && (
				<CompactJump
					onPrev={() => jumpCompact(-1)}
					onNext={() => jumpCompact(1)}
				/>
			)}

			{/* 回到顶部：距顶足够远（回看深处）才出现，滚回顶部自动消失；点击＝
			    显式回顶——退出跟随（看会话开头＝读历史，新内容到达不拉人），瞬时
			    跳＋程序落点标记（scrollTop=0 顶部锚定稳定，行渲染落定只影响总高
			    不影响顶部位置；content-visibility 预估高下 smooth 动画跨帧布局
			    代价大，瞬时跳与回底按钮同款） */}
			{showTopBtn && messages.length > 0 && (
				<ScrollToTop
					onClick={() => {
						followRef.current = false;
						setShowTopBtn(false);
						const el = scrollerElRef.current;
						if (el) {
							el.scrollTop = 0;
							progMarkRef.current = el.scrollTop;
						}
					}}
				/>
			)}

			{/* 消息流：CSS 原生虚拟化（content-visibility: auto）——行 DOM 全量常驻
			    （滚动中结构绝对恒定，零插行零回收：WKWebView 重影/闪与程序化滚动的
			    锚定校正弹跳都从根上消失），浏览器自动跳过视口外行的布局与渲染
			    （渲染成本与 Virtuoso 虚拟化同级，长会话不失控）。曾试 Virtuoso 统一
			    虚拟化：插行是本质行为，WKWebView 对滚动中 DOM 变化过敏是引擎级，
			    两者在触摸滚动下叠加出闪，程序化测试永远测不出（见记忆） */}
			{loading ? (
				<div className="flex-1 px-4 py-5">
					<div className="mx-auto flex max-w-3xl flex-col gap-4">
						<Skeleton className="h-10 w-2/3" />
						<Skeleton className="h-20 w-5/6" />
						<Skeleton className="h-6 w-1/3" />
					</div>
				</div>
			) : messages.length === 0 ? (
				<SessionEmptyState />
			) : (
				<div
					ref={(el) => {
						// 重挂保位（React 内联 ref 每次渲染都会先 null 再 el，元素不变
						// 的「仪式性」调用要跳过——只有 el 真换了＝DOM 重建才是重挂）：
						// 同会话且非跟随态（跟随态由跟随泵拉底）时，取卸载前旧元素的
						// 视口顶行锚交给恢复收敛泵，防 Skeleton/空态闪断把 scrollTop
						// 归零后无人再恢复（首载恢复 arm 已消耗）——「重开回到会话
						// 开头」的实录路径之一
						const snap = lastScrollerRef.current;
						if (!el) {
							if (snap.el) snap.st = snap.el.scrollTop;
							return;
						}
						if (snap.el !== el) {
							const vk = viewKeyRef.current;
							if (snap.el && vk && snap.vk === vk && !followRef.current && snap.st > 0) {
								// 旧元素已脱离 DOM（rect 全 0，顶行只能从新元素取）：先直写
								// 快照位置（同一 commit 行壳已全插入，预估总高就绪），再以
								// 新元素落点顶行起收敛泵追平行高落定
								el.scrollTop = snap.st;
								const rk = topRowRkOf(el);
								if (rk) {
									restoreSpecRef.current = { rk, until: performance.now() + 800 };
									restoreDoneRef.current = vk;
									pumpCooldownRef.current = Math.max(
										pumpCooldownRef.current,
										performance.now() + 800,
									);
									pumpStartRef.current(); // 同恢复武装：重挂保位也要重启泵
								}
							}
							snap.el = el;
							snap.vk = vk;
							snap.st = 0;
						} else {
							snap.vk = viewKeyRef.current;
						}
						scrollerElRef.current = el;
						setScroller(el);
					}}
					className="flex-1 overflow-y-auto"
					style={{ paddingTop: 20, paddingLeft: 16, paddingRight: 16, overflowX: "hidden" }}
				>
					{rows.map((row) => (
						<CvRow key={rowKey(row)} rk={rowKey(row)}>
							{renderRowBody(row)}
						</CvRow>
					))}
				</div>
			)}

			{/* 挂起的人工请求卡 + 生成中指示：原在 Virtuoso 内联 Footer 里——组件
				类型每次渲染都新建，任何重渲染（如其他会话 kill 倒计时的每秒 tick）
				都会重挂载整棵子树、清掉 AskCard 本地已选项。迁出到列表外的固定区，
				答题卡不再随重挂丢状态，也不随内容滚动跑出视口。
				限高 60vh + 区内自滚（RemoteWorkPanel 同款）：长答题卡（多问题多选项）
				shrink-0 无界时会把 flex-1 消息区压到零高——弹窗自身溢出视口无处滚、
				会话列表也滚不动；限高后卡片超长区内滚，消息区保有剩余空间 */}
			{(perms.length > 0 || generating) && (
				<div className="mx-auto max-h-[60vh] w-full max-w-3xl shrink-0 overflow-y-auto overscroll-contain px-4 pt-1 pb-2">
					{perms.map((p) =>
						p.kind === "ask" ? (
							<AskCard
								key={p.id}
								p={p}
								draft={askDrafts[p.id] ?? emptyAskDraft()}
								onDraft={(d) => setAskDrafts((s) => ({ ...s, [p.id]: d }))}
								onRespond={onRespondAsk}
							/>
						) : (
							<PermCard key={p.id} p={p} onRespond={onRespondPerm} />
						),
					)}
					{generating && (
						<div className="flex items-center gap-1.5 px-1 py-1 text-muted-foreground">
							<span className="cc-dot size-1.5 rounded-full bg-current" />
							<span className="cc-dot size-1.5 rounded-full bg-current" />
							<span className="cc-dot size-1.5 rounded-full bg-current" />
						</div>
					)}
				</div>
			)}

			{/* 回到底部：离底足够远（回看中）才出现，滚回近底自动消失；生成中的
			    瞬时间隙不闪。点击＝显式要跟随（不走底部静止判定）：直接进跟随
			    态＋瞬时钉底（泵的贴底本就是逐帧直写，smooth 动画只会被泵顶掉），
			    程序落点同步标记，钉底引发的 scroll 事件不会被误判成用户动作 */}
			{showBottomBtn && messages.length > 0 && (
				<ScrollToBottom
					onClick={() => {
						enterFollow();
						setShowBottomBtn(false);
						snapToBottom();
					}}
				/>
			)}

			{/* 输入区 */}
			<div className="shrink-0 px-4 pt-3 pb-4">
				{/* 已委托：本机冻结（Rust 拦截 resume/留言），提示条给出一键回拉 */}
				{delegated && (
					<div className="mb-2 flex items-center justify-between gap-2 rounded-xl bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
						<span>
							已委托到 {delegated.device_name}，本机已冻结——跟进请用远端会话工具
						</span>
						<Button
							variant="outline"
							size="sm"
							className="h-6 shrink-0 px-2 text-xs"
							onClick={() => onRecall?.()}
						>
							<CloudDownload className="size-3" />
							回拉
						</Button>
					</div>
				)}
				<ChatComposer
					view={view}
					generating={generating}
					active={!!active}
					orphan={orphan}
					status={status}
					/* 渠道徽章显示实际模型（2026-11-21 collector_22e26ebf）：倒序找
					   最近一条带 model 的 assistant 消息——默认渠道（provider=null，
					   云端会话全是）的实际模型由套餐决定，徽章跟着真实回复走 */
					lastModel={
						[...messages].reverse().find((m) => m.model && m.model !== "<synthetic>")?.model ?? null
					}
					queue={queue}
					onQueueRemove={onQueueRemove}
					onQueueSendAll={queueSendAllAndFollow}
					sendMode={sendMode}
					devices={devices}
					onDeviceChange={onDeviceChange}
					onExecutionChange={onExecutionChange}
					editTarget={editTarget}
					recallPrefill={recallPrefill}
					onEditSubmit={(uuid, originalText, newText) => {
						setEditTarget(null);
						enterFollow();
						onEditResend?.(uuid, originalText, newText);
					}}
					onEditCancel={() => setEditTarget(null)}
					onKillOrphan={onKillOrphan}
					onSend={sendAndFollow}
					onStop={onStop}
				/>
			</div>

			{/* 终端面板：沉在整列最底（输入区下方）——打开时输入框等被整体顶上去
			    让出空间，关闭即恢复；条件渲染＝WKWebView 显隐安全集 */}
			{termOpen && (
				<TerminalPanel
					termKey={view.key}
					cwd={view.cwd}
					onClose={() => {
						setTermOpen(false);
						closeAllSessions();
					}}
				/>
			)}

			{/* 项目资源查看器（CLAUDE.md／记忆／MCP／Skills） */}
			<ProjectResources
				open={showResources}
				onClose={() => setShowResources(false)}
				cwd={view.cwd}
			/>
		</main>
	);
}
