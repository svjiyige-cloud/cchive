import { withDevice } from "@/lib/sessionDevice";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ChatView from "@/components/ChatView";
import CommandPalette from "@/components/CommandPalette";
import DigestView from "@/components/DigestView";
import PendingBanner, { useTrayGoto } from "@/components/PendingBanner";
import CompletionNotice from "@/components/CompletionNotice";
import Sidebar from "@/components/Sidebar";
import { DirPicker } from "@/components/DirPicker";
import { ImportDialog } from "@/components/ImportDialog";
import { NewProjectDialog } from "@/components/NewProjectDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { RemoteSetup, RemoteSetupScreen } from "@/components/RemoteSetup";
import RecallDialog from "@/components/RecallDialog";
import RemoteWorkPanel from "@/components/RemoteWorkPanel";
import SyncDialog from "@/components/SyncDialog";
import { MobileUpdateDialog } from "@/components/MobileUpdateDialog";
import { useMobileUpdateCheck } from "@/hooks/useMobileUpdateCheck";
import { isLocalCwd } from "@/components/sessionDevice";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { ipcMode, ipcRuntime, onConnChange, onModeChange } from "@/lib/ipc";
import { tCurrent } from "@/i18n";
import { readCached } from "@/lib/remote-cache";
import { useArchived } from "@/hooks/useArchived";
import { useCcEvents } from "@/hooks/useCcEvents";
import { useFeed } from "@/hooks/useFeed";
import { useWatchNotice } from "@/hooks/useWatchNotice";
import { useDevices } from "@/hooks/useDevices";
import { useNewSessionShortcut } from "@/hooks/useNewSessionShortcut";
import { useViewHistory } from "@/hooks/useViewHistory";
import { useSubsActions } from "@/hooks/useSubsActions";
import { msgFlowSize, nextUid } from "@/lib/utils";
import { setSessionLinkHandler } from "@/lib/openExternal";
import { buildAgentFindPrompt } from "@/lib/agent-find";
import type {
	ActiveView,
	ChatMessage,
	ImageAttach,
	ParentLink,
	PermReq,
	PermissionMode,
	ProcStatus,
	QueueItem,
	RewindMode,
	SendMode,
	SessionMeta,
} from "@/lib/types";
import { usePermActions } from "@/hooks/usePermActions";
import { call, sub } from "@/lib/ipc";

/** session_tail 的返回：增量跟随的起点锚（offset 恒停在完整行边界） */
type SessionTailOut = { offset: number; tail_uuid: string | null };
/** follow_session 的返回：reload=true 表示增量无从判定，须走全量路径 */
interface FollowOut {
	reload: boolean;
	append?: ChatMessage[];
	offset: number;
	tail_uuid: string | null;
}
/** 当前会话的增量锚点（session_tail 建立，follow_session 推进） */
interface FollowAnchor {
	file: string;
	offset: number;
	tail: string | null;
}

