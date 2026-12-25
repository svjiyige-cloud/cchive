import { useCallback, useEffect, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { Bell, ChevronDown, ChevronRight, Clock, Eye, EyeOff, FolderOpen, Folders, MoreVertical, Rows3 } from "lucide-react";
import type { CtxMenu } from "@/components/SessionContextMenu";
import SessionRow from "@/components/SessionRow";
import { DirWatchItem } from "@/components/DirViewMenu";
import type { DelegatedInfo, SessionMeta } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

interface Props {
	sessions: SessionMeta[];
	/** 会话 id → 设备归属（"local"＝本机，其余＝异机设备名；缺条目按本机渲染）：
	 * 本区混多组会话、无组上下文，设备判定由 Sidebar 预建索引传入 */
	deviceMap?: Map<string, string>;
	activeKey: string | null;
	runningKeys: ReadonlySet<string>;
	hoverSes: string | null;
	setHoverSes: Dispatch<SetStateAction<string | null>>;
	selId: string | null;
	delegatedSessions: Record<string, DelegatedInfo>;
	/** 完成提醒集合（行尾铃铛徽标）：本区正是「刚完成已停止」的会话聚集地 */
	watchSessions?: ReadonlySet<string>;
	/** 目录级完成提醒集合（子组头 amber 铃铛徽标） */
	watchDirs?: ReadonlySet<string>;
	/** 完成提醒打/清（协议层 set_watch）：子组头 ⋮ 菜单＝目录级 kind="dir"，
	 *  与侧栏组头同一入口（本区目录桶未必在侧栏有组，入口对齐才能随时挂） */
	onToggleWatch: (kind: "session" | "dir", value: string, on: boolean) => void;
	onSelect: (m: { id: string; file: string; cwd: string; title: string }) => void;
	onCtxMenuOpen?: () => void;
	setCtx: Dispatch<SetStateAction<CtxMenu | null>>;
	onArchive: (id: string) => void;
	/** 搜索态（k 非空）：伴生区扩到全部非运行命中（不限 24h），标题切
	 * 「非活跃命中」跟着实义走；浏览态保持「最近活跃（已停止）」 */
	searching?: boolean;
	/** 浏览态隐藏系统会话（judge/dispatch/system，2026-12-13 用户需求
	 * 当日二扩——【定时任务】/【统筹 Agent 发版】等任务书会话一并藏）：
	 * 过滤在 useSidebarSearch 层（键盘导航与视觉一致），这里只渲染切换钮 */
	hideRouter?: boolean;
	onToggleHideRouter?: () => void;
	/** 被隐藏的调度会话数（全滤空时出提示行，区与切换钮不消失） */
	hiddenRouterCount?: number;
}

/** 活跃筛选的伴生区：开着「只看运行中」就显示最近活跃但已停止的会话
 * （useSidebarSearch 滤掉运行中、按 last_active 降序——运行中的在上方
 * 分组带绿点）。默认平铺时间降序（2026-12-13 用户定案），hover 区头右侧
 * 切换钮可改按项目分子组（组间/组内均按最近活跃降序，偏好持久化）。
 * 搜索态扩到全部非运行命中，标题切「非活跃命中」。展开/折叠：默认展开
 * （2026-12-13 用户定案，原「放不下自动折叠」自适应已撤），点区头手动
 * 折；筛选关掉再开恢复默认展开。 */
export default function SidebarRecentActive({
	sessions,
	deviceMap,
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
	searching,
	hideRouter,
	onToggleHideRouter,
	hiddenRouterCount,
}: Props) {
	const { t } = useT();
	// 默认展开（2026-12-13 用户定案）：点区头手动折叠，筛选关闭再开恢复展开
	const [open, setOpen] = useState(true);
	// 展示形态（2026-12-13 用户需求）：默认平铺按最近活跃降序；hover 区头
	// 右侧出切换钮可改按项目分组。视图偏好持久化，跨筛选开关保持
	const [grouped, setGrouped] = useState(
		() => localStorage.getItem("cchive-recent-grouped") === "1",
	);
	const toggleGrouped = useCallback(() => {
		setGrouped((g) => {
			const n = !g;
			try {
				if (n) localStorage.setItem("cchive-recent-grouped", "1");
				else localStorage.removeItem("cchive-recent-grouped");
			} catch {
				/* WebView storage 异常不拦切换 */
			}
			return n;
		});
	}, []);
	// 区头 hover（右侧切换钮显隐）：指针事件驱动，WKWebView :hover 粘滞规避
	const [hoverHead, setHoverHead] = useState(false);
	// 目录子组折叠集合（cwd）：瞬态不持久化——本区随「只看运行中」筛选出现
	// 退出即弃，与 useGroupCollapse 过滤态集合同语义（默认全展开）
	const [foldedCwds, setFoldedCwds] = useState<Set<string>>(new Set());
	// 子组头 ⋮ 菜单（目录级完成提醒）：同一时刻只开一个；点外部关闭
	const [menuCwd, setMenuCwd] = useState<string | null>(null);
	const [hoverGroup, setHoverGroup] = useState<string | null>(null);
	useEffect(() => {
		if (!menuCwd) return;
		const close = () => setMenuCwd(null);
		window.addEventListener("pointerdown", close);
		return () => window.removeEventListener("pointerdown", close);
	}, [menuCwd]);
	const sig = sessions.map((s) => s.id).join("|");
	// 全滤空也不消失：被隐藏数 >0 时保留区头与切换钮（否则显示不回来），
	// 正文出「已隐藏 N 条」提示
	const has = sessions.length > 0 || !!hiddenRouterCount;

	// 按项目（cwd）分桶：sessions 已按 last_active 降序，Map 保插入序 →
	// 组间按组内最新活跃降序、桶内维持降序（视觉序＝数组序，键盘导航一致）
	const projects = useMemo(() => {
		const m = new Map<string, SessionMeta[]>();
		for (const s of sessions) {
			const arr = m.get(s.cwd);
			if (arr) arr.push(s);
			else m.set(s.cwd, [s]);
		}
		return [...m.entries()];
		// sig 变即 sessions 变；cwd 不在 sig 里但 sessions 引用必随内容变
	}, [sig, sessions]);

	// 搜索态独立展开态：搜索命中就落在本区，折叠了等于搜了个空气——进搜索
	// 即强制展开（下面的 render 期调态置 true），不受浏览态手动折叠与自适应
	// 影响；搜索中仍可点区头手动收起，退出搜索回到浏览态原展开态
	const [searchOpen, setSearchOpen] = useState(true);
	const shownOpen = searching ? searchOpen : open;
	// 搜索开始的那一帧就把展开/折叠态对齐（render 期调态＝同一帧生效，不先
	// 折叠闪一下再展开）：浏览态折起来的历史不能挡住搜索命中
	const [prevSearching, setPrevSearching] = useState(searching);
	if (searching !== prevSearching) {
		setPrevSearching(searching);
		// 浏览态手动折叠印记（open）不动：退出搜索后照旧生效
		if (searching) {
			setSearchOpen(true);
			setFoldedCwds((s) => (s.size ? new Set<string>() : s));
		}
	}

	// 空态↔有数据（筛选关／开一轮）：恢复默认展开——手动折叠是本轮筛选
	// 会话内的临时选择，下轮筛选重新开始
	useEffect(() => {
		setOpen(true);
	}, [has]);

	// 键盘导航（↑↓）选中本区被折叠的行：替它展开让高亮可见
	useEffect(() => {
		if (!selId || shownOpen || !sessions.some((s) => s.id === selId)) return;
		if (searching) setSearchOpen(true);
		else setOpen(true);
	}, [selId, shownOpen, searching, sessions]);
	// 搜索中打开/定位的目标落在本区（当前会话就在非活跃命中里）：整区展开，
	// 行能在 DOM 里被 Sidebar 的 reveal 滚动定位到（搜索中被手动收起后点
	// 命中行打开也不至于定位落空）
	useEffect(() => {
		if (searching && activeKey && sessions.some((s) => s.id === activeKey))
			setSearchOpen(true);
	}, [searching, activeKey, sessions]);
	// 同理子组级：选中的行在折叠子组里 → 替该子组展开让高亮可见
	useEffect(() => {
		if (!selId || !foldedCwds.size) return;
		const cwd = sessions.find((s) => s.id === selId)?.cwd;
		if (cwd && foldedCwds.has(cwd)) {
			setFoldedCwds((s) => {
				if (!s.has(cwd)) return s;
				const n = new Set(s);
				n.delete(cwd);
				return n;
			});
		}
	}, [selId, sessions, foldedCwds]);

	// 会话行渲染（平铺/分组两形态共用同一行组件与 props）
	const renderRow = (s: SessionMeta) => (
		<SessionRow
			key={s.id}
			s={s}
			device={deviceMap?.get(s.id)}
			active={s.id === activeKey}
			running={runningKeys.has(s.id)}
			hovered={hoverSes === s.id}
			selected={selId === s.id}
			delegated={!!delegatedSessions[s.id]}
			watched={watchSessions?.has(s.id)}
			onHover={setHoverSes}
			onSelect={onSelect}
			onCtx={(x, y, ss2, run) => {
				onCtxMenuOpen?.(); // 惰性刷设备表（委托菜单数据）
				setCtx({ x, y, s: ss2, kind: "dir", running: run });
			}}
			onArchive={onArchive}
		/>
	);

	if (!has) return null;
	return (
		<div className="mb-1">
			<div>
				<div
					className="relative flex items-center gap-1 rounded-lg py-1.5 hover:bg-sidebar-accent/50"
					onMouseEnter={() => setHoverHead(true)}
					onMouseLeave={() => setHoverHead(false)}
				>
					<button
						type="button"
						onClick={() => {
							if (searching) setSearchOpen((o) => !o);
							else setOpen((o) => !o);
							setMenuCwd(null); // 折叠即卸载菜单 DOM，态同步清防重开残留
						}}
						className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-2 text-left"
					>
						{shownOpen ? (
							<ChevronDown className="size-[0.95em] shrink-0 text-muted-foreground" />
						) : (
							<ChevronRight className="size-[0.95em] shrink-0 text-muted-foreground" />
						)}
						<Clock className="size-[1.05em] shrink-0 text-muted-foreground" />
						<span className="truncate text-[1em] font-medium text-muted-foreground">
							{searching ? t("sidebar.inactiveMatches") : t("sidebar.recentActive")}
						</span>
						<span className="shrink-0 text-[0.88em] text-muted-foreground/70 tabular-nums">
							{sessions.length}
						</span>
					</button>
					{/* 系统会话隐藏切换（hover 区头右侧显示，仅浏览态——搜索态
					    全放行不给入口防误导）：judge/dispatch＋system（任务书会话） */}
					{!searching && onToggleHideRouter && (
						<button
							type="button"
							title={hideRouter ? t("sidebar.showRouter") : t("sidebar.hideRouter")}
							onClick={() => onToggleHideRouter()}
							className={cn(
								"rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
								hoverHead || hideRouter ? "opacity-100" : "opacity-0",
								"touch-keep",
							)}
						>
							{hideRouter ? (
								<Eye className="size-[0.95em]" />
							) : (
								<EyeOff className="size-[0.95em]" />
							)}
						</button>
					)}
					{/* 分组/平铺切换（hover 区头右侧显示）：默认平铺时间降序，可切
					    按项目分组——与子组头 ⋮ 同款指针驱动显隐（WKWebView :hover
					    粘滞规避），touch-keep 触屏端常显 */}
					<button
						type="button"
						title={grouped ? t("sidebar.sortByTime") : t("sidebar.groupByProject")}
						onClick={() => {
							toggleGrouped();
							setMenuCwd(null);
						}}
						className={cn(
							"mr-1 rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
							hoverHead ? "opacity-100" : "opacity-0",
							"touch-keep",
						)}
					>
						{grouped ? <Rows3 className="size-[0.95em]" /> : <Folders className="size-[0.95em]" />}
					</button>
				</div>
			</div>
			{shownOpen && (
				<div className="mt-0.5">
					{hideRouter && !!hiddenRouterCount && sessions.length === 0 && (
						// 全被滤空：提示行说明列表去哪了（含被隐数量），区头切换钮仍在
						<p className="px-7 py-1.5 text-[0.92em] text-muted-foreground/80">
							{t("sidebar.hiddenRouter", { n: hiddenRouterCount })}
						</p>
					)}
					{grouped ? (
					projects.map(([cwd, ss]) => {
						const folded = foldedCwds.has(cwd);
						return (
						<div key={cwd} className="mb-0.5">
							{/* 项目子组头：点按折叠/展开（Chevron 指示），层级比区头深一级；
							    ⋮ 菜单＝目录级完成提醒（本区目录桶未必在侧栏有组，这里也能挂），
							    已挂时 amber 铃铛常驻（同侧栏组头）。标题按钮 flex-1 撑满把
							    ⋮ 挤到行右缘（不紧贴项目名）——同侧栏组头布局惯例 */}
							<div
								className="relative flex items-center gap-1 rounded-lg py-1 pr-1 pl-4 text-muted-foreground hover:bg-sidebar-accent/50"
								onMouseEnter={() => setHoverGroup(cwd)}
								onMouseLeave={() => setHoverGroup((h) => (h === cwd ? null : h))}
							>
								<button
									type="button"
									title={cwd}
									onClick={() =>
										setFoldedCwds((s) => {
											const n = new Set(s);
											if (n.has(cwd)) n.delete(cwd);
											else n.add(cwd);
											return n;
										})
									}
									className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg py-0.5 text-left"
								>
									{folded ? (
										<ChevronRight className="size-[0.95em] shrink-0 text-muted-foreground" />
									) : (
										<ChevronDown className="size-[0.95em] shrink-0 text-muted-foreground" />
									)}
									<FolderOpen className="size-[0.95em] shrink-0 opacity-80" />
								<span className="truncate text-[0.92em] font-medium">
									{cwd.replace(/^\/Users\/[^/]+/, "~").split("/").pop()}
								</span>
								{watchDirs?.has(cwd) && (
									// 目录级完成提醒：amber 小铃铛常驻（会话行同款标识）
									<Bell className="size-[0.85em] shrink-0 text-amber-600/80 dark:text-amber-400/80" />
								)}
								<span className="shrink-0 text-[0.85em] text-muted-foreground/70 tabular-nums">
									{ss.length}
								</span>
								</button>
								{/* 空 cwd 桶（异机/未知目录会话）无目录语义，watch 挂了也
								    永不命中（dirHit 空串不匹配）——不给出入口 */}
								{cwd && (
									<button
										type="button"
										title="目录完成时提醒"
										onPointerDown={(e) => e.stopPropagation()}
										onClick={() => setMenuCwd((m) => (m === cwd ? null : cwd))}
										className={cn(
											"rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
											menuCwd === cwd || hoverGroup === cwd || watchDirs?.has(cwd)
												? "opacity-100"
												: "opacity-0",
											"touch-keep",
										)}
									>
										<MoreVertical className="size-[0.95em]" />
									</button>
								)}
								{menuCwd === cwd && cwd && (
									<div
										className="absolute top-full right-1 z-20 min-w-44 rounded-xl bg-popover p-1 text-[0.95em] text-popover-foreground shadow-lg ring-1 ring-foreground/5"
										onPointerDown={(e) => e.stopPropagation()}
									>
										<DirWatchItem
											cwd={cwd}
											watched={!!watchDirs?.has(cwd)}
											onToggleWatch={(c, on) => {
												setMenuCwd(null);
												onToggleWatch("dir", c, on);
											}}
										/>
									</div>
								)}
							</div>
							{!folded && ss.map(renderRow)}
						</div>
						);
					})
					) : (
					// 平铺：sessions 本就按 last_active 降序，视觉序＝数组序
					// （键盘导航天然一致），无子组头
					sessions.map(renderRow)
					)}
				</div>
			)}
		</div>
	);
}
