/**
 * 侧栏分组条目（从 Sidebar 拆出）：组头（折叠／计数／hover 操作／「按
 * 目录显示」菜单）＋组体。组体形态：
 * - 平铺（默认；搜索／活跃过滤态强制——过滤口径在平铺 sessions，嵌套
 *   字段不做二次过滤）
 * - 子目录条目（物理目录视图与自定义目录 smart 组共用形态）：父组只列
 *   子目录，点开子目录才列其会话（0..n 条，不设单会话假设）
 * - 设备子分组（异机同步会话——本机恒在前，本机默认展开、异机默认折叠）
 * 多选态（聚合目录组到自定义目录）：选的单位是**目录组**——普通组头与
 * 目录视图子目录头变勾选行；smart／import 组不可选。
 */
import {
	Bell,
	Boxes,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	FolderOpen,
	Layers,
	Minus,
	MoreVertical,
	Pencil,
	Plus,
	X,
} from "lucide-react";
import {
	useEffect,
	useLayoutEffect,
	useState,
	type Dispatch,
	type SetStateAction,
} from "react";
import { type CtxMenu } from "@/components/SessionContextMenu";
// munge／deviceName（Rust munge_cwd／device_label 的前端镜像）抽出共用，见 sessionDevice.ts
import DirViewMenu from "@/components/DirViewMenu";
import SessionRow from "@/components/SessionRow";
import { ROUTE_JUDGE_CWD, deviceName, isLocalCwd } from "@/components/sessionDevice";
import { cn } from "@/lib/utils";
import type { DelegatedInfo, SessionMeta } from "@/lib/types";
import type { DeviceGroup, SideChild, SideGroup } from "@/components/Sidebar";

interface Props {
	g: SideGroup;
	/** 组本体开合（子目录／设备段各自有独立的下一级开合） */
	open: boolean;
	onToggle: () => void;
	/** 搜索／活跃过滤：强制平铺渲染 */
	flat: boolean;
	/** 搜索关键词（非空＝搜索态：判定组不做历史折叠，全部平铺便于检索） */
	k: string;
	/** 只看活跃：组头只留＋（临时浏览视图，编辑勾选上下文不对） */
	activeOnly: boolean;
	/** 远程客户端（手机）：退订类入口隐藏 */
	remote: boolean;
	/** 多选态（聚合目录组）：目录组头变勾选行 */
	selMode: boolean;
	/** 已选目录 cwd 集合 */
	selIds: ReadonlySet<string>;
	onSelToggle: (cwd: string) => void;
	/** 「按目录显示」：把当前目录（增量）加进其父目录的视图 */
	onDirViewAdd: (cwd: string) => void;
	/** 解散父目录的目录视图 */
	onDirViewDisband: (parent: string) => void;
	/** 「把同级目录聚合到父目录」快捷项（未订阅同级自动订阅） */
	onAggregateSiblings: (cwd: string) => void;
	/** 解散自定义目录（smart 组专用） */
	onSmartDisband: (name: string) => void;
	/** 从自定义目录移出成员目录（smart 子条目 hover 入口） */
	onSmartRemove: (name: string, dir: string) => void;
	/** 打开会话时侧栏定位目标（含子目录／设备段自动展开） */
	revealId: string | null;
	activeKey: string | null;
	runningKeys: ReadonlySet<string>;
	hoverSes: string | null;
	setHoverSes: Dispatch<SetStateAction<string | null>>;
	selId: string | null;
	delegatedSessions: Record<string, DelegatedInfo>;
	/** 完成提醒（会话级集合＋目录级集合＋协议层 toggle）：会话行铃铛徽标
	 *  与组头 ⋮ 菜单的「完成时提醒」入口 */
	watchSessions: ReadonlySet<string>;
	watchDirs: ReadonlySet<string>;
	onToggleWatch: (kind: "session" | "dir", value: string, on: boolean) => void;
	onSelect: (m: { id: string; file: string; cwd: string; title: string }) => void;
	onCtxMenuOpen?: () => void;
	setCtx: Dispatch<SetStateAction<CtxMenu | null>>;
	onArchive: (id: string) => void;
	onNewSession: (cwd: string) => void;
	onEditDir: (cwd: string) => void;
	onRemoveDir: (cwd: string) => void;
	onRemoveImportGroup: (cwd: string) => void;
}