export default function App() {
	// 形态：手机未配对 → 全屏引导；窄屏（手机/窄窗口）→ 单栏导航
	// mode 订阅化：清配置回配对屏必须即时（裸直读要等无关 render，点击
	// 「重新配对」无反应的实测症状）
	const remoteMode = useSyncExternalStore(
		onModeChange,
		() => ipcMode() === "remote",
	);
	const [connDown, setConnDown] = useState(false);
	// 断连横幅的人工出口：打开预填现配置的连接弹窗（重试/改地址），不再清
	// 配置回配对屏——token 只配一次，自动重连救不回来时点一下「连接」即恢复
	const [showRemoteSetup, setShowRemoteSetup] = useState(false);
	// 批量回拉对话框（侧栏三点菜单入口）
	const [showRecall, setShowRecall] = useState(false);
	// 外出工作台（云端直连，不经 Mac）
	const [showCloudDirect, setShowCloudDirect] = useState(false);
	const [showSync, setShowSync] = useState(false);
	// Android 应用内更新：首页空闲自动检查，新版直接弹窗（collector 同款）
	const { updOpen, setUpdOpen } = useMobileUpdateCheck();
	const narrow = useIsNarrow();
	useEffect(() => onConnChange((ok) => setConnDown(!ok)), []);
	const [view, setView] = useState<ActiveView | null>(null);
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [loading, setLoading] = useState(false);
	const [generating, setGenerating] = useState(false);
	// 待发队列：生成中的输入已改为直接写 stdin（cc 工具间隙 steering 消费，实证
	// 支持），不排队；队列只剩遗留（注入失败暂存/进程退出前未发出），下次直发
	// 自动合并补发，浮条「全部插入」可手动补发
	// 按会话 key 分桶：浮条/自动发送/进程退出清理都只作用于本会话，防跨会话串台
	// localStorage 持久化：重启后浮条恢复，用户敲的需求不凭空丢失。
	// 条目带可选图片（遗留补发保真）；写入 try/catch——巨图 base64 顶爆配额时
	// 降级丢图保文本，不让整份队列持久化失败
	const normQueue = (v: unknown): Record<string, QueueItem[]> => {
		if (typeof v !== "object" || v === null) return {};
		const out: Record<string, QueueItem[]> = {};
		for (const [k, arr] of Object.entries(v as Record<string, unknown>)) {
			if (!Array.isArray(arr)) continue;
			out[k] = arr
				.map((it) =>
					typeof it === "string"
						? { text: it } // 旧版纯文本条目
						: typeof it === "object" && it !== null && typeof (it as QueueItem).text === "string"
							? (it as QueueItem)
							: null,
				)
				.filter((x): x is QueueItem => !!x);
		}
		return out;
	};
	const [queue, setQueue] = useState<Record<string, QueueItem[]>>(() => {
		try {
			return normQueue(JSON.parse(localStorage.getItem("cchive-queue") ?? "{}"));
		} catch {
			return {};
		}
	});
	const queueRef = useRef<Record<string, QueueItem[]>>({});
	queueRef.current = queue;
	useEffect(() => {
		try {
			localStorage.setItem("cchive-queue", JSON.stringify(queue));
		} catch {
			// 配额溢出（巨图 base64）：丢图降级重试一次，文本条目保住
			const stripped = Object.fromEntries(
				Object.entries(queue).map(([k, arr]) => [k, arr.map((it) => ({ text: it.text }))]),
			);
			try {
				localStorage.setItem("cchive-queue", JSON.stringify(stripped));
			} catch {
				/* 彻底存不下就算了（内存态仍在，本次会话内不受影响） */
			}
		}
	}, [queue]);
	// result 事件到达后要执行的动作（编辑重发续跑 / 排队「立即」插队）
	const afterResultRef = useRef<{ key: string; run: () => void } | null>(null);
	const [perms, setPerms] = useState<PermReq[]>([]);
	const [permMode, setPermMode] = useState<PermissionMode>(() => {
		const s = localStorage.getItem("cchive-perm-mode");
		return (s as PermissionMode) || "bypassPermissions";
	});
	// 主题：实时跟随系统（未手动干预时），手动调整仅在本次运行内锁定，
	// 重启后回到跟随系统（旧版 localStorage 持久化只写不读早已无效，顺手清遗留键）
	const [theme, setTheme] = useState<"light" | "dark">(() => {
		localStorage.removeItem("cchive-theme");
		return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
	});
	// 手动切换过 → 本次运行不再跟随系统（dirty 标志，不持久化）
	const themeTouchedRef = useRef(false);
	useEffect(() => {
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const onChange = (e: MediaQueryListEvent) => {
			if (!themeTouchedRef.current) setTheme(e.matches ? "dark" : "light");
		};
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);
	// Android：activity 声明 uiMode 不重建，WebView 不会重评估 prefers-color-scheme
	// （matchMedia 收不到 change）——系统暗色切换由 MainActivity 原生层主动推，
	// 此处接收，跟随语义与 matchMedia 相同（手动干预后不覆盖）。桌面端无此调用。
	useEffect(() => {
		const w = window as { __setNativeTheme?: (dark: boolean) => void };
		w.__setNativeTheme = (dark) => {
			if (!themeTouchedRef.current) setTheme(dark ? "dark" : "light");
		};
		return () => {
			delete w.__setNativeTheme;
		};
	}, []);
	const setThemeManual = useCallback((t: "light" | "dark") => {
		themeTouchedRef.current = true;
		setTheme(t);
	}, []);
	const [sendMode, setSendMode] = useState<SendMode>(() =>
		localStorage.getItem("cchive-send-mode") === "newline" ? "newline" : "send",
	);
	const [sidebarWidth, setSidebarWidth] = useState(() => {
		const s = localStorage.getItem("cchive-sidebar-width");
		// 与拖拽范围一致的 clamp，防脏数据
		return s ? Math.min(440, Math.max(200, Number(s) || 320)) : 320;
	});
	// 侧栏收起（桌面宽屏隐藏，主区全宽）：窄屏单栏切换与它无关
	const [sidebarCollapsed, setSidebarCollapsed] = useState(
		() => localStorage.getItem("cchive-sidebar-hidden") === "1",
	);
	// 窗口收放动画代际：连续 toggle 时作废进行中的旧循环（旧循环静默退出，
	// 新循环从当前实际几何起算——起点重读 outerPosition/innerSize）
	const sidebarAnimGen = useRef(0);
	// 收起/展开统一入口（⌘B、头部按钮、空态把手共用）：用户口径「收起＝隐藏
	// 侧栏＋减少窗口宽度」（2026-12-13）——桌面端切换时同步收窄/放宽窗口一个
	// 侧栏宽；方向＝从左往右收缩（同日定案）：窗口左缘随宽度反向平移，右缘
	// ——即会话区——屏幕位置保持不动。每步几何走 Rust 侧原子 set_window_frame
	// （NSWindow setFrame 一次改位置+宽度）：setPosition+setSize 两次调用之间
	// 有一帧中间态（右缘先外扩再回位）、最大化场景还要先 unmaximize 叠系统
	// 恢复动画——多跳的中间帧就是「一闪一闪」的根因；setFrame 且 zoom 状态
	// 随之自动解除，无需 unmaximize。平滑动画由 rAF 分步驱动（每帧一次
	// setFrame＋easeOutCubic 缓动，2026-12-13 用户「加点动画别太突兀」）——
	// NSWindow 原生 animate:YES 与 NSAnimationContext+animator 在 wry 窗口
	// 上实测均不产生动画（CGWindowList 合成器真值两态直达），分步是唯一
	// 可靠路径；每步绝对设置无累积误差，插值构造保证右缘全程不动。最大化
	// 时展开只切 UI（窗口已占满屏，侧栏回来自然会话区让位）；全屏恒只切
	// UI。下限钳 tauri.conf minWidth（860，恒高于窄屏断点 768，不会误触单
	// 栏模式）
	const toggleSidebar = useCallback(() => {
		const next = !sidebarCollapsed;
		setSidebarCollapsed(next);
		if (ipcRuntime() !== "desktop") return;
		void (async () => {
			try {
				const { invoke } = await import("@tauri-apps/api/core");
				const { getCurrentWindow, LogicalPosition, LogicalSize } = await import("@tauri-apps/api/window");
				const win = getCurrentWindow();
				if (await win.isFullscreen()) return;
				if ((await win.isMaximized()) && !next) return; // 最大化下展开：只切 UI
				const scale = await win.scaleFactor();
				const inner = await win.innerSize(); // PhysicalSize → 逻辑像素
				const pos = await win.outerPosition(); // PhysicalPosition
				const w0 = inner.width / scale;
				const x0 = pos.x / scale;
				const w1 = Math.max(860, Math.round(w0 + (next ? -1 : 1) * sidebarWidth));
				if (Math.abs(w1 - w0) <= 0.5) return; // 钳到底无变化不动窗口
				const x1 = x0 + w0 - w1; // 新左缘＝旧右缘－新宽（右缘不动）
				const gen = ++sidebarAnimGen.current;
				// 窗口被遮挡（WKWebView 判 occluded 时 rAF 全挂起，实测 visibility
				// hidden 下 await raf 永久 pending）：跳过动画一次到位，防「侧栏
				// 已消失窗口不动」的状态分裂
				const jump = async () => {
					try {
						await invoke("set_window_frame", { x: Math.round(x1), w: w1 });
					} catch {
						if (await win.isMaximized()) await win.unmaximize();
						await win.setPosition(new LogicalPosition(Math.round(x1), Math.round(pos.y / scale)));
						await win.setSize(new LogicalSize(w1, Math.round(inner.height / scale)));
					}
				};
				if (document.hidden) {
					await jump();
					return;
				}
				const raf = () => new Promise<number>((r) => requestAnimationFrame(r));
				const t0 = await raf();
				const DUR = 240; // ms——与系统窗口动效量级一致，收放利落不拖沓
				for (;;) {
					const now = await raf();
					if (gen !== sidebarAnimGen.current) return; // 新一轮 toggle 接管
					if (document.hidden) {
						await jump(); // 动画中途被遮挡：直达收尾
						return;
					}
					const t = Math.min(1, (now - t0) / DUR);
					const e = 1 - Math.pow(1 - t, 3); // easeOutCubic：起快收缓
					try {
						await invoke("set_window_frame", {
							x: Math.round(x0 + (x1 - x0) * e),
							w: Math.round(w0 + (w1 - w0) * e),
						});
					} catch {
						// 非 macOS／command 缺失：jump 里同款回退（两步旧形态
						// 一次到位，右缘可能先外扩一帧），保底可用
						await jump();
						return;
					}
					if (t >= 1) return;
				}
			} catch {
				/* 窗口 API 异常不阻塞 UI 切换 */
			}
		})();
	}, [sidebarCollapsed, sidebarWidth]);
	const [showPicker, setShowPicker] = useState(false);
	const [pickerDir, setPickerDir] = useState<string | null>(null);
	const [showImport, setShowImport] = useState(false);
	// 会话总结速览（digest 阅读视图）：打开时占据主区，按需拉取一次
	const [showDigest, setShowDigest] = useState(false);
	// digest「定位到原片段」的待消费目标：ChatView 滚动定位后回调清除
	const [focusUuid, setFocusUuid] = useState<string | null>(null);
	// 全局搜索浮层（⌘K）：标题 → 总结速览 → 人工深入搜索三级渐进
	const [showPalette, setShowPalette] = useState(false);
	// 新建项目弹窗（⌘⇧N / 全局快捷键 / 侧栏加号）
	const [showNewProj, setShowNewProj] = useState(false);
	const [toast, setToast] = useState<string | null>(null);
	const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const showToast = useCallback((t: string) => {
		// 长度封顶 60 字：错误串一长胶囊折行占满屏（移动端尤甚），细节留在原地
		setToast(t.length > 60 ? t.slice(0, 60) + "…" : t);
		if (toastTimer.current) clearTimeout(toastTimer.current);
		toastTimer.current = setTimeout(() => setToast(null), 1600);
	}, []);
	const viewKeyRef = useRef<string | null>(null);
	viewKeyRef.current = view?.key ?? null;

	// 重启恢复上次打开的会话视图：jsonl 校验通过才切（被删/移动则留在列表态）。
	// 必须声明在下方「view 置空清除」的持久化 effect 之前，先读走存储再被清
	// restoring：恢复请求在飞时持久化 effect 不许清 last-view——「读走即清」
	// 的旧口径在 read_session 返回前的空窗里，view 仍为 null 的持久化 effect
	// 会把档抹掉（StrictMode 双挂载下 7ms 就能发生）；若这期间页面被重载/
	// 销毁，下次冷启动无档可恢复＝回到空态
	const restoringRef = useRef(false);
	useEffect(() => {
		const raw = localStorage.getItem("cchive-last-view");
		if (!raw) return;
		try {
			const v = JSON.parse(raw) as ActiveView;
			if (!v?.file) return;
			restoringRef.current = true;
			const file = v.file; // 闭包里保不住属性收窄，提到局部
			// 断网重启秒出：打开过的会话有断连缓存就先铺（remote 模式 LRU 8 条；
			// Mac 不可达时 read_session 要挂到 8s 超时才降级返回缓存，这段窗口
			// 界面不该空白）。网络结果到达后整组覆盖
			const cachedMsgs = readCached<ChatMessage[]>(`session:${file}`);
			if (cachedMsgs?.length) {
				setView(v);
				setMessages(cachedMsgs);
			}
			// 尾锚先取再全量读（固定顺序）：两请求间隙的写入落在 follow 窗口与
			// 读出内容的重叠区，由 follow 的 uuid 去重收编；反序会产生读不到
			// 也永远补不回的空洞
			const tailP = call<SessionTailOut>("session_tail", { file }).catch(() => null);
			call<ChatMessage[]>("read_session", { file })
				.then(async (msgs) => {
					restoringRef.current = false;
					setView(v);
					setMessages(msgs);
					const t = await tailP;
					if (t) followRef.current = { file, offset: t.offset, tail: t.tail_uuid };
				})
				.catch(() => {
					restoringRef.current = false;
				});
		} catch {
			/* 脏数据忽略 */
		}
	}, []);
	// 持久化最后打开的会话（占位空会话不存，重启后进程已亡没有恢复意义；
	// 恢复请求在飞时不清——view 的 null 只是还没回来，不是用户离开）
	useEffect(() => {
		if (view?.file) localStorage.setItem("cchive-last-view", JSON.stringify(view));
		else if (!restoringRef.current) localStorage.removeItem("cchive-last-view");
	}, [view]);

	// 数据供给：会话/侧栏刷新 + 进程/活跃/孤儿轮询 + badge 派生
	const {
		projects,
		groups,
		archivedSessions,
		delegatedSessions,
		lineage,
		watchSessions,
		watchDirs,
		toggleWatch,
		setGroups,
		setArchivedSessions,
		refreshAll,
		statuses,
		orphans,
		activeIds,
		runningKeys,
		currentStatus,
		currentOrphan,
	} = useFeed(view, setView);

	// 回到空状态时清掉残留聊天态（增量锚点一并作废，属于哪个文件都无所谓了）
	useEffect(() => {
		if (!view) {
			setMessages([]);
			setPerms([]);
			setGenerating(false);
			followRef.current = null;
		}
	}, [view]);

	// 外部发起的 turn（路由派发/agent 注入/队列消费）没有本 UI 发送动作给
	// generating 置位：用进程表快照的 turn_running（Rust turn 边界 proc_changed
	// 广播驱动）单向对齐——打开视图/重启恢复路径的兜正；清位仍由 result/exit
	// 事件负责（不反向置 false：UI 发送瞬间快照可能尚未翻 true）
	useEffect(() => {
		if (currentStatus?.running && currentStatus.turn_running) setGenerating(true);
	}, [currentStatus]);

	const viewRef = useRef<ActiveView | null>(null);
	viewRef.current = view;
	// 生成中标志的 ref 版（隐藏降载定时器等闭包里要读最新值，不想重挂监听）
	const generatingRef = useRef(false);
	generatingRef.current = generating;
	// 增量跟随锚点：session_tail 建立、follow_session 推进；置 null＝失效，
	// 下一事件走全量路径重建
	const followRef = useRef<FollowAnchor | null>(null);
	// 刚经历「本 UI 生成」的标志：生成期由 ccproc 事件铺消息，jsonl 与锚点
	// 错位，生成结束回到跟随态要先全量重读重锚
	const wasGeneratingRef = useRef(false);

	// 外部活跃时实时跟随：当前打开的会话若正被外部 cc 写入（且非本 UI 在生成），
	// 由 Rust watcher 的 jsonl_written 事件驱动 follow_session 增量读——只读
	// 新增字节 + 父链校验（首条接尾锚、逐条相接），成立则 append 到既有数组
	// （不整组替换，保住消息引用 → MessageItem memo 生效）；不成立（截断/
	// 分支切换/坏行/远程旧端无此 op）回退全量重读。FSEvents 200ms 合批已在
	// 源头减压，此处再 1s 节流（leading 立读 + trailing 合并静默前的余量）——
	// 消息数与内容都不是快照
	useEffect(() => {
		if (!view?.file) {
			wasGeneratingRef.current = false;
			return;
		}
		if (generating) {
			wasGeneratingRef.current = true; // 生成期不跟随：ccproc 事件在铺消息
			return;
		}
		if (wasGeneratingRef.current) {
			wasGeneratingRef.current = false;
			// 生成期写入与事件铺屏交错，锚点已失真：置空让首事件走全量重建
			followRef.current = null;
		}
		const file = view.file;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let pending = false;
		let busy = false; // 单飞：一发响应落地（锚点推进）后才发下一发，防重叠窗口重复投递
		// 全量路径：尾锚先取再整读（顺序理由见打开会话处），整组替换保留
		// msgFlowSize 防抖——result 并回不增条数，条数＋总块数都不变就不打扰引用
		const fullReload = async (): Promise<void> => {
			try {
				const t = await call<SessionTailOut>("session_tail", { file });
				if (viewRef.current?.file !== file) return;
				followRef.current = { file, offset: t.offset, tail: t.tail_uuid };
				const msgs = await call<ChatMessage[]>("read_session", { file });
				if (viewRef.current?.file !== file) return;
				setMessages((m) => (msgFlowSize(m) !== msgFlowSize(msgs) ? msgs : m));
			} catch {
				// 旧远程桌面端无 session_tail op：退化为纯全量读（follow 每次都
				// 走到这里，等价旧版整组重读行为）
				call<ChatMessage[]>("read_session", { file })
					.then((msgs) => {
						if (viewRef.current?.file !== file) return;
						setMessages((m) => (msgFlowSize(m) !== msgFlowSize(msgs) ? msgs : m));
					})
					.catch(() => {});
			}
		};
		const follow = async (): Promise<void> => {
			const anchor = followRef.current;
			if (!anchor || anchor.file !== file) return fullReload(); // 尚未锚定：全量路径兜底
			let r: FollowOut;
			try {
				r = await call<FollowOut>("follow_session", {
					file,
					offset: anchor.offset,
					tailUuid: anchor.tail,
				});
			} catch {
				return fullReload(); // 远程旧桌面端无此 op 等：退回全量跟随
			}
			if (viewRef.current?.file !== file) return; // 已切走：结果作废
			if (r.reload) return fullReload();
			followRef.current = { file, offset: r.offset, tail: r.tail_uuid };
			const add = r.append ?? [];
			if (!add.length) return;
			setMessages((m) => {
				// uuid 去重：全量读与尾锚间隙的重叠行、生成期事件已铺过的行
				const seen = new Set(m.map((x) => x.uuid));
				const fresh = add.filter((x) => !seen.has(x.uuid));
				if (!fresh.length) return m;
				// 首条是纯 tool_result 回写：并回屏上尾条 assistant（read_session
				// 的整文件口径在文件内就地并回，跨界这只在这里补）
				const head = fresh[0];
				const last = m.length ? m[m.length - 1] : null;
				if (
					last?.role === "assistant" &&
					head.role === "user" &&
					head.blocks.length > 0 &&
					head.blocks.every((b) => b.type === "tool_result")
				) {
					return [
						...m.slice(0, -1),
						{ ...last, blocks: [...last.blocks, ...head.blocks] },
						...fresh.slice(1),
					];
				}
				return [...m, ...fresh];
			});
		};
		const pump = () => {
			if (busy) {
				pending = true;
				return;
			}
			pending = false;
			busy = true;
			void follow().finally(() => {
				busy = false;
				if (pending) {
					pending = false;
					// 单飞期间又有写入：立即补一发；隐藏期到的不读（恢复可见补读）
					if (!document.hidden) pump();
				}
			});
		};
		const kick = () => {
			if (document.hidden) return; // 隐藏窗不白读（持续 30s 后整体卸载，见下）
			if (timer) {
				pending = true; // 节流窗内的后续写入合并到 trailing 一次
				return;
			}
			pump();
			timer = setTimeout(() => {
				timer = null;
				if (pending) pump();
			}, 1000);
		};
		const un = sub<{ file: string }>("jsonl_written", (p) => {
			if (p?.file !== file) return;
			kick();
		});
		// 恢复可见立即补读一次：隐藏期跳过（kick 直接 return）的写入一次追平
		const onVis = () => {
			if (document.visibilityState === "visible") kick();
		};
		document.addEventListener("visibilitychange", onVis);
		return () => {
			un.then((f) => f());
			document.removeEventListener("visibilitychange", onVis);
			if (timer) clearTimeout(timer);
		};
	}, [view, generating]);

	useEffect(() => {
		localStorage.setItem("cchive-perm-mode", permMode);
	}, [permMode]);

	useEffect(() => {
		localStorage.setItem("cchive-sidebar-width", String(sidebarWidth));
	}, [sidebarWidth]);

	useEffect(() => {
		if (sidebarCollapsed) localStorage.setItem("cchive-sidebar-hidden", "1");
		else localStorage.removeItem("cchive-sidebar-hidden");
	}, [sidebarCollapsed]);

	useEffect(() => {
		document.documentElement.classList.toggle("dark", theme === "dark");
		// 原生窗口外观（titlebar）同步跟随：手动锁定时钉死深浅；跟随系统时
		// 传 null 把 appearance 交还系统——钉死会冻结 prefers-color-scheme，
		// 系统主题变化就再也触不到 matchMedia change（开着不跟随的根因）
		call("set_window_theme", {
			dark: themeTouchedRef.current ? theme === "dark" : null,
		}).catch(() => {});
	}, [theme]);

	useEffect(() => {
		localStorage.setItem("cchive-send-mode", sendMode);
	}, [sendMode]);

	// 召回回填信号：queue_cancel 成功后把原文送回输入框继续编辑（seq 触发
	// Composer 预填，同文本重召回也能命中 effect）；发送失败回填（2026-11-20
	// collector_72d13ba0：远程插话报错后输入框被乐观清空，用户文本纯丢失）
	// 走同一条通道，可选带附件图一并恢复
	const [recallPrefill, setRecallPrefill] = useState<{
		seq: number;
		text: string;
		images?: ImageAttach[];
	} | null>(null);
	const recallSeqRef = useRef(0);
	/** 发送失败回填：把刚发的文本（含附件）送回输入框——就算失败也不许丢用户写的字 */
	const restoreDraft = useCallback((text: string, images?: ImageAttach[]) => {
		if (!text && !(images ?? []).length) return;
		recallSeqRef.current += 1;
		setRecallPrefill({ seq: recallSeqRef.current, text, images });
	}, []);
	// 本次撤回的动作模式（edit=回填改写 / delete=直接删）：cancel 回执是异步
	// 事件，模式靠 ref 传到回执处理
	const recallModeRef = useRef<"edit" | "delete">("edit");
	// 事件回调里读最新消息的快照（撤回点击时该条早已在屏上渲染过若干帧）
	const messagesRef = useRef(messages);
	messagesRef.current = messages;
	// 队列撤回回执：成功按模式分派（edit 回填输入框 / delete 只 toast）；失败
	// （已出队消费）提示后条目留在屏上——徽标由 useCcEvents 的 queue_lifecycle/
	// 回显转正收口，这里是竞态兜底
	const handleQueueCancel = useCallback(
		(uuid: string, cancelled: boolean) => {
			if (!cancelled) {
				showToast(tCurrent("app.recalled"));
				return;
			}
			if (recallModeRef.current === "delete") {
				showToast(tCurrent("app.queueDeleted"));
				return;
			}
			const text = messagesRef.current
				.find((x) => x.uuid === uuid)
				?.blocks.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");
			if (text) {
				recallSeqRef.current += 1;
				setRecallPrefill({ seq: recallSeqRef.current, text });
			}
		},
		[showToast],
	);

	// 统一事件处理（blocks 由 Rust 侧转换好）
	useCcEvents({
		refreshAll,
		viewKeyRef,
		queueRef,
		afterResultRef,
		onQueueCancel: handleQueueCancel,
		onProviderNotice: showToast,
		setView,
		setMessages,
		setGenerating,
		setPerms,
		setQueue,
	});

	// 权限/提问应答 + 挂起恢复（逻辑在 usePermActions，selectSession 依赖其 restorePending）
	const { respondPerm, respondAsk, restorePending } = usePermActions(
		view,
		setPerms,
		showToast,
		viewKeyRef,
	);

	// 隐藏降载：窗口隐藏持续 30s → 卸载消息/权限两大数组（长会话的主要常驻
	// 内存），view/选中态/滚动位置等 UI 态保留；生成中不卸（ccproc 事件流还
	// 在铺消息，卸了回屏会闪半截），下一窗再评估。恢复可见立即全量重建
	// （内容 + 尾锚重取，跟随 effect 的可见补读会再校准一轮，msgFlowSize
	// 相同不换引用）＋恢复挂起权限卡（隐藏期事件被 viewKey 过滤丢弃，不
	// 恢复就是永久死锁）
	useEffect(() => {
		if (!view?.file) return;
		const file = view.file;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let unloaded = false;
		const arm = () => {
			timer = setTimeout(() => {
				timer = null;
				if (document.visibilityState !== "hidden") return; // 提前可见：什么都不动
				if (generatingRef.current) return arm(); // 生成中：延后一窗再评估
				unloaded = true;
				followRef.current = null; // 锚点随内容一并作废
				setMessages([]);
				setPerms([]);
			}, 30_000);
		};
		const onVis = () => {
			if (document.visibilityState === "hidden") {
				if (!timer && !unloaded) arm();
				return;
			}
			if (timer) {
				clearTimeout(timer); // 30s 内回来：原样保留
				timer = null;
				return;
			}
			if (!unloaded) return;
			unloaded = false;
			const v = viewRef.current;
			if (!v || v.file !== file) return;
			call<SessionTailOut>("session_tail", { file })
				.then((t) => {
					if (viewRef.current?.file !== file) return null;
					followRef.current = { file, offset: t.offset, tail: t.tail_uuid };
					return call<ChatMessage[]>("read_session", { file });
				})
				.then((msgs) => {
					if (!msgs || viewRef.current?.file !== file) return;
					setMessages(msgs);
					const cur = viewRef.current;
					if (cur?.sessionId) restorePending(cur.sessionId);
				})
				.catch(() => {});
		};
		document.addEventListener("visibilitychange", onVis);
		return () => {
			document.removeEventListener("visibilitychange", onVis);
			if (timer) clearTimeout(timer);
		};
	}, [view?.file, restorePending]);

	// 装载代际：每次换视图 +1，迟到响应一律作废。read_session 是全文件解析，
	// 大会话更慢——连点两个会话时先点的响应可能晚于后点的落地，把消息列表
	// 覆写成上一个会话的内容：侧栏高亮已切走、正文还停在旧会话，再点同一行
	// 又被 selectSession 的「同会话不重载」短路，表现成「点击没反应/不会
	// 切换」（2026-12-13 用户反馈，本地连点 4.7MB→0.4MB 稳定复现）。
	// 不走 loadView 的直接换视图入口（新建会话/新建项目/归档）也要 +1。
	const loadGenRef = useRef(0);

	// 会话视图加载主体（selectSession 与切换历史回放共用）：调用方构造好
	// ActiveView（侧栏点选新构造 key=会话 id；历史回放保留原 key——草稿/
	// 队列映射都以 key 为键，保 key 即保打了一半的输入）
	const loadView = useCallback((v: ActiveView) => {
		const gen = ++loadGenRef.current;
		const fresh = () => gen === loadGenRef.current; // 本次装载仍是最新
		setShowDigest(false); // 任何入口跳会话都让出 digest 阅读视图
		setView({ ...v });
		setPerms([]);
		// mid-turn 打开（外部派发/注入正在生成）：按进程表快照置位——无条件
		// 置 false 会让生成中的会话打开即「发送」按钮，直到下一帧才纠正。
		// state 快照可能滞后一个广播周期（turn 刚结束的窗口），紧跟一次
		// 权威拉取覆写（读的就是当下锚点，开视图竞态兜死）
		setGenerating(
			statuses.some((s) => s.key === v.key && s.running && s.turn_running === true),
		);
		call<ProcStatus[]>("session_statuses")
			.then((ss) => {
				if (!fresh()) return; // 已切走/又换过视图：结果作废
				setGenerating(
					(ss ?? []).some((s) => s.key === v.key && s.running && s.turn_running === true),
				);
			})
			.catch(() => {});
		if (v.sessionId) restorePending(v.sessionId); // 占位会话无 id 可挂
		if (!v.file) {
			// 占位空会话（jsonl 未落盘）：无历史可读
			setMessages([]);
			setLoading(false);
			followRef.current = null;
			return;
		}
		setLoading(true);
		// 断连时秒出：打开过的会话（LRU 缓存）先铺上再等网络——远程模式下
		// read_session 失败最终会降级返回同一份缓存，先铺只是省掉 8s 等待
		const cachedMsgs = readCached<ChatMessage[]>(`session:${v.file}`);
		if (cachedMsgs?.length) {
			setMessages(cachedMsgs);
			setLoading(false);
		}
		// 闭包里保不住属性收窄，提到局部（重启恢复 effect 同款）
		const file = v.file;
		// 尾锚先取再全量读（固定顺序，理由见重启恢复 effect 处注释）
		const tailP = call<SessionTailOut>("session_tail", { file }).catch(() => null);
		call<ChatMessage[]>("read_session", { file })
			.then(async (msgs) => {
				if (!fresh()) return; // 过期装载：不许覆盖当前会话的消息
				setMessages(msgs);
				if (msgs.length === 0) console.warn("read_session returned 0 messages for", file);
				const t = await tailP;
				if (!t || !fresh()) return; // 尾锚同样按代际作废（防跟随锚串文件）
				followRef.current = { file, offset: t.offset, tail: t.tail_uuid };
			})
			.catch((e) => {
				if (!fresh()) return;
				// 读取失败不再静默成“空会话”
				setMessages([
					{
						uuid: `err-${Date.now()}`,
						role: "assistant",
						ts: null,
						blocks: [{ type: "text", text: tCurrent("app.readFail", { err: String(e) }) }],
					},
				]);
			})
			.finally(() => {
				if (fresh()) setLoading(false); // 过期装载的收尾不许关掉新会话的 loading
			});
	}, [restorePending, statuses]);

	// 切换历史（浏览器式 back/forward）：所有主动切走（selectSession/
	// newSession/新建项目）在 loadView 前把当前视图压入后退栈；⌘[／⌘]
	// 与头部按钮在栈间回放。挂载点必须在 loadView 之后（依赖注入）
	const {
		histBack,
		histFwd,
		pushHistory,
		clearForward,
		navBack,
		navFwd,
	} = useViewHistory(view, viewRef, loadView);

	const selectSession = useCallback((meta: { id: string; file: string; cwd: string; title: string }, focusUuid?: string) => {
		// 点的就是当前打开的会话：不重复加载——消息已在屏上，全量重读只会
		// 闪一次重铺（缓存先铺也重挂 DOM）；带 focusUuid 的定位例外，仍要滚
		const cur = viewRef.current;
		if (cur?.sessionId === meta.id && (cur.file ?? null) === (meta.file || null)) {
			return;
		}
		pushHistory(cur);
		clearForward();
		setFocusUuid(focusUuid ?? null); // digest 定位：加载完滚到该消息并高亮
		loadView({
			key: meta.id,
			sessionId: meta.id,
			cwd: meta.cwd,
			file: meta.file || null,
			title: meta.title,
		});
	}, [loadView, pushHistory, clearForward]);

	// 菜单栏图标菜单 → 直切会话（与横幅同一入口）
	useTrayGoto(groups, selectSession);

	// 完成提醒（watch 会话/目录 turn 收尾）：响铃 + 右上角通知条（跳转即
	// selectSession，与侧栏点击同一入口）；当前正看的会话在 hook 内过滤
	const { notices: watchNotices, dismiss: dismissWatchNotice } = useWatchNotice({
		watchSessions,
		watchDirs,
		viewKeyRef,
		groups,
	});

	// ⌘K 全局搜索浮层（任意位置召唤；侧栏原 ⌘K 会话搜索改为 ⌘⇧F）；
	// ⌘⇧N 新建项目弹窗（系统级全局快捷键由 Rust 注册，cchive://newproj 事件到这）；
	// ⌘B 侧栏收起/展开（宽屏双栏才有此概念；窄屏 no-op——单栏切换不看 collapsed，
	// 免得窄屏按下、随后拉宽窗口时侧栏莫名消失）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const meta = e.metaKey || e.ctrlKey;
			if (meta && !e.shiftKey && e.key.toLowerCase() === "k") {
				e.preventDefault();
				setShowPalette(true);
			} else if (meta && e.shiftKey && e.key.toLowerCase() === "n") {
				e.preventDefault();
				setShowNewProj(true);
			} else if (meta && !e.shiftKey && e.key.toLowerCase() === "b") {
				if (narrow) return;
				e.preventDefault();
				toggleSidebar();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [narrow, toggleSidebar]);
	// 系统级全局快捷键（⌘⇧N 可在设置改）触发：Rust 把主窗口置前后广播此事件
	useEffect(() => {
		const un = sub("cchive://newproj", () => setShowNewProj(true));
		return () => {
			un.then((f) => f());
		};
	}, []);

	// 目录分组 + 号：仅切到新会话视图，不拉进程——首条消息发送时 send 里
	// start_session 按需拉起（resume=null = 新会话），空会话不白跑一个 cc，
	// 也不会 5 分钟后被 idle 回收弹「已休眠」
	const newSession = useCallback((cwd: string, device: string | null = null) => {
		loadGenRef.current += 1; // 作废在飞的会话装载（迟到响应不许铺进占位会话）
		setShowDigest(false);
		pushHistory(viewRef.current); // ⌘[ 可回原会话；占位视图入栈，切走后可回（草稿按 key 保留）
		clearForward();
		const key = crypto.randomUUID();
		setView({ key, sessionId: null, cwd, file: null, title: tCurrent("common.newSession"), device });
		setMessages([]);
		setLoading(false);
		setPerms([]);
		setGenerating(false);
		followRef.current = null; // 无文件的占位会话：增量锚点不适用
		// 发送首条消息后：init 事件把真实 session_id 写回 view，
		// Rust 侧同时把它追加进目录订阅
	}, [pushHistory, clearForward]);

	// ⌘N：当前会话内立即同目录新建会话，光标自动落回输入框
	useNewSessionShortcut(viewRef, newSession);

	// 新建项目落地：在新目录直接开会话并自动发送描述（即初始 prompt）。
	// 不复用 send（它读闭包里的 view state，setView 后来不及刷新）——同步
	// 构造 view 走同一条 start_session + send_message 链路
	const newProjectFlow = useCallback(
		async (cwd: string, prompt: string) => {
			loadGenRef.current += 1; // 同 newSession：占位视图不受在飞装载影响
			setShowDigest(false);
			pushHistory(viewRef.current); // 与 newSession 同口径：切换历史可回原处
			clearForward();
			const key = crypto.randomUUID();
			setView({ key, sessionId: null, cwd, file: null, title: tCurrent("common.newSession") });
			const u = nextUid();
			setMessages([
				{ uuid: u, role: "user", ts: null, blocks: [{ type: "text", text: prompt }], local: true },
			]);
			setLoading(false);
			setPerms([]);
			setGenerating(true);
			try {
				await call("start_session", { key, cwd, resume: null, permissionMode: permMode });
				await call("send_message", { key, text: prompt });
			} catch (e) {
				setGenerating(false);
				setMessages((m) => [
					...m,
					{
						uuid: nextUid(),
						role: "assistant",
						ts: null,
						blocks: [{ type: "text", text: `⚠ ${String(e)}` }],
					},
				]);
			}
		},
		[permMode, pushHistory, clearForward],
	);

	// Agent 帮找（全局搜索 ⌘K 的兜底层，2026-11-12）：按自然语言描述全盘
	// 找会话——建新会话把任务书发出去，执行方 rg 扫 ~/.claude/projects 全量
	// jsonl（含归档/未订阅），结果里的 cchive://session/<sid> 链接点击直达
	//（handler 注册在 openParent 附近）。cwd 落当前会话项目；无当前视图
	// 则取最近活跃会话的项目
	const agentFind = useCallback(
		(q: string) => {
			if (!q.trim()) return;
			const cwd =
				(viewRef.current?.cwd && isLocalCwd(viewRef.current.cwd)
					? viewRef.current.cwd
					: null) ||
				groups
					.flatMap((g) => g.sessions)
					// 排除判定会话与异机会话：判定目录在 hosta、云端项目在远端，
					// 本机 start_session 都会直接失败
					.filter((s) => s.cwd && !s.judge && isLocalCwd(s.cwd))
					.sort((a, b) => b.last_active - a.last_active)[0]?.cwd;
			if (!cwd) return;
			void newProjectFlow(cwd, buildAgentFindPrompt(q.trim()));
		},
		[groups, newProjectFlow],
	);

	const killOrphan = useCallback(
		async (pid: number) => {
			await call("kill_orphan", { pid }).catch((e) => showToast(String(e)));
			// orphans_changed 事件会自动把状态刷回来
		},
		[showToast],
	);

	// 待发队列「全部插入」：整队以「--」行分隔合并成一条，走与 send 相同的
	// 唤醒-发送流程（进程可能在休眠）。生成中不再排队（stdin 直插），队列只有
	// 遗留（注入失败/进程退出前未发出），浮条即为此场景的补发入口
	// 乐观上屏 blocks：文字（非空）＋附件图，与 Rust content_to_blocks 的
	// image block 形态一致（回显转正后渲染同构）
	const msgBlocks = (text: string, images?: ImageAttach[]) => [
		...(text ? [{ type: "text" as const, text }] : []),
		...(images ?? []).map((im) => ({ type: "image" as const, media: im.media, data: im.data })),
	];

	const sendQueued = useCallback(async () => {
		const v = viewRef.current;
		if (!v) return;
		const k = v.key;
		const items = queueRef.current[k] ?? [];
		if (!items.length) return;
		// 合并口径与遗留合并一致：文字以「--」拼接（空文段跳过），图片汇总随行
		const text = items
			.map((it) => it.text)
			.filter((s) => s.trim())
			.join("\n--\n");
		const images = items.flatMap((it) => it.images ?? []);
		setQueue((q) => ({ ...q, [k]: [] }));
		const u = nextUid();
		setMessages((m) => [
			...m,
			{ uuid: u, role: "user", ts: null, blocks: msgBlocks(text, images), local: true },
		]);
		setGenerating(true); // 放最后语义同 send：失败路径会复位
		try {
			await call("start_session", {
				key: k,
				cwd: v.cwd,
				resume: v.sessionId ?? null,
				permissionMode: permMode,
			});
			await call("send_message", { key: k, text, images: images.length ? images : undefined });
		} catch (e) {
			setGenerating(false);
			setMessages((m) => m.filter((x) => x.uuid !== u));
			setQueue((q) => ({ ...q, [k]: [...items, ...(q[k] ?? [])] }));
			showToast(tCurrent("app.sendFail", { err: String(e) }));
		}
	}, [permMode, showToast]);

	const send = useCallback(
		async (text: string, images?: ImageAttach[]) => {
			if (!view || (!text.trim() && !(images ?? []).length)) return;
			// 异机会话先判归属（Rust 单一数据源）：Agent 路由派发到远端设备的会话、
			// session-sync 拉回的远端目录会话、已委托会话——本机没有它们的 jsonl
			// 写入权，也不该本机拉起 cc（老链路会拿 /home/user/… 当 current_dir，
			// 报「启动 claude 失败: No such file or directory」）。消息经远端协议
			// 直达：对方生成中＝stdin 插话（steering），空闲/已退＝带 sid 远端 resume
			const route = await call<{ local: boolean; device?: { id: string; name: string } }>(
				"session_route",
				{ cwd: view.cwd, sid: view.sessionId ?? null },
			).catch(() => null); // 判定链路不可用（旧版远端无此 op）→ 原样走本机链路
			if (route && !route.local) {
				const u = nextUid();
				setMessages((m) => [
					...m,
					{ uuid: u, role: "user", ts: null, blocks: msgBlocks(text, images), local: true },
				]);
				try {
					const r = await call<{ note?: boolean; device?: { id: string; name: string } }>(
						"session_send_remote",
						{
							cwd: view.cwd,
							sid: view.sessionId ?? null,
							text,
							images,
						},
					);
					// 远端回复要等 session-sync 拉回（约 5 分钟档），不挂 generating
					// （本机收不到它的 result 事件，挂上就再也落不下来）
					// 设备名以实际落点为准：多台设备共用同一段远端前缀时（hosta 与
					// hostb 的 pathMap 相同），Rust 按「谁认得这个会话」定归属，
					// 可能不是路由判定先报的那台
					const dev = r?.device?.name ?? route.device?.name ?? "";
					showToast(r?.note ? tCurrent("app.remoteNoted", { dev }) : tCurrent("app.remoteSent", { dev }));
				} catch (e) {
					setMessages((m) => m.filter((x) => x.uuid !== u));
					showToast(tCurrent("app.remoteSendFail", { err: String(e) }));
					// 报错即撤乐观行——文本若不回填输入框就纯丢失（2026-11-20 用户实锤）
					restoreDraft(text, images);
				}
				return;
			}
			// 生成中：普通消息立即写 stdin 注入——cc 在下一个工具间隙消费
			// （stream-json steering，实证），不打断也不等本轮 result；注入失败
			// （进程死等）落队列遗留，下次直发自动合并补发。slash 命令例外：
			// 不直插（见下方），转待发队列等 result 边界补发
			if (generating) {
				const k = view.key;
				const u = nextUid();
				// cc 斜杠命令（/model 等）：命令行 uuid 由 cc 自生成，乐观上屏的
				// uuid 永远等不到回显匹配（卡「发送中/插入」）；命令本身有命令条
				// （jsonl 跟随）＋回复（stdout 流）双反馈，不上屏
				const isSlash = text.trim().startsWith("/");
				// 生成中的 slash 不能直插 stdin：cc 2.1.302+ 在工具间隙消费直插内
				// 容时当普通消息进上下文、不解析为命令（实测「/model 没生效」即
				// 此）。改道待发队列——result 边界（useCcEvents 的 result 事件）
				// 自动合并补发，届时 cc idle 收到 stdin 会按命令解析
				// 带图同道（2026-11-04 实锤）：cc 插话通道（absorbed_mid_turn）
				// 纯文本，image 块被静默丢弃——模型没收到图、jsonl 落盘
				// text-only（会话记录重开后图消失）；转队列等 result 边界补发，
				// 空闲态 stdin 支持图片（协议层 send_message 同口径拒绝兜底）
				if (isSlash || (images ?? []).length) {
					setQueue((q) => ({ ...q, [k]: [...(q[k] ?? []), { text, images }] }));
					showToast(tCurrent(isSlash ? "app.cmdQueued" : "app.imgQueued"));
					return;
				}
				setMessages((m) => [
					...m,
					{
						uuid: u,
						role: "user",
						ts: null,
						blocks: msgBlocks(text, images),
						// 直插没有流回显，写 stdin 成功即入 cc 队列：直接按「插入」
						// 上屏（local 挂「发送中」永远等不到转正）；重开后由
						// read_session 的 queued_command 口径接力，展示不断档
						queued: true,
					},
				]);
				try {
					// uuid 随消息进 cc 队列：召回（cancel_async_message）凭它撤回
					await call("send_message", { key: k, text, uuid: u, images });
				} catch (err) {
					console.warn("[inject] failed, queued:", err);
					setQueue((q) => ({ ...q, [k]: [...(q[k] ?? []), { text, images }] }));
					setMessages((m) => m.filter((x) => x.uuid !== u));
					showToast(tCurrent("app.injectFail", { err: String(err) }));
				}
				return;
			}
			// 队列遗留（进程退出前来不及发的排队消息，exit 不清）：与本条
			// 合并成一并发出（旧的在前），不再无声丢失或挂到天荒地老
			const leftover = queue[view.key] ?? [];
			if (leftover.length) {
				setQueue((q) => ({ ...q, [view.key]: [] }));
				const parts = [...leftover.map((it) => it.text), text].filter((x) => x.trim());
				text = parts.join("\n--\n");
				images = [...leftover.flatMap((it) => it.images ?? []), ...(images ?? [])];
				if (!images.length) images = undefined;
			}
			// 有别的进程在写 jsonl（孤儿遗留 / 外部终端 cc）：以留言插入，
			// 不开新进程——孤儿场景 Rust 守卫兜底防双写。
			// 判活实时查一次：activeIds state 最多滞后 3s，自己进程刚退出的窗口内
			// 滞留值会把发消息误引去「留言」而不是唤醒 resume。
			// ⚠️ 异机（云上）会话不算：它的「活跃」来自设备 agent 实时状态
			// （remote_activity），本地 jsonl 只是同步副本——往副本插留言到不了
			// 云端，必须走下方 view.device 的 dispatch 通道。
			let extActive = !!currentOrphan;
			if (!extActive && view.file && isLocalCwd(view.cwd)) {
				const ids = await call<string[]>("active_sessions", {
					files: [view.file],
				}).catch(() => [] as string[]);
				extActive =
					ids.includes(view.sessionId ?? view.key) &&
					!statuses.some((s) => s.key === view.key && s.running);
			}
			if (extActive && view.file) {
				try {
					await call("append_user_message", { file: view.file, text, images });
					showToast(currentOrphan ? tCurrent("app.orphanNoteBg") : tCurrent("app.orphanNoteNo"));
					const msgs = await call<ChatMessage[]>("read_session", { file: view.file });
					setMessages(msgs);
				} catch (e) {
					showToast(tCurrent("app.insertFail", { err: String(e) }));
					restoreDraft(text, images);
				}
				return;
			}
			// 远端设备新建：不拉本机进程，任务书经 dispatch_task 派远端跑；
			// 会话数据由 session-sync 拉回后自动出现在侧栏（约 30s 新鲜度）
			if (view.device) {
				const dev = view.device;
				// 派发任务书是纯文本通道（dispatch_task 无附件语义），带图先拦下
				if ((images ?? []).length)
					return showToast(tCurrent("app.dispatchNoImage"));
				setMessages((m) => [
					...m,
					{ uuid: nextUid(), role: "user", ts: null, blocks: [{ type: "text", text }] },
				]);
				try {
					const r = await call<{ device?: { name?: string } }>("dispatch_task", {
						cwd: view.cwd,
						text,
						device: dev,
						execution: view.execution,
					});
					showToast(tCurrent("app.dispatched", { dev: r?.device?.name || dev }));
				} catch (e) {
					setMessages((m) => m.slice(0, -1));
					showToast(tCurrent("app.dispatchFail", { err: String(e) }));
					restoreDraft(text);
				}
				return;
			}
			const u = nextUid();
			// 斜杠命令不上屏（同 generating 分支：uuid 转正永不到，命令条/回复
			// 自带反馈），uuid 仍随 stdin 发出（撤回等协议位）
			if (!text.trim().startsWith("/"))
				setMessages((m) => [
					...m,
					{ uuid: u, role: "user", ts: null, blocks: msgBlocks(text, images), local: true },
				]);
			setGenerating(true);
			try {
				await call("start_session", {
					key: view.key,
					cwd: view.cwd,
					resume: view.sessionId ?? null,
					execution: view.execution,
					permissionMode: permMode,
				});
				await call("send_message", { key: view.key, text, images });
			} catch (e) {
				// generating 状态滞后撞上实际在跑的 turn：协议层拒绝带图插话
				//（turn-busy-no-image，模型看不到插话通道里的图）——转待发
				// 队列等 result 边界补发（空闲态 stdin 支持图片），撤回乐观行
				if ((images ?? []).length && String(e).includes("turn-busy-no-image")) {
					setMessages((m) => m.filter((x) => x.uuid !== u));
					setQueue((q) => ({
						...q,
						[view.key]: [...(q[view.key] ?? []), { text, images }],
					}));
					showToast(tCurrent("app.imgQueued"));
					return;
				}
				setGenerating(false);
					setMessages((m) => [
					...m,
					{
						uuid: nextUid(),
						role: "assistant",
						ts: null,
						blocks: [{ type: "text", text: `⚠ ${String(e)}` }],
					},
				]);
				// 启动/发送失败：⚠ 行只是错误提示，正文回填输入框可改可重发
				restoreDraft(text, images);
			}
		},
		[view, queue, permMode, statuses, showToast, generating, currentOrphan],
	);

	// 编辑重发：截断 jsonl 到该消息之前 + 重启进程发送新文本（长驻进程上下文无法回退）
	const doEditResend = useCallback(
		async (uuid: string, originalText: string, newText: string) => {
			const v = viewRef.current;
			if (!v?.file || !v.sessionId) return showToast(tCurrent("app.notSavedEdit"));
			if (activeIds.has(v.sessionId) && !statuses.some((s) => s.key === v.key && s.running))
				return showToast(tCurrent("app.externalRunningEdit"));
			if (orphans.some((o) => o.sid === v.sessionId))
				return showToast(tCurrent("app.orphanRunningEdit"));

			// 截断必须发生在「绝无写入者」的时刻：先 stop 再动文件
			const go = async () => {
				// 编辑重发即截断历史：排队/遗留消息一并作废（exit 已不清队列）
				setQueue((q) => (v.key in q ? { ...q, [v.key]: [] } : q));
				try {
					await call("stop_session", { key: v.key }).catch(() => {});
					// stop 的 exit 事件会顺带清 perms/generating
					await call("edit_resend", { file: v.file, expectPrefix: originalText.slice(0, 80) });
				} catch (e) {
					setGenerating(false);
					showToast(tCurrent("app.editFail", { err: String(e) }));
					restoreDraft(newText);
					return;
				}
				const u = nextUid();
				setMessages((m) => {
					const i = m.findIndex((x) => x.uuid === uuid);
					return [
						...(i >= 0 ? m.slice(0, i) : m),
						{ uuid: u, role: "user", ts: null, blocks: [{ type: "text", text: newText }], local: true },
					];
				});
				try {
					await call("start_session", {
						key: v.key,
						cwd: v.cwd,
						resume: v.sessionId,
						permissionMode: permMode,
					});
					await call("send_message", { key: v.key, text: newText });
					setGenerating(true); // 放最后：stop 的 exit 事件可能晚到清掉状态
				} catch (e) {
					setGenerating(false);
							setMessages((m) => [
						...m,
						{
							uuid: nextUid(),
							role: "assistant",
							ts: null,
							blocks: [{ type: "text", text: `⚠ ${String(e)}` }],
						},
					]);
					restoreDraft(newText);
				}
			};

			if (generating) {
				// 生成中：先优雅中断，等本轮 result 再截断；armed.key 归一到 session_id（事件对外一律 sid，init re-key 后）
				const armed: { key: string; run: () => void } = { key: v.sessionId ?? v.key, run: () => {} };
				const timer = setTimeout(() => {
					if (afterResultRef.current === armed) {
						afterResultRef.current = null;
						setGenerating(false);
						showToast(tCurrent("app.interruptTimeoutEdit"));
					}
				}, 20000);
				armed.run = () => {
					clearTimeout(timer);
					go();
				};
				afterResultRef.current = armed;
				await call("interrupt_session", { key: v.key }).catch(() => {
					clearTimeout(timer);
					afterResultRef.current = null;
					showToast(tCurrent("app.interruptFailEdit"));
				});
			} else {
				await go();
			}
		},
		[activeIds, statuses, orphans, permMode, generating, showToast],
	);

	// 回退（/rewind 等价物，官方 headless 无此命令的自实现）：
	// files＝旁路 `claude -p --resume --rewind-files <uuid>` 把磁盘文件回滚到该
	// 消息时点的 checkpoint 快照；conversation＝截断会话到该 user 消息之前
	// （复用 edit_resend 的文件级回退链路，不重发）；both＝先文件后会话（重来）
	const doRewind = useCallback(
		async (uuid: string, mode: RewindMode) => {
			const v = viewRef.current;
			if (!v?.file || !v.sessionId) return showToast(tCurrent("app.notSavedRewind"));
			if (activeIds.has(v.sessionId) && !statuses.some((s) => s.key === v.key && s.running))
				return showToast(tCurrent("app.externalRunningRewind"));
			if (orphans.some((o) => o.sid === v.sessionId))
				return showToast(tCurrent("app.orphanRunningRewind"));

			const go = async () => {
				try {
					// 文件级动作必须发生在「绝无写入者」的时刻：先 stop 再动手
					await call("stop_session", { key: v.key }).catch(() => {});
					let fileMsg: string | null = null;
					if (mode === "files" || mode === "both") {
						const r = await call<{ message?: string }>("rewind_files", {
							cwd: v.cwd,
							file: v.file,
							uuid,
						});
						fileMsg = r?.message?.split("\n").pop()?.trim() || null;
					}
					if (mode === "conversation" || mode === "both") {
						// 回退即截断历史：遗留待发一并作废
						setQueue((q) => (v.key in q ? { ...q, [v.key]: [] } : q));
						await call("rewind_conversation", { file: v.file, uuid });
						// suppress 压掉了 jsonl_written，主动重读刷新视图
						const msgs = await call<ChatMessage[]>("read_session", { file: v.file });
						setMessages(msgs);
					}
					const tail = fileMsg ? `（${fileMsg}）` : "";
					showToast(
						mode === "files"
							? (fileMsg ?? tCurrent("app.fileRolled"))
							: mode === "both"
								? tCurrent("app.rewindToPoint", { tail })
								: tCurrent("app.rewindBefore"),
					);
				} catch (e) {
					showToast(tCurrent("app.rewindFail", { err: String(e) }));
				}
			};

			if (generating) {
				// 生成中：先优雅中断，等本轮 result 再回退（与编辑重发同款 armed 模式）
				const armed: { key: string; run: () => void } = { key: v.sessionId ?? v.key, run: () => {} };
				const timer = setTimeout(() => {
					if (afterResultRef.current === armed) {
						afterResultRef.current = null;
						setGenerating(false);
						showToast(tCurrent("app.interruptTimeoutRewind"));
					}
				}, 20000);
				armed.run = () => {
					clearTimeout(timer);
					go();
				};
				afterResultRef.current = armed;
				await call("interrupt_session", { key: v.key }).catch(() => {
					clearTimeout(timer);
					afterResultRef.current = null;
					showToast(tCurrent("app.interruptFailRewind"));
				});
			} else {
				await go();
			}
		},
		[activeIds, statuses, orphans, generating, showToast],
	);

	const stop = useCallback(async () => {
		if (!view) return;
		// 优先优雅中断（进程保留可继续聊）；失败再兜底 kill
		try {
			await call("interrupt_session", { key: view.key });
		} catch {
			await call("stop_session", { key: view.key }).catch(() => {});
			setGenerating(false);
		}
	}, [view]);

	// 立即终止（状态徽章点击）：直接 stop_session 杀进程组，不等 5 分钟自动休眠；
	// exit 事件驱动 UI 归位（generating/perms/徽章），记录在 jsonl 已持久化
	const kill = useCallback(() => {
		if (!view) return;
		call("stop_session", { key: view.key }).catch(() => {});
	}, [view]);

	// 订阅与数据操作（写侧）：订阅增删、回收站、导入、重启唤醒
	const {
		saveDir,
		removeDir,
		removeImport,
		removeImportGroup,
		trashSession: trashSessionOp,
		importText,
		restartSession,
	} = useSubsActions(refreshAll, showToast, permMode);

	// 多设备委托/回拉（出门场景：会话交云端续跑，Mac 可睡；回拉统一搜索）
	const { onlineDevices, refreshDevices, delegate, recall } = useDevices(showToast);

	// 归档：纯 UI 隐藏偏好，jsonl 记录与订阅数据都不动。
	// 拆分口径在 Rust（side_groups 载荷），这里只做写操作＋乐观挪动
	// 分发关联跳转：按主会话 id 解析（改名/归档不影响）后打开；已订阅则侧栏
	// 定位由 revealId 基建自动完成，未订阅也能直接打开会话
	const openParent = useCallback(
		(l: ParentLink) => {
			call<{ id: string; file: string; cwd: string; title: string } | null>(
				"find_session_by_id",
				{ id: l.sid },
			)
				.then((m) => {
					if (m && m.id) selectSession(m);
					else showToast(tCurrent("app.mainGone", { id: l.sid.slice(0, 8) }));
				})
				.catch((e) => showToast(tCurrent("app.jumpFail", { err: String(e) })));
		},
		[selectSession, showToast],
	)

	// 帮找结果里的会话深链：cchive://session/<sid> 点击 → 解析会话（全盘
	// find，未订阅也能开）＋顺手导入侧栏（幂等）＋打开。与 openParent 同款
	// 解析链路，多一步 import（帮找命中的会话常在未订阅目录）
	useEffect(() => {
		setSessionLinkHandler((sid) => {
			call<{ id: string; file: string; cwd: string; title: string } | null>(
				"find_session_by_id",
				{ id: sid },
			)
				.then((m) => {
					if (m && m.id) {
						void importText(sid);
						selectSession(m);
					} else {
						showToast(tCurrent("app.mainGone", { id: sid.slice(0, 8) }));
					}
				})
				.catch((e) => showToast(tCurrent("app.jumpFail", { err: String(e) })));
		});
		return () => setSessionLinkHandler(null);
	}, [importText, selectSession, showToast]);

	const { archive: archiveOp, unarchive, clearArchive } = useArchived(
		groups,
		archivedSessions,
		setGroups,
		setArchivedSessions,
		refreshAll,
		showToast,
	);

	// 归档/删除的正是当前打开的会话 → 右侧回空态（侧栏条目已消失，留着右侧违和；
	// setView(null) 会连带清掉消息/权限/生成态）
	// 归档允许在运行中做，但先终止进程（记录保留）；删除由菜单层放行到空会话
	const archive = useCallback(
		(id: string) => {
			// 归档的正是当前视图：随后会被置空，作废在飞装载防迟到消息回填
			const cur = viewRef.current;
			if (cur && (cur.sessionId === id || cur.key === id)) loadGenRef.current += 1;
			const wasRunning = runningKeys.has(id);
			if (wasRunning) call("stop_session", { key: id }).catch(() => {});
			archiveOp(id, wasRunning);
			setView((v) => (v && (v.sessionId === id || v.key === id) ? null : v));
		},
		[archiveOp, runningKeys],
	);
	// 空会话运行中也可直删（无记录可丢，不再「先停止后确认」两步走）：
	// 运行中的先终止进程；jsonl 未落盘的占位（file 为空）只清视图，跳过回收站
	const trashSession = useCallback(
		async (file: string, id: string) => {
			// 删除的正是当前视图：同 archive 口径作废在飞装载
			const cur = viewRef.current;
			if (cur && (cur.file === file || (!file && cur.sessionId === id))) loadGenRef.current += 1;
			if (runningKeys.has(id)) call("stop_session", { key: id }).catch(() => {});
			setView((v) =>
				v && (v.file === file || (!file && v.sessionId === id)) ? null : v,
			);
			if (!file) return;
			await trashSessionOp(file);
		},
		[trashSessionOp, runningKeys],
	);

	// 同 cwd 时 dir 分组在 side_groups 输出中先于 import，纯导入目录也能拿到初始勾选
	const pickerInitialSelected = useMemo(
		() =>
			pickerDir
				? groups.find((g) => g.cwd === pickerDir)?.sessions.map((s) => s.id) ?? []
				: [],
		[groups, pickerDir],
	);

	// 新会话占位：jsonl 落盘前在目录分组头部显示「(空会话)」，真身出现后自动让位
	const sidebarGroups = useMemo(() => {
		const base = groups; // Rust 已拆归档，ghost 占位在后
		if (!view || view.file || !view.sessionId) return base;
		const exists = base.some(
			(g) => g.kind === "dir" && g.sessions.some((s) => s.id === view.sessionId),
		);
		if (exists) return base;
		const ghost: SessionMeta = {
			id: view.sessionId,
			file: "",
			cwd: view.cwd,
			title: tCurrent("app.ghostSession"),
			last_active: Date.now() / 1000,
			msg_count: 0,
			size_bytes: 0,
			is_empty: true,
		};
		return base.map((g) =>
			g.kind === "dir" && g.cwd === view.cwd ? { ...g, sessions: [ghost, ...g.sessions] } : g,
		);
	}, [groups, view]);

	if (ipcRuntime() === "mobile" && !remoteMode) {
		return <RemoteSetupScreen />;
	}

	return (
		<TooltipProvider>
			{/* safe-area：移动端 edge-to-edge 透窗（状态栏/导航栏区露出本层
			    背景，融为一体）下内容避让；桌面端 env()=0 无影响 */}
			<div className="flex h-full w-full overflow-hidden bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
				{/* 窄屏单栏：看会话／读总结时列表让位（宽屏维持双栏布局）；
				    宽屏收起态（⌘B／侧栏按钮）侧栏整体隐藏，主区全宽。
				    恒挂载＋CSS hidden（不再条件渲染卸载）——筛选态（只看
				    运行中/外部/搜索词等）收起再展开原样保留（2026-12-13） */}
				<Sidebar
					hidden={narrow ? !!view || showDigest : sidebarCollapsed}
					groups={sidebarGroups}
					width={narrow ? 0 : sidebarWidth}
					fill={narrow}
					onResize={setSidebarWidth}
					activeKey={view?.sessionId ?? view?.key ?? null}
					runningKeys={runningKeys}
					onOpenDigest={() => setShowDigest(true)}
					onAddDir={() => {
						refreshAll(); // 打开弹窗时自动扫描最新
						setPickerDir(null);
						setShowPicker(true);
					}}
					onNewProject={() => setShowNewProj(true)}
					onGlobalSearch={() => setShowPalette(true)}
					onNewSession={newSession}
					onEditDir={(cwd) => {
						refreshAll();
						setPickerDir(cwd);
						setShowPicker(true);
					}}
					onRemoveDir={removeDir}
					onDirViewAdd={(cwd) => {
						call("dir_view_add", { cwd })
							.then(() => refreshAll())
							.catch((e) => showToast(tCurrent("app.dirViewFail", { err: String(e) })));
					}}
					onDirViewDisband={(parent) => {
						call("dir_view_disband", { parent })
							.then(() => refreshAll())
							.catch((e) => showToast(tCurrent("app.disbandFail", { err: String(e) })));
					}}
					onAggregateSiblings={(cwd) => {
						call("aggregate_siblings", { cwd })
							.then(() => {
								refreshAll();
								showToast(tCurrent("app.aggregatedSiblings"));
							})
							.catch((e) => showToast(tCurrent("app.aggregateSiblingsFail", { err: String(e) })));
					}}
					onSmartCreate={(name, dirs) => {
						call("smart_create", { name, dirs })
							.then(() => {
								refreshAll();
								showToast(tCurrent("app.aggregated", { n: dirs.length, name }));
							})
							.catch((e) => showToast(tCurrent("app.aggregateFail", { err: String(e) })));
					}}
					onSmartDisband={(name) => {
						call("smart_disband", { name })
							.then(() => refreshAll())
							.catch((e) => showToast(tCurrent("app.disbandFail", { err: String(e) })));
					}}
					onSmartRemove={(name, dir) => {
						call("smart_remove", { name, dirs: [dir] })
							.then(() => refreshAll())
							.catch((e) => showToast(tCurrent("app.moveOutFail", { err: String(e) })));
					}}
					onImport={() => setShowImport(true)}
					onRemoveImport={removeImport}
					onRemoveImportGroup={removeImportGroup}
					onSelect={selectSession}
					onToast={showToast}
					onTrashSession={trashSession}
					onRestartSession={restartSession}
					archivedSessions={archivedSessions}
					onArchive={archive}
					onUnarchive={unarchive}
					onClearArchive={clearArchive}
					delegatedSessions={delegatedSessions}
					onlineDevices={onlineDevices}
					watchSessions={watchSessions}
					watchDirs={watchDirs}
					onToggleWatch={toggleWatch}
					onCtxMenuOpen={() => refreshDevices()}
					onRecallCloud={() => setShowRecall(true)}
					onCloudDirect={() => setShowCloudDirect(true)}
					onSyncCloud={() => setShowSync(true)}
					delegate={delegate}
					recall={recall}
					theme={theme}
					onTheme={setThemeManual}
					sendMode={sendMode}
					onSendMode={setSendMode}
				/>
				<DirPicker
					open={showPicker}
					onClose={() => setShowPicker(false)}
					projects={projects}
					initialDir={pickerDir}
					initialSelected={pickerInitialSelected}
					onSave={saveDir}
					onCleaned={refreshAll}
				/>
				<ImportDialog open={showImport} onClose={() => setShowImport(false)} onImport={importText} />
				<NewProjectDialog
					open={showNewProj}
					onClose={() => setShowNewProj(false)}
					onCreated={(path, prompt) => {
						void newProjectFlow(path, prompt);
					}}
					onToast={showToast}
				/>
				<CommandPalette
					open={showPalette}
					onClose={() => setShowPalette(false)}
					groups={groups}
					archivedSessions={archivedSessions}
					onSelectSession={selectSession}
					onAgentFind={agentFind}
				/>
				<PendingBanner
					statuses={statuses}
					groups={groups}
					viewKey={view?.key ?? null}
					onSelect={selectSession}
				/>
				{!showDigest && (!narrow || view) && (
					<>
						{/* 新会话目标设备选择已挪进输入框上方选择条（ComposerSelectors，
						    随 ChatComposer 渲染）——onDeviceChange 写回 view.device */}
						<ChatView
					parentLink={view?.sessionId ? (lineage[view.sessionId] ?? null) : null}
					sidebarCollapsed={sidebarCollapsed}
					onToggleSidebar={toggleSidebar}
					onOpenParent={openParent}
					view={view}
					messages={messages}
					loading={loading}
					generating={generating}
					navBackLen={histBack.length}
					navFwdLen={histFwd.length}
					onNavBack={navBack}
					onNavFwd={navFwd}
					focusUuid={focusUuid}
					onFocused={() => setFocusUuid(null)}
					perms={perms}
					status={currentStatus}
					active={!!(view && activeIds.has(view.sessionId ?? view.key))}
					orphan={currentOrphan}
					onKillOrphan={killOrphan}
					onKill={kill}
					onEditResend={doEditResend}
					onRewind={doRewind}
					recallPrefill={recallPrefill}
					onRecallQueued={(uuid, mode) => {
						const k = view?.key;
						if (!k) return;
						recallModeRef.current = mode;
						call("cancel_queued_message", { key: k, uuid }).catch((e) =>
							showToast(tCurrent("app.recallFail", { err: String(e) })),
						);
					}}
					queue={queue[view?.key ?? ""] ?? []}
					onQueueRemove={(i) => {
						const k = view?.key;
						if (!k) return;
						setQueue((q) => {
							const bucket = q[k] ?? [];
							return { ...q, [k]: bucket.filter((_, x) => x !== i) };
						});
					}}
					onQueueSendAll={() => void sendQueued()}
					permMode={permMode}
					onPermMode={setPermMode}
					sendMode={sendMode}
					onSend={send}
					onStop={stop}
					onRespondPerm={respondPerm}
					onRespondAsk={respondAsk}
					onBackToList={() => setView(null)}
					delegated={view ? (delegatedSessions[view.sessionId ?? view.key] ?? null) : null}
					devices={onlineDevices}
					onExecutionChange={(execution) => setView(v => v ? { ...v, execution } : v)}
					onDeviceChange={device => setView(v => v ? withDevice(v, device) : v)}
					onDelegate={(deviceId) => {
						const sid = view?.sessionId ?? view?.key;
						if (sid) delegate(sid, deviceId);
					}}
					onRecall={() => {
						const sid = view?.sessionId ?? view?.key;
						if (sid) recall(sid);
					}}
				/>
					</>
				)}
				{showDigest && (
					<DigestView
						onBack={() => setShowDigest(false)}
						onSelectSession={selectSession}
						onArchive={archive}
					/>
				)}
				{remoteMode && connDown && (
					<div className="fixed left-1/2 top-3 z-60 flex -translate-x-1/2 items-center gap-2 rounded-full bg-destructive px-4 py-1.5 text-xs font-medium text-destructive-foreground shadow-lg">
						<button
							type="button"
							// 可点兜底出口：断连横幅平时只显示（自愈泵在后台换地址重连），
							// 长时间救不回来时点开预填好的连接弹窗重试——不清配置，
							// token／host 都在，通常直接点「连接」即恢复
							onClick={() => setShowRemoteSetup(true)}
						>
							{tCurrent("app.remoteDisconnected")}
						</button>
						<span className="opacity-40">|</span>
						{/* Mac 不可达时的正路：不经 Mac 直连云端 Agent 干活（外出工作台） */}
						<button type="button" className="underline underline-offset-2" onClick={() => setShowCloudDirect(true)}>
							{tCurrent("sidebar.cloudDirectDesc")}
						</button>
					</div>
				)}
				<RemoteSetup open={showRemoteSetup} onClose={() => setShowRemoteSetup(false)} />
				<RecallDialog
					open={showRecall}
					onClose={() => setShowRecall(false)}
					onDone={refreshAll}
					onToast={showToast}
				/>
				<RemoteWorkPanel
					open={showCloudDirect}
					onClose={() => setShowCloudDirect(false)}
					onToast={showToast}
				/>
				<SyncDialog open={showSync} onClose={() => setShowSync(false)} onToast={showToast} />
				{/* 应用内更新（移动端自动弹）：不打断操作中的模态——任一弹窗开着
				    先压住，关掉后 updOpen 仍在即接替弹出（弹窗单显，collector 同款
				    互斥；灰框报障 collector_5cdfa012 的成对修复之一） */}
				{updOpen &&
					!showPicker &&
					!showImport &&
					!showPalette &&
					!showNewProj &&
					!showRecall &&
					!showCloudDirect &&
					!showRemoteSetup && <MobileUpdateDialog onClose={() => setUpdOpen(false)} />}
				{toast && (
					<div className="pointer-events-none fixed bottom-6 left-1/2 z-60 max-w-[calc(100vw-2rem)] -translate-x-1/2 truncate rounded-full bg-foreground px-4 py-2 text-xs font-medium text-background shadow-lg">
						{toast}
					</div>
				)}
				{/* 完成提醒（watch 命中时 useWatchNotice 推入；点跳转切会话） */}
				<CompletionNotice
					notices={watchNotices}
					onJump={(n) => n.meta && selectSession(n.meta)}
					onDismiss={dismissWatchNotice}
				/>
			</div>
		</TooltipProvider>
	);
}
