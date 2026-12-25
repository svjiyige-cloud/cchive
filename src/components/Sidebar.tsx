import {
	ChevronsDownUp,
	ChevronsUpDown,
	Cloud,
	CloudDownload,
	CloudUpload,
	FolderOpen,
	FolderPlus,
	ListChecks,
	Moon,
	Plus,
	ScanSearch,
	Search,
	Sun,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ARCHIVED_KEY, ArchivedSection } from "@/components/ArchivedSection";
import { DigestEntryButton } from "@/components/DigestView";
import SessionContextMenu, { type CtxMenu } from "@/components/SessionContextMenu";
import { deviceMapOf } from "@/components/sessionDevice";
import { AggregateDock, selectableCwdsOf } from "@/components/SelectBar";
import { GroupList } from "@/components/SideGroupItem";
import SidebarMoreMenu, { type SidebarAction } from "@/components/SidebarMoreMenu";
import SidebarRecentActive from "@/components/SidebarRecentActive";
import SidebarSearch from "@/components/SidebarSearch";
import { useGroupCollapse } from "@/hooks/useGroupCollapse";
import { useSidebarSearch } from "@/hooks/useSidebarSearch";
import { dragRegionProps, ipcMode, ipcRuntime } from "@/lib/ipc";
import { useT } from "@/i18n";
import { isWindows } from "@/lib/platform";
import { SettingsDialog } from "@/components/SettingsDialog";
import DispatchLogDialog from "@/components/DispatchLogDialog";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { DelegatedInfo, SendMode, SessionMeta } from "@/lib/types";

/** 组内设备子分组（Rust grouping::DeviceGroup 同构）：本机恒在前 */
export interface DeviceGroup {
	device: string;
	local: boolean;
	sessions: SessionMeta[];
}

/** 父级折叠的子目录条目（Rust SideChild 同构；blindtest 场景） */
export interface SideChild {
	cwd: string;
	/** 成员来源："dir" 订阅组 / "import" 导入组（旧缓存缺省按 dir） */
	kind?: "dir" | "import";
	sessions: SessionMeta[];
	last_active: number;
}

export interface SideGroup {
	cwd: string;
	kind: "dir" | "import" | "smart";
	/** 平铺全集：搜索过滤／活跃筛选／归档拆分与各内部消费方都吃这个口径 */
	sessions: SessionMeta[];
	/** 多设备组才有（>1）：异机同步会话按设备二级分组，可折叠 */
	devices?: DeviceGroup[];
	/** 父级折叠组才有：子目录条目，操作在子条目头行 */
	children?: SideChild[];
}