/** 头行 hover 操作组（＋／编辑／退订）：显隐指针驱动（WKWebView :hover 粘滞规避）。
 *  onMemberRemove 有值时（smart 子条目）加「移出目录」按钮 */
function HeaderActions({
	cwd,
	kind,
	show,
	activeOnly,
	remote,
	onNewSession,
	onEditDir,
	onRemoveDir,
	onRemoveImportGroup,
	onSmartDisband,
	onMemberRemove,
}: {
	cwd: string;
	kind: "dir" | "import" | "smart";
	show: boolean;
	activeOnly: boolean;
	remote: boolean;
	onNewSession: (cwd: string) => void;
	onEditDir: (cwd: string) => void;
	onRemoveDir: (cwd: string) => void;
	onRemoveImportGroup: (cwd: string) => void;
	/** smart 组头才传（解散）；smart 子条目只留成员移出，不传 */
	onSmartDisband?: (name: string) => void;
	onMemberRemove?: (cwd: string) => void;
}) {
	return (
		<div
			className={cn(
				"flex shrink-0 items-center transition-opacity",
				show ? "opacity-100" : "opacity-0",
				"touch-keep",
			)}
		>
			{kind !== "smart" && (
				<button
					type="button"
					title="新建会话（发送首条消息后启动）"
					onClick={() => onNewSession(cwd)}
					className="rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
				>
					<Plus className="size-[0.95em]" />
				</button>
			)}
			{kind !== "smart" && !activeOnly && (
				<>
					<button
						type="button"
						title="编辑勾选"
						onClick={() => onEditDir(cwd)}
						className="rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
					>
						<Pencil className="size-[0.85em]" />
					</button>
					{/* 退订／移除分组（remove_dir_sub 等）远程未开放且失败是
					    静默的——远程端不渲染，防点了没反应 */}
					{!remote && (
						<button
							type="button"
							title={kind === "dir" ? "取消订阅" : "移除该导入分组"}
							onClick={() =>
								kind === "dir" ? onRemoveDir(cwd) : onRemoveImportGroup(cwd)
							}
							className="rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
						>
							<X className="size-[0.95em]" />
						</button>
					)}
				</>
			)}
			{kind === "smart" && onSmartDisband && (
				<>
					{onMemberRemove && (
						<button
							type="button"
							title="移出该自定义目录（订阅不动）"
							onClick={() => onMemberRemove(cwd)}
							className="rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
						>
							<Minus className="size-[0.95em]" />
						</button>
					)}
					<button
						type="button"
						title="解散自定义目录（成员回原位）"
						onClick={() => onSmartDisband(cwd)}
						className="rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-destructive"
					>
						<X className="size-[0.95em]" />
					</button>
				</>
			)}
		</div>
	);
}

/** 目录通用折叠的保底直显数：折叠态至少显示这么多条（不足时从旧会话按
 *  最近活跃补足）——组里当天没会话也不至于一条不显只剩折叠按钮 */
const FOLD_PREVIEW = 5;

/** 多选态勾选框 */
function Check({ on }: { on: boolean }) {
	return (
		<span
			className={cn(
				"flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors",
				on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background",
			)}
		>
			{on && (
				<svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth="3">
					<path d="M20 6 9 17l-5-5" />
				</svg>
			)}
		</span>
	);
}

export default function SideGroupItem({
	g,
	open,
	onToggle,
	flat,
	k,
	activeOnly,
	remote,
	selMode,
	selIds,
	onSelToggle,
	onDirViewAdd,
	onDirViewDisband,
	onAggregateSiblings,
	onSmartDisband,
	onSmartRemove,
	revealId,
	activeKey,
	runningKeys,
	hoverSes,
	setHoverSes,
	selId,
	delegatedSessions,
	watchSessions,
	watchDirs,
	onToggleWatch,
	onSelect,
	onCtxMenuOpen,
	setCtx,
	onArchive,
	onNewSession,
	onEditDir,
	onRemoveDir,
	onRemoveImportGroup,
}: Props) {
	// 头行操作显隐按头行分开跟踪（组头与各子条目互不串扰）
	const [hoverKey, setHoverKey] = useState<string | null>(null);
	// 设备段开合：缺省本机展开、异机折叠；子目录开合：缺省收起，点开列会话
	const [devOpen, setDevOpen] = useState<Record<string, boolean>>({});
	// 多设备默认混排（行首图标区分），可切按设备二级分组（每组本地态）
	const [devGroup, setDevGroup] = useState(false);
	const [childOpen, setChildOpen] = useState<Record<string, boolean>>({});
	// 路由判定组的历史折叠（默认收起）：活跃判定会话直接列，历史一次性
	// 判定会话归入「历史判定」档案区，点开才渲染
	const [judgeHistOpen, setJudgeHistOpen] = useState(false);
	// 目录通用折叠（>5 条时收起超 24h 旧会话）的展开态：key＝组 cwd／
	// 子目录 cwd／组 cwd+设备名——每渲染位独立记忆
	const [staleOpen, setStaleOpen] = useState<Record<string, boolean>>({});
	// 组头「目录显示选项」菜单
	const [menuOpen, setMenuOpen] = useState(false);
	useEffect(() => {
		if (!menuOpen) return;
		const close = () => setMenuOpen(false);
		window.addEventListener("pointerdown", close);
		return () => window.removeEventListener("pointerdown", close);
	}, [menuOpen]);

	const children: SideChild[] = g.children ?? [];
	const devices: DeviceGroup[] = g.devices ?? [];
	const folded = children.length > 0;
	const multiDevice = devices.length > 1;
	const isSmart = g.kind === "smart";
	// 目录级完成提醒已挂（组头铃铛常驻 + ⋮ 菜单按钮不失隐）
	const dirWatched = g.kind === "dir" && watchDirs.has(g.cwd);
	// 多选态：可选单位＝订阅组/导入组头与目录视图子目录头（smart 不可选）
	const selfSelectable = selMode && g.kind !== "smart";
	const picked = selfSelectable && !folded && selIds.has(g.cwd);
	// 路由判定组：cwd 命中判定目录（Rust 隐式订阅输出的组）
	const isJudgeGroup = g.cwd.replace(/\/+$/, "") === ROUTE_JUDGE_CWD;
	// 活跃＝正在跑（常驻判定会话），其余算历史档案。搜索态不折叠（搜就是要找）
	const judgeFold = isJudgeGroup && !k;
	const judgeActive = judgeFold ? g.sessions.filter((s) => runningKeys.has(s.id)) : [];
	const judgeHistory = judgeFold ? g.sessions.filter((s) => !runningKeys.has(s.id)) : [];

	// 定位目标落在子目录／设备段里：绘制前先展开（子组件 useLayoutEffect
	// 先于 Sidebar 的滚动 effect，行已渲染才能滚动定位）
	useLayoutEffect(() => {
		if (!revealId) return;
		const hitChild = children.find((c) => c.sessions.some((s) => s.id === revealId));
		if (hitChild) setChildOpen((m) => ({ ...m, [hitChild.cwd]: true }));
		const hitDev = devices.find((d) => d.sessions.some((s) => s.id === revealId));
		if (hitDev) setDevOpen((m) => ({ ...m, [hitDev.device]: true }));
	}, [revealId, children, devices]);

	const rows = (
		sessions: SessionMeta[],
		indent: boolean,
		/** 行首设备图标归属：缺省按本机（设备段显式传，平铺/子目录逐条 munge 判定） */
		deviceOf?: (s: SessionMeta) => string,
	) => (
		<div className={cn("mt-0.5", indent && "ml-3")}>
			{sessions.map((s) => (
				<SessionRow
					key={s.id}
					s={s}
					device={deviceOf?.(s)}
					active={s.id === activeKey}
					running={runningKeys.has(s.id)}
					hovered={hoverSes === s.id}
					selected={selId === s.id}
					delegated={!!delegatedSessions[s.id]}
					watched={watchSessions.has(s.id)}
					onHover={setHoverSes}
					onSelect={onSelect}
					onCtx={(x, y, ss, run) => {
						onCtxMenuOpen?.(); // 惰性刷设备表（委托菜单数据）
						setCtx({
							x,
							y,
							s: ss,
							kind: g.kind === "import" ? "import" : "dir",
							running: run,
						});
					}}
					onArchive={onArchive}
				/>
			))}
		</div>
	);

	/** 目录通用折叠（2026-10-26 用户定案）：目录内会话 >FOLD_PREVIEW 条时，超过
	 *  24h 的旧会话收进居中弱按钮「已折叠 N 个会话」，点击展开全部。正在跑
	 *  的与近 24h 的始终直显；直显不足 FOLD_PREVIEW 条时从被折旧会话按最近
	 *  活跃补足到保底数（当天没会话也至少见 5 条，不能只剩一个按钮）；搜
	 *  索态（k 非空）不折叠——检索要能搜到全部 */
	const nowSec = Math.floor(Date.now() / 1000);
	const foldableRows = (
		ss: SessionMeta[],
		indent: boolean,
		deviceOf?: (s: SessionMeta) => string,
		key = g.cwd,
	) => {
		const staleSet =
			k || ss.length <= FOLD_PREVIEW
				? null
				: new Set(
						ss
							.filter(
								(s) =>
									s.last_active > 0 &&
									!runningKeys.has(s.id) &&
									nowSec - s.last_active > 24 * 3600,
							)
							.map((s) => s.id),
					);
		if (!staleSet || staleSet.size === 0) return rows(ss, indent, deviceOf);
		// 保底补足：直显数（全量 − 被折数）不足时从旧会话按最近活跃提上来；
		// 补足后没剩被折的就免折（连按钮都不出）
		const keep = Math.max(0, FOLD_PREVIEW - (ss.length - staleSet.size));
		const pinned = new Set(
			keep
				? ss
						.filter((s) => staleSet.has(s.id))
						.sort((a, b) => b.last_active - a.last_active)
						.slice(0, keep)
						.map((s) => s.id)
				: [],
		);
		const folded = staleSet.size - pinned.size;
		if (folded === 0) return rows(ss, indent, deviceOf);
		const open = staleOpen[key] ?? false;
		const shown = open ? ss : ss.filter((s) => !staleSet.has(s.id) || pinned.has(s.id));
		return (
			<>
				{rows(shown, indent, deviceOf)}
				<button
					type="button"
					onClick={() => setStaleOpen((m) => ({ ...m, [key]: !open }))}
					title={open ? "收起超过 24h 的旧会话" : "展开被折叠的旧会话"}
					className="mx-auto mt-0.5 mb-1 flex items-center gap-1 rounded-md px-2 py-0.5 text-[0.85em] text-muted-foreground/70 hover:bg-sidebar-accent/50 hover:text-foreground"
				>
					{open ? <ChevronUp className="size-[0.85em]" /> : <ChevronDown className="size-[0.85em]" />}
					{open ? "收起旧会话" : `已折叠 ${folded} 个会话`}
				</button>
			</>
		);
	};

	const hoverProps = (key: string) => ({
		onMouseEnter: () => setHoverKey(key),
		onMouseLeave: () => setHoverKey((h) => (h === key ? null : h)),
	});

	return (
		<div className="mb-1">
			{/* 目录头吸顶：随滚动贴列表顶（组滚完自然离场）。常驻 bg-sidebar
			    实色底——吸顶时遮住下方滚过的会话行；z-10 压过会话行（行无
			    z-index）。hover 高亮必须用 color-mix 合成不透明色：
			    hover:bg-sidebar-accent/50 是替换式半透明 background-color，
			    hover 瞬间把实色底换掉，吸顶时下方滚过的会话行会透出来。
			    贴顶零缝隙：滚动容器不能再有上内边距（sticky 会被 padding
			    推到下方留缝），且条自身顶部必须是直角——圆角的两角是透明
			    的，滚过的内容会从角里透出来 */}
			<div
				className="relative -mt-1 sticky top-0 z-10 flex items-center gap-1 rounded-b-lg bg-sidebar pt-1 pr-1 hover:bg-[color-mix(in_oklab,var(--color-sidebar-accent)_50%,var(--color-sidebar))]"
				{...hoverProps("g")}
			>
				<button
					type="button"
					onClick={() => {
						if (selfSelectable && !folded) onSelToggle(g.cwd);
						else onToggle();
					}}
					className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg py-1.5 pl-2 text-left"
					title={g.cwd}
				>
					{selfSelectable && !folded ? (
						<Check on={!!picked} />
					) : open ? (
						<ChevronDown className="size-[0.95em] shrink-0 text-muted-foreground" />
					) : (
						<ChevronRight className="size-[0.95em] shrink-0 text-muted-foreground" />
					)}
					{isSmart ? (
						<Boxes className="size-[1.05em] shrink-0 text-muted-foreground" />
					) : (
						<FolderOpen className="size-[1.05em] shrink-0 text-muted-foreground" />
					)}
					<span className="truncate text-[1em] font-medium text-muted-foreground">
						{g.cwd.replace(/^\/Users\/[^/]+/, "~").split("/").pop()}
					</span>
					{dirWatched && (
						// 目录级完成提醒：amber 小铃铛常驻（会话行同款标识）
						<Bell className="size-[0.85em] shrink-0 text-amber-600/80 dark:text-amber-400/80" />
					)}
					<span className="shrink-0 text-[0.88em] text-muted-foreground/70 tabular-nums">
						{g.sessions.length}
					</span>
				</button>
				{/* 组头操作：目录视图父组（folded）与 smart 组是展示容器，
				    ＋/编辑不上头；smart 的成员移出/解散由 HeaderActions 承载 */}
				{!folded && !selMode && (
					<HeaderActions
						cwd={g.cwd}
						kind={g.kind}
						show={hoverKey === "g"}
						activeOnly={activeOnly}
						remote={remote}
						onNewSession={onNewSession}
						onEditDir={onEditDir}
						onRemoveDir={onRemoveDir}
						onRemoveImportGroup={onRemoveImportGroup}
						onSmartDisband={onSmartDisband}
					/>
				)}
				{/* 多设备组：混排（默认）↔ 按设备分组切换 */}
			{!folded && !selMode && multiDevice && (
				<button
					type="button"
					title={devGroup ? "混排显示（图标区分设备）" : "按设备分组显示"}
					onPointerDown={(e) => e.stopPropagation()}
					onClick={() => setDevGroup((v) => !v)}
					className={cn(
						"rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground touch-keep",
						menuOpen || hoverKey === "g" || devGroup ? "opacity-100" : "opacity-0",
					)}
				>
					<Layers className="size-[0.95em]" />
				</button>
			)}
			{/* 目录显示选项菜单（物理 dir 组；smart 解散走 X）。watch 时代所有
			    dir 组都开菜单——无父目录的顶层组也有「完成时提醒」可用 */}
				{g.kind === "dir" && !selMode && !activeOnly && (
					<button
						type="button"
						title="目录显示选项"
						onPointerDown={(e) => e.stopPropagation()}
						onClick={() => setMenuOpen((v) => !v)}
						className={cn(
							"rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
							menuOpen || hoverKey === "g" || dirWatched ? "opacity-100" : "opacity-0",
							"touch-keep",
						)}
					>
						<MoreVertical className="size-[0.95em]" />
					</button>
				)}
				{menuOpen && (
					<DirViewMenu
						g={g}
						folded={folded}
						watched={dirWatched}
						onDirViewAdd={onDirViewAdd}
						onDirViewDisband={onDirViewDisband}
						onAggregateSiblings={onAggregateSiblings}
						onToggleWatch={(cwd, on) => onToggleWatch("dir", cwd, on)}
						onDone={() => setMenuOpen(false)}
					/>
				)}
			</div>
			{/* 子目录条目：父组只列子目录，点开才列会话 */}
			{open && !flat && folded && (
				<div className="mt-0.5">
					{children.map((c) => {
						const k = `c:${c.cwd}`;
						const cOpen = !!childOpen[c.cwd];
						const cPickable = selfSelectable; // smart 子条目不可选
						const cPicked = cPickable && selIds.has(c.cwd);
						return (
							<div key={c.cwd} className="mb-0.5">
								<div
									className="flex items-center gap-1 rounded-lg pr-1 pl-3 hover:bg-sidebar-accent/50"
									{...hoverProps(k)}
								>
									<button
										type="button"
										onClick={() => {
											if (cPickable) onSelToggle(c.cwd);
											// 单会话子目录：点子目录名直达会话（省展开一步；blindtest 场景）
											else if (c.sessions.length === 1) {
												const s = c.sessions[0];
												onSelect({ id: s.id, file: s.file, cwd: s.cwd, title: s.title });
											} else setChildOpen((m) => ({ ...m, [c.cwd]: !m[c.cwd] }));
										}}
										className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg py-1 text-left"
										title={c.cwd}
									>
										{cPickable ? (
											<Check on={!!cPicked} />
										) : cOpen ? (
											<ChevronDown className="size-[0.85em] shrink-0 text-muted-foreground" />
										) : (
											<ChevronRight className="size-[0.85em] shrink-0 text-muted-foreground" />
										)}
										<FolderOpen className="size-[0.95em] shrink-0 text-muted-foreground/70" />
										<span className="truncate text-[0.95em] font-medium text-muted-foreground">
											{c.cwd.replace(/^\/Users\/[^/]+/, "~").split("/").pop()}
										</span>
										<span className="shrink-0 text-[0.85em] text-muted-foreground/70 tabular-nums">
											{c.sessions.length}
										</span>
									</button>
									{/* 子目录条目操作：目录视图子条目＝订阅管理（按来源 kind 裁剪）；
									    smart 子条目＝成员移出（M‑） */}
									{!cPickable &&
										(isSmart ? (
											<HeaderActions
												cwd={c.cwd}
												kind="smart"
												show={hoverKey === k}
												activeOnly={activeOnly}
												remote={remote}
												onNewSession={onNewSession}
												onEditDir={onEditDir}
												onRemoveDir={onRemoveDir}
												onRemoveImportGroup={onRemoveImportGroup}
												onMemberRemove={(cc: string) => onSmartRemove(g.cwd, cc)}
											/>
										) : (
											<HeaderActions
												cwd={c.cwd}
												kind={c.kind === "import" ? "import" : "dir"}
												show={hoverKey === k}
												activeOnly={activeOnly}
												remote={remote}
												onNewSession={onNewSession}
												onEditDir={onEditDir}
												onRemoveDir={onRemoveDir}
												onRemoveImportGroup={onRemoveImportGroup}
												onSmartDisband={onSmartDisband}
											/>
										))}
								</div>
								{cOpen &&
								foldableRows(
									c.sessions,
									true,
									(s) => (isLocalCwd(s.cwd) ? "local" : deviceName(s.cwd)),
									c.cwd,
								)}
							</div>
						);
					})}
				</div>
			)}
			{open && !flat && !folded && multiDevice && devGroup && (
				<div className="mt-0.5">
					{devices.map((d) => {
						const dOpen = devOpen[d.device] ?? d.local;
						return (
							<div key={d.device}>
								<button
									type="button"
									onClick={() => setDevOpen((m) => ({ ...m, [d.device]: !dOpen }))}
									className="flex w-full items-center gap-1.5 rounded-lg py-1 pl-3 pr-2 text-left hover:bg-sidebar-accent/50"
									title={d.local ? g.cwd : `${d.device}（异机同步会话）`}
								>
									{dOpen ? (
										<ChevronDown className="size-[0.85em] shrink-0 text-muted-foreground" />
									) : (
										<ChevronRight className="size-[0.85em] shrink-0 text-muted-foreground" />
									)}
									<span className="truncate text-[0.92em] font-medium text-muted-foreground">
										{d.device}
									</span>
									<span className="shrink-0 text-[0.85em] text-muted-foreground/70 tabular-nums">
										{d.sessions.length}
									</span>
								</button>
								{dOpen &&
									foldableRows(
										d.sessions,
										true,
										() => (d.local ? "local" : d.device),
										`${g.cwd}|${d.device}`,
									)}
							</div>
						);
					})}
				</div>
			)}
				{open &&
				(flat || !folded) &&
				(!multiDevice || !devGroup) &&
				(judgeFold ? (
					<>
						{rows(judgeActive, false, (s) => (isLocalCwd(s.cwd) ? "local" : deviceName(s.cwd)))}
						{judgeHistory.length > 0 && (
							<div className="mt-0.5">
								<button
									type="button"
									onClick={() => setJudgeHistOpen((v) => !v)}
									title="历史判定会话（档案，点开查看）"
									className="flex w-full items-center gap-1.5 rounded-lg py-1 pr-2 pl-7 text-left text-muted-foreground hover:bg-sidebar-accent/50"
								>
									{judgeHistOpen ? (
										<ChevronDown className="size-[0.85em] shrink-0" />
									) : (
										<ChevronRight className="size-[0.85em] shrink-0" />
									)}
									<span className="truncate text-[0.92em] font-medium">历史判定</span>
									<span className="shrink-0 text-[0.85em] tabular-nums opacity-70">
										{judgeHistory.length}
									</span>
								</button>
								{judgeHistOpen &&
									rows(judgeHistory, true, (s) =>
										isLocalCwd(s.cwd) ? "local" : deviceName(s.cwd),
									)}
							</div>
						)}
					</>
				) : (
					foldableRows(g.sessions, false, (s) =>
						isLocalCwd(s.cwd) ? "local" : deviceName(s.cwd),
					)
				))}
		</div>
	);
}