interface SidebarProps {
	groups: SideGroup[];
	width: number | string;
	onResize: (w: number) => void;
	/** 隐藏（display:none）而非卸载：宽屏收起态／窄屏看会话让位列表都用它。
	 *  组件保持挂载——筛选态（只看运行中/只看外部/搜索词/隐藏系统会话等
	 *  useSidebarSearch 全套 state）收起再展开原样保留（2026-12-13 用户
	 *  实锺「收起再打开筛选态丢了」；此前条件渲染卸载重挂即全丢） */
	hidden?: boolean;
	/** 窄屏（手机单栏）：占满全宽，隐藏拖拽手柄 */
	fill?: boolean;
	activeKey: string | null;
	runningKeys: Set<string>;
	onAddDir: () => void;
	/** 新建项目（描述 → AI 命名 → 建目录开会话）——桌面专属，远程端入口隐藏 */
	onNewProject: () => void;
	/** 全局搜索（⌘K 同款浮层）：移动端无键盘，三点菜单承载入口 */
	onGlobalSearch: () => void;
	onNewSession: (cwd: string) => void;
	onEditDir: (cwd: string) => void;
	onRemoveDir: (cwd: string) => void;
	/** 「按目录显示」：把当前目录（增量）加进其父目录的视图（组头菜单） */
	onDirViewAdd: (cwd: string) => void;
	/** 解散父目录的目录视图 */
	onDirViewDisband: (parent: string) => void;
	/** 「把同级目录聚合到父目录」快捷项（未订阅同级自动订阅） */
	onAggregateSiblings: (cwd: string) => void;
	/** 聚合目录组到自定义目录（多选底栏入口；同名＝并入成员目录） */
	onSmartCreate: (name: string, dirs: string[]) => void;
	/** 解散自定义目录 */
	onSmartDisband: (name: string) => void;
	/** 从自定义目录移出成员目录（smart 子条目 hover 入口） */
	onSmartRemove: (name: string, dir: string) => void;
	onImport: () => void;
	/** 打开会话总结速览（digest 阅读视图） */
	onOpenDigest: () => void;
	onRemoveImport: (id: string) => void;
	onRemoveImportGroup: (cwd: string) => void;
	onSelect: (m: { id: string; file: string; cwd: string; title: string }) => void;
	onToast: (t: string) => void;
	onTrashSession: (file: string, id: string) => void;
	onRestartSession: (id: string, cwd: string) => void;
	archivedSessions: SessionMeta[];
	onArchive: (id: string) => void;
	onUnarchive: (id: string) => void;
	/** 委托标记（会话行徽标＋菜单形态切换） */
	delegatedSessions: Record<string, DelegatedInfo>;
	/** 在线设备（委托目标菜单）；打开菜单时由父层惰性刷新 */
	onlineDevices: { id: string; name: string }[];
	/** 完成提醒集合（会话行/组头菜单徽标态；toggle 走协议层 set_watch） */
	watchSessions: Set<string>;
	watchDirs: Set<string>;
	onToggleWatch: (kind: "session" | "dir", value: string, on: boolean) => void;
	onCtxMenuOpen?: () => void;
	/** 打开批量回拉对话框（SidebarMoreMenu 入口） */
	onRecallCloud: () => void;
	/** 打开外出工作台（云端直连，不经 Mac） */
	onCloudDirect: () => void;
	/** 打开项目同步对话框（本机代码 → 云端设备） */
	onSyncCloud: () => void;
	delegate: (id: string, deviceId: string) => void;
	recall: (id: string) => void;
	/** 一键清除归档：keep = 清标记回侧栏；delete = 记录移回收站 */
	onClearArchive: (mode: "keep" | "delete") => void;
	theme: "light" | "dark";
	onTheme: (t: "light" | "dark") => void;
	sendMode: SendMode;
	onSendMode: (m: SendMode) => void;
}

export default function Sidebar({
	groups,
	width,
	onResize,
	hidden: sidebarHidden,
	fill,
	activeKey,
	runningKeys,
	onAddDir,
	onNewProject,
	onGlobalSearch,
	onNewSession,
	onEditDir,
	onRemoveDir,
	onDirViewAdd,
	onDirViewDisband,
	onAggregateSiblings,
	onSmartCreate,
	onSmartDisband,
	onSmartRemove,
	onImport,
	onOpenDigest,
	onRemoveImport,
	onRemoveImportGroup,
	onSelect,
	onToast,
	onTrashSession,
	onRestartSession,
	archivedSessions,
	onArchive,
	onUnarchive,
	delegatedSessions,
	onlineDevices,
	watchSessions,
	watchDirs,
	onToggleWatch,
	onCtxMenuOpen,
	onRecallCloud,
	onCloudDirect,
	onSyncCloud,
	delegate,
	recall,
	onClearArchive,
	theme,
	onTheme,
	sendMode,
	onSendMode,
}: SidebarProps) {
	const { t } = useT();
	const [ctx, setCtx] = useState<CtxMenu | null>(null);
	// 远程客户端（手机）：新建项目／退订是桌面本地能力（远程 op 未开放），
	// 入口隐藏；编辑勾选走 save_dir（已开放）保留
	const remote = ipcMode() === "remote";
	// 会话搜索：过滤/防抖/键盘导航全套在 useSidebarSearch（命中组默认展开，
	// 过滤态组头也可折叠——折叠双集合在 useGroupCollapse；活跃筛选伴生显示
	// 最近 24h 内活跃但已停止的会话（不限数量），默认展开在
	// SidebarRecentActive）
	const {
		query,
		setQuery,
		activeOnly,
		setActiveOnly,
		externalOnly,
		setExternalOnly,
		k,
		shownGroups,
		shownArchived,
		recentActive,
		hideRouter,
		toggleHideRouter,
		hiddenRouterCount,
		selId,
		hitKey,
	} = useSidebarSearch(groups, archivedSessions, runningKeys, onSelect);
	// 角标与列表同口径：只数侧栏（分组∪归档）里有的活跃——外部未订阅目录的
	// cc 写入（watcher 全量点亮）不虚增数字，角标数＝点开筛选能看到的数
	const runningCount = useMemo(() => {
		if (!runningKeys.size) return 0;
		let n = 0;
		for (const g of groups) for (const s of g.sessions) if (runningKeys.has(s.id)) n++;
		for (const s of archivedSessions) if (runningKeys.has(s.id)) n++;
		return n;
	}, [groups, archivedSessions, runningKeys]);
	// 会话 id → 设备归属：最近活跃伴生区行首设备图标用（分组区的判定在 SideGroupItem 内）
	const deviceMap = useMemo(() => deviceMapOf(groups), [groups]);
	// 组折叠：常态／过滤态双集合——进过滤态命中组默认展开，组头照样可点折
	const filtering = !!(k || activeOnly || externalOnly);
	const { active: collapsed, toggle, ensureOpen, collapseAll, expandAll } =
		useGroupCollapse(filtering, groups, activeKey);
	// WKWebView :hover 粘滞 bug 的规避：显隐全部指针事件驱动
	const [hoverSes, setHoverSes] = useState<string | null>(null);
	// 多选态（聚合**目录组**到自定义目录）：勾选的是目录 cwd；搜索过滤态
	// 照样可选（搜完即聚合，同一个工作流）。可选集与底栏接线在 SelectBar 套件
	const [selMode, setSelMode] = useState(false);
	const [selIds, setSelIds] = useState<Set<string>>(new Set());
	const [selName, setSelName] = useState("");
	const selectableCwds = useMemo(() => selectableCwdsOf(shownGroups, k), [shownGroups, k]);
	const exitSel = () => {
		setSelMode(false);
		setSelIds(new Set());
	};
	const dragRef = useRef<{ x: number; w: number } | null>(null);

	// 右键菜单：点击外部 / Escape 关闭
	useEffect(() => {
		if (!ctx) return;
		const close = () => setCtx(null);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setCtx(null);
		};
		window.addEventListener("pointerdown", close);
		window.addEventListener("blur", close);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("pointerdown", close);
			window.removeEventListener("blur", close);
			window.removeEventListener("keydown", onKey);
		};
	}, [ctx]);

	// 三点菜单（列表级批量操作）：折叠态是纯前端 Set，直接批量设值
	// （含归档区；批量折叠按形态路由，过滤态里也即时生效）。
	// 后续新增动作往 moreActions 添项即可
	const moreActions: SidebarAction[] = [
		{ id: "collapse-all", icon: ChevronsDownUp, label: t("sidebar.collapseAll"), onSelect: collapseAll },
		{ id: "expand-all", icon: ChevronsUpDown, label: t("sidebar.expandAll"), onSelect: expandAll },
		// 多选会话（聚合到自定义目录）：搜索态＝聚合搜索结果，常态＝聚合任意勾选
		{
			id: "multi-select",
			icon: ListChecks,
			label: t("sidebar.multiSelect"),
			onSelect: () => {
				setSelName("");
				setSelMode(true);
			},
		},
		// 全局搜索入口：⌘K 在移动端无键盘不可达，菜单项补位（桌面同享）
		{ id: "global-search", icon: Search, label: t("sidebar.globalSearch"), onSelect: onGlobalSearch },
		{ id: "recall-cloud", icon: CloudDownload, label: t("sidebar.recallCloud"), onSelect: onRecallCloud },
		// 外出工作台：不经 Mac 直连服务器工作（Mac 与服务器平级；Mac 失联也可用）
		{ id: "cloud-direct", icon: Cloud, label: t("sidebar.cloudDirect"), desc: t("sidebar.cloudDirectDesc"), onSelect: onCloudDirect },
		// 项目代码同步（用户手动推送：状态面勾选项目 → tar 快照/GitHub 拉取）
		{ id: "sync-cloud", icon: CloudUpload, label: t("sidebar.syncCloud"), desc: t("sidebar.syncCloudDesc"), onSelect: onSyncCloud },
		{ id: "add-dir", icon: FolderPlus, label: t("sidebar.addDir"), onSelect: onAddDir },
		{ id: "import", icon: ScanSearch, label: t("sidebar.importSession"), onSelect: onImport },
	];

	// ── 打开会话时侧栏定位到可视区 ──
	// 任意入口（⌘K／总结速览／托盘横幅／侧栏点击）都汇到 App 的
	// selectSession → activeKey；归档恢复不开会话（activeKey 不动），单独设定位目标
	const listRef = useRef<HTMLDivElement>(null);
	const [revealId, setRevealId] = useState<string | null>(null);
	useEffect(() => {
		if (activeKey) setRevealId(activeKey);
	}, [activeKey]);
	const handleUnarchive = (id: string) => {
		setRevealId(id);
		onUnarchive(id);
	};
	// 定位：目标组折叠先展开（按形态路由），重渲染后本 effect 再跑完成滚动；
	// refreshAll 异步回填前 groups 里还没有目标 → 挂起等下次 groups 变化；
	// 归档中的目标已在归档区可见（不在滚动区），直接清掉。
	// 侧栏是普通 DOM 列表（非虚拟化），会话行已标 data-ses-id；
	// 目标完全可见时不动（点击打开不打扰），否则锚到视口 30%——
	// 居中偏上，目标周围都有上下文可读
	useLayoutEffect(() => {
		if (!revealId) return;
		if (archivedSessions.some((s) => s.id === revealId)) {
			setRevealId(null);
			return;
		}
		const g = groups.find((x) => x.sessions.some((s) => s.id === revealId));
		if (!g) return;
		const key = g.cwd + g.kind;
		if (collapsed.has(key)) {
			ensureOpen(key);
			return;
		}
		// 完全可见不动；否则锚定视口 30%（居中偏上）。列表前段钳到顶格
		const c = listRef.current;
		const el = c?.querySelector(`[data-ses-id="${CSS.escape(revealId)}"]`);
		if (c && el) {
			const r = el.getBoundingClientRect();
			const cr = c.getBoundingClientRect();
			if (r.top < cr.top || r.bottom > cr.bottom) {
				c.scrollTop = Math.max(0, r.top - cr.top + c.scrollTop - c.clientHeight * 0.3);
			}
		}
		setRevealId(null);
	}, [revealId, groups, archivedSessions, collapsed, ensureOpen]);

	// 键盘导航高亮落在已折叠组／归档区：替它展开让高亮可见（仍可再折回）
	useEffect(() => {
		if (!selId) return;
		const hit = shownGroups.find((x) => x.sessions.some((s) => s.id === selId));
		const key = hit ? hit.cwd + hit.kind : shownArchived.some((s) => s.id === selId) ? ARCHIVED_KEY : null;
		if (key && collapsed.has(key)) ensureOpen(key);
	}, [selId, shownGroups, shownArchived, collapsed, ensureOpen]);

	const startDrag = (e: React.PointerEvent) => {
		e.preventDefault();
		dragRef.current = { x: e.clientX, w: typeof width === "number" ? width : 320 };
		const move = (ev: PointerEvent) => {
			const d = dragRef.current;
			if (!d) return;
			onResize(Math.min(440, Math.max(200, d.w + ev.clientX - d.x)));
		};
		const up = () => {
			dragRef.current = null;
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	};

	return (
		<aside
			className={
				"relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar select-none" +
				(sidebarHidden ? " hidden" : "")
			}
			// 110% 档基准字号：列表区文本以 em 相对该值（12.5px × 1.1）
			style={{ width: fill ? "100%" : width, fontSize: "13.75px" }}
		>
			{/* 顶部（桌面态多留 36px：红绿灯浮在内容上，别压 logo）。拖窗口／
			    双击＝最大化/还原交给 Tauri 内置 drag region：属性只对直接挂的
			    元素生效、不继承子树（官方文档「will only work on the element
			    to which it is directly applied」），非交互子元素（logo／标题／
			    徽标）逐个铺 dragRegionProps()，button 等可点元素天然不挂、各只
			    触发一次——曾用 onDoubleClick 显式接手是误判（内置脚本本就处理
			    双击），已删（2026-10-21）；「deep」值不被任何版本识别（声称
			    子树全算拖拽区是误判），一并废弃改逐元素铺（2026-10-22） */}
			<div
				className={"flex items-center gap-2 px-3 pt-3 pb-2 " + (ipcRuntime() === "desktop" && "pt-9")}
				{...dragRegionProps()}
			>
				<div className="flex items-center gap-2" {...dragRegionProps()}>
					<img
						src="/logo.png"
						alt="CCHive"
						className="size-6 rounded-[7px] shadow-[0_1px_4px_rgba(0,0,0,0.18)]"
						draggable={false}
						{...dragRegionProps()}
					/>
					<span className="text-sm font-semibold tracking-tight" {...dragRegionProps()}>
						CCHive
					</span>
					{/* dev 实例标识（编译期常量，生产构建整段树摇掉）：与生产
					    窗口并存时一眼可辨，另有窗口标题「CCHive Dev」双保险 */}
					{import.meta.env.DEV && (
						<span
							className="rounded bg-amber-500/15 px-1 py-px font-mono text-[9.5px] font-medium tracking-wide text-amber-600 dark:text-amber-400"
							{...dragRegionProps()}
						>
							DEV
						</span>
					)}
				</div>
				<div className="ml-auto flex items-center gap-0.5" {...dragRegionProps()}>
					{/* 新建项目（AI 命名＋建目录）是桌面本地能力：远程端隐藏入口 */}
					{!remote && (
						<Tooltip>
							<TooltipTrigger
								render={(props) => (
									<Button {...props} variant="ghost" size="icon-sm" onClick={onNewProject}>
										<Plus className="size-4" />
									</Button>
								)}
							/>
							<TooltipContent>
								{t("sidebar.newProject", {
									newprojKey: isWindows ? "Ctrl+Shift+N" : "⌘⇧N",
								})}
							</TooltipContent>
						</Tooltip>
					)}
					<DigestEntryButton onOpen={onOpenDigest} />
					<Tooltip>
						<TooltipTrigger
							render={(props) => (
								<Button
									{...props}
									variant="ghost"
									size="icon-sm"
									onClick={() => onTheme(theme === "dark" ? "light" : "dark")}
								>
									{theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
								</Button>
							)}
						/>
						<TooltipContent>{t("sidebar.toggleTheme")}</TooltipContent>
					</Tooltip>
					<DispatchLogDialog />
					{/* 设置：弹窗承载（内容量已超菜单） */}
					<SettingsDialog sendMode={sendMode} onSendMode={onSendMode} onToast={onToast} />
				</div>
			</div>

			{/* 搜索 + 活跃过滤（完全没有会话时没东西可搜，不出现） */}
			{(groups.length > 0 || archivedSessions.length > 0) && (
				<SidebarSearch
					query={query}
					onQuery={setQuery}
					activeOnly={activeOnly}
					onActiveOnly={(next) => {
						setActiveOnly(next);
						// 筛选形态切换后定位回当前会话：取消筛选时全量列表很长，
						// 当前会话可能滚出视野（开启时活跃列表也可能长）——统一
						// 揭示，nearest 不动已可见的行。右侧没开会话则无事发生
						if (activeKey) setRevealId(activeKey);
					}}
					externalOnly={externalOnly}
					onExternalOnly={(next) => {
						setExternalOnly(next);
						// 与活跃筛选同款：切换后定位回当前会话
						if (activeKey) setRevealId(activeKey);
					}}
					onHitKey={hitKey}
					runningCount={runningCount}
					total={groups.reduce((a, g) => a + g.sessions.length, 0) + archivedSessions.length}
					trailing={<SidebarMoreMenu actions={moreActions} />}
				/>
			)}

			{/* 列表 */}
			<div ref={listRef} className="flex-1 overflow-y-auto px-2 pb-4">
				{(k || activeOnly || externalOnly) && shownGroups.length === 0 &&
					(recentActive.length === 0 && shownArchived.length === 0 ? (
						<p className="px-4 py-10 text-center text-[0.98em] text-muted-foreground">
							{k ? t("sidebar.noMatch") : t("sidebar.noSessions")}
						</p>
					) : (
						// 主区空但伴生区有命中：指路说明——开着活跃筛选搜词时命中全在
						// 「最近活跃（已停止）」区（常被折叠），主区一片空白毫无提示会被
						// 当成坏了；词只命中归档区同款误导（2026-11-02 用户反馈）
						<p className="px-4 pt-6 pb-3 text-center text-[0.98em] text-muted-foreground">
							{recentActive.length > 0
								? t("sidebar.noMatchRecentBelow", { n: recentActive.length })
								: t("sidebar.noMatchArchivedBelow", { n: shownArchived.length })}
						</p>
					))}
				{!k && groups.length === 0 && (
					<div className="flex h-full flex-col items-center justify-center gap-3 px-5 pb-32 text-center">
						<span className="flex size-11 items-center justify-center rounded-2xl bg-sidebar-accent text-muted-foreground">
							<FolderOpen className="size-[1.35em]" />
						</span>
						<div className="space-y-1">
							<p className="text-[1.04em] font-medium">{t("sidebar.emptyTitle")}</p>
							<p className="text-[0.96em] leading-relaxed text-muted-foreground">
								{remote ? (
									t("sidebar.emptyRemote")
								) : (
									<>
										{t("sidebar.emptyLocalLead")} <Plus className="inline size-[0.85em]" />{" "}
										{t("sidebar.emptyLocalNew")}{" "}
										<FolderPlus className="inline size-[0.85em]" /> {t("sidebar.emptyLocalSub")}
									</>
								)}
							</p>
						</div>
						<Button size="sm" variant="outline" onClick={onAddDir}>
							<Plus className="size-[0.95em]" data-icon="inline-start" />
							{t("sidebar.subscribeDir")}
						</Button>
					</div>
				)}

				<GroupList
					groups={shownGroups}
					collapsed={collapsed}
					onGroupToggle={toggle}
					setSelIds={setSelIds}
					k={k}
					activeOnly={activeOnly}
					remote={remote}
					selMode={selMode}
					selIds={selIds}
					onDirViewAdd={onDirViewAdd}
					onDirViewDisband={onDirViewDisband}
					onAggregateSiblings={onAggregateSiblings}
					onSmartDisband={onSmartDisband}
					onSmartRemove={onSmartRemove}
					revealId={revealId}
					activeKey={activeKey}
					runningKeys={runningKeys}
					hoverSes={hoverSes}
					setHoverSes={setHoverSes}
					selId={selId}
					delegatedSessions={delegatedSessions}
					onSelect={onSelect}
					onCtxMenuOpen={onCtxMenuOpen}
					setCtx={setCtx}
					onArchive={onArchive}
					watchSessions={watchSessions}
					watchDirs={watchDirs}
					onToggleWatch={onToggleWatch}
					onNewSession={onNewSession}
					onEditDir={onEditDir}
					onRemoveDir={onRemoveDir}
					onRemoveImportGroup={onRemoveImportGroup}
				/>

				{/* 活跃筛选伴生区：最近活跃但已停止（搜索态＝全部非运行命中），
				    按项目分组展示（放得下自动展开，否则折叠成标题行） */}
				<SidebarRecentActive
					sessions={recentActive}
					searching={!!k}
					hideRouter={hideRouter}
					onToggleHideRouter={toggleHideRouter}
					hiddenRouterCount={hiddenRouterCount}
					deviceMap={deviceMap}
					activeKey={activeKey}
					runningKeys={runningKeys}
					hoverSes={hoverSes}
					setHoverSes={setHoverSes}
					selId={selId}
					delegatedSessions={delegatedSessions}
					watchSessions={watchSessions}
					watchDirs={watchDirs}
					onToggleWatch={onToggleWatch}
					onSelect={onSelect}
					onCtxMenuOpen={onCtxMenuOpen}
					setCtx={setCtx}
					onArchive={onArchive}
				/>

				{/* 聚合坞：搜索态入口（零跳转搜完即聚合）＋多选态底栏 */}
				<AggregateDock
					k={k}
					initialName={query}
					cwds={selectableCwds}
					selMode={selMode}
					selIds={selIds}
					setSelIds={setSelIds}
					name={selName}
					onName={setSelName}
					enterSel={(preset) => {
						setSelIds(preset ?? new Set());
						setSelName("");
						setSelMode(true);
					}}
					onAggregate={(name, dirs) => {
						onSmartCreate(name, dirs);
						exitSel();
					}}
					onCancel={exitSel}
				/>
			</div>

			{/* 已归档：记录保留，仅侧栏隐藏；可查看 / 恢复（参与搜索过滤；过滤态默认展开，可折回） */}
			<ArchivedSection
				shown={shownArchived}
				total={archivedSessions.length}
				open={!collapsed.has(ARCHIVED_KEY)}
				selId={selId}
				onToggle={() => toggle(ARCHIVED_KEY)}
				onClear={onClearArchive}
				onUnarchive={handleUnarchive}
				onSelect={onSelect}
			/>

			{/* 拖拽调宽（窄屏单栏时无意义，隐藏） */}
			<div
				onPointerDown={startDrag}
				className="absolute top-0 -right-1 h-full w-2 cursor-col-resize hover:bg-ring/20"
				style={{ display: fill ? "none" : undefined }}
			/>

			{/* 右键菜单（移动端＝长按）：归档在触摸端无 hover 按钮可点，菜单是唯一入口 */}
			{ctx && (
				<SessionContextMenu
					ctx={ctx}
					onClose={() => setCtx(null)}
					onToast={onToast}
					onArchive={onArchive}
					onRemoveImport={onRemoveImport}
					onRestartSession={onRestartSession}
					onTrashSession={onTrashSession}
					devices={onlineDevices}
					delegated={delegatedSessions[ctx.s.id] ?? null}
					watched={watchSessions.has(ctx.s.id)}
					onToggleWatch={onToggleWatch}
					onDelegate={delegate}
					onRecall={recall}
				/>
			)}
		</aside>
	);
}