interface GroupListProps
	extends Omit<Props, "g" | "open" | "onToggle" | "flat" | "onSelToggle"> {
	groups: SideGroup[];
	/** 当前形态生效的组折叠集合（key＝cwd+kind；过滤态另有一套，见 useGroupCollapse） */
	collapsed: ReadonlySet<string>;
	/** 组折叠切换（key＝cwd+kind；Sidebar 的 collapsed state 写入口） */
	onGroupToggle: (key: string) => void;
	setSelIds: Dispatch<SetStateAction<Set<string>>>;
	/** 搜索关键词（命中组强制展开） */
	k: string;
}

/** 侧栏组列表（从 Sidebar 下沉）：逐组拼装 SideGroupItem 的开合／多选接线 */
export function GroupList({ groups, collapsed, onGroupToggle, setSelIds, ...rest }: GroupListProps) {
	const { k, activeOnly } = rest;
	return (
		<>
			{groups.map((g) => (
				<SideGroupItem
					{...rest}
					key={g.kind + g.cwd}
					g={g}
					// 折叠集合由 Sidebar 按形态路由（常态／过滤态双集合）：
					// 进过滤态默认全展开（命中组可见），组头照样可点折
					open={!collapsed.has(g.cwd + g.kind)}
					onToggle={() => onGroupToggle(g.cwd + g.kind)}
					flat={!!(k || activeOnly)}
					onSelToggle={(cwd) =>
						setSelIds((s) => {
							const n = new Set(s);
							if (n.has(cwd)) n.delete(cwd);
							else n.add(cwd);
							return n;
						})
					}
				/>
			))}
		</>
	);
}
