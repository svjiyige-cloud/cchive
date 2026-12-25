import { useCallback, useEffect, useMemo, useState } from "react";
import type { SideGroup } from "@/components/Sidebar";
import useDebouncedValue from "@/hooks/useDebouncedValue";
import type { SessionMeta } from "@/lib/types";

/** 单会话命中：标题／项目路径／会话 id 匹配（大小写不敏感，k 已预处理）。
 * id 走子串匹配：粘 Collector AI 备注露出的 session id（整段或前缀）直达会话。
 * 路由判定会话额外吃「路由／router／判定」关键词，派发会话吃「派发／dispatch」，
 * 外部打开会话吃「外部／external／终端」，系统会话吃「系统／定时／system」 */
function sessionMatches(s: SessionMeta, k: string): boolean {
	return (
		s.title.toLowerCase().includes(k) ||
		s.cwd.toLowerCase().includes(k) ||
		s.id.toLowerCase().includes(k) ||
		(!!s.judge && ROUTE_ALIASES.some((a) => a.includes(k))) ||
		(!!s.dispatch && DISPATCH_ALIASES.some((a) => a.includes(k))) ||
		(!!s.external && EXTERNAL_ALIASES.some((a) => a.includes(k))) ||
		(!!s.system && SYSTEM_ALIASES.some((a) => a.includes(k)))
	);
}

/** 路由判定会话的关键词别名（搜「路由」直达 router 每批的判定会话） */
const ROUTE_ALIASES = ["路由", "判定", "router", "judge"];

/** 路由派发会话的关键词别名（与判定会话共用「路由」，另加派发专属词） */
const DISPATCH_ALIASES = ["路由", "派发", "dispatch", "执行任务"];

/** 外部打开会话的关键词别名（终端里直接跑 cc 的会话，如 ghostty 里 p 命令） */
const EXTERNAL_ALIASES = ["外部", "external", "终端", "terminal", "交互式"];

/** 系统会话的关键词别名（定时任务/统筹发版/巡检告警等自动化会话——标题
 * 未必含「系统」二字，别名补直达；「定时」顺带命中大量【定时任务】标题） */
const SYSTEM_ALIASES = ["系统", "定时", "system"];


/** 视图/搜索态下侧栏分组过滤：项目路径命中 → 整组保留；否则按会话过滤，空组剔除。
 * activeKeys 非 null＝活跃视图（本 app 进程在跑 ∪ 外部 cc 正在写）；
 * extOnly＝外部视图（终端里打开的会话，s.external） */
function filterSideGroups(
	groups: SideGroup[],
	k: string,
	activeKeys: ReadonlySet<string> | null,
	extOnly: boolean,
): SideGroup[] {
	if (!k && !activeKeys && !extOnly) return groups;
	return groups
		.map((g) => {
			let ss = g.sessions;
			if (activeKeys) ss = ss.filter((s) => activeKeys.has(s.id));
			if (extOnly) ss = ss.filter((s) => !!s.external);
			if (k && !g.cwd.toLowerCase().includes(k)) ss = ss.filter((s) => sessionMatches(s, k));
			return { ...g, sessions: ss };
		})
		.filter((g) => g.sessions.length > 0);
}

/** 归档区过滤：与分组同口径（活跃 ∪ 外部 ∪ 关键词叠加）。
 * 搜索态（k 非空）忽略活跃过滤——搜索就该搜全部归档，活跃口径只管浏览态
 * （归档区有独立标题，与上方活跃命中天然区分开） */
function filterArchived(
	sessions: SessionMeta[],
	k: string,
	activeKeys: ReadonlySet<string> | null,
	extOnly: boolean,
): SessionMeta[] {
	if (!k && !activeKeys && !extOnly) return sessions;
	const ak = k ? null : activeKeys;
	return sessions.filter(
		(s) =>
			(!ak || ak.has(s.id)) &&
			(!extOnly || !!s.external) &&
			(!k || sessionMatches(s, k)),
	);
}

type SelectArg = { id: string; file: string; cwd: string; title: string };

/**
 * 侧栏搜索全套状态：关键词（防抖过滤）＋只看活跃＋只看外部＋键盘导航
 * （↓/↑ 循环选中、Enter 打开——无选中时开首个）＋唯一命中自动切主窗。
 * 行高亮与滚动跟随靠 selId（Sidebar 给会话行标 data-ses-id）。
 */
export function useSidebarSearch(
	groups: SideGroup[],
	archivedSessions: SessionMeta[],
	runningKeys: ReadonlySet<string>,
	onSelect: (m: SelectArg) => void,
) {
	const [query, setQuery] = useState("");
	// 活跃视图＝只看正在跑的会话（独立 toggle，可与关键词叠加）
	const [activeOnly, setActiveOnly] = useState(false);
	// 外部视图＝只看终端里打开的会话（ghostty 里 p 命令等，s.external）
	const [externalOnly, setExternalOnly] = useState(false);
	// 最近活跃区隐藏系统会话（2026-12-13 用户需求，当日二扩）：router 会话
	// （judge 判定＋dispatch 派发）之外，system（【定时任务】/【统筹 Agent
	// 发版指令】等任务书会话）也高频刷进最近活跃喧宾夺主——浏览态一并滤掉，
	// 搜索态放行（搜就是明确要找）。偏好持久化
	const [hideRouter, setHideRouter] = useState(
		() => localStorage.getItem("cchive-recent-hide-router") === "1",
	);
	const toggleHideRouter = useCallback(() => {
		setHideRouter((v) => {
			const n = !v;
			try {
				if (n) localStorage.setItem("cchive-recent-hide-router", "1");
				else localStorage.removeItem("cchive-recent-hide-router");
			} catch {
				/* WebView storage 异常不拦切换 */
			}
			return n;
		});
	}, []);
	// 关键词防抖：输入即时回显，重过滤吃 150ms 后的值；
	// 活跃 toggle 与搜索叠加，runningKeys（事件驱动）保证实时
	const k = useDebouncedValue(query.trim().toLowerCase(), 150);
	const activeKeys = activeOnly ? runningKeys : null;
	const shownGroups = useMemo(
		() => filterSideGroups(groups, k, activeKeys, externalOnly),
		[groups, k, activeKeys, externalOnly],
	);
	const shownArchived = useMemo(
		() => filterArchived(archivedSessions, k, activeKeys, externalOnly),
		[archivedSessions, k, activeKeys, externalOnly],
	);
	// 活跃筛选的伴生集：开着筛选就显示「最近活跃（已停止）」的会话——无论
	// 当前有没有运行中的都在（运行中的在上方分组里）；滤掉 runningKeys、
	// 按 last_active 降序仍叠加搜索词。
	// 口径（2026-11-05 用户定案）：不限数量，只显示最近 24h 内活跃过的已停止
	// 会话（last_active 秒，24h 外不进集）；没有（0 条）该区消失；与运行中
	// 数量无关。runningKeys 事件驱动：一停跑即进集、一开跑即出集。
	// 搜索态（k 非空）放宽到全部：开着活跃筛选搜词要能搜到 24h 外的会话
	// （2026-11-12 用户需求——搜全部，非活跃命中落本区与上方活跃命中区分开）
	const recentActive = useMemo(() => {
		if (!activeOnly) return [];
		const cutoff = Math.floor(Date.now() / 1000) - 24 * 3600;
		return groups
			.flatMap((g) => g.sessions)
			.filter((s) => !runningKeys.has(s.id))
			.filter((s) => !!k || s.last_active >= cutoff)
			.filter((s) => !externalOnly || !!s.external)
			// 系统会话（judge/dispatch/system）只在浏览态滤（搜索态全放行）
			.filter((s) => !!k || !hideRouter || !(s.judge || s.dispatch || s.system))
			.filter((s) => !k || sessionMatches(s, k))
			.sort((a, b) => b.last_active - a.last_active);
	}, [activeOnly, groups, k, externalOnly, runningKeys, hideRouter]);
	// 浏览态被隐藏的系统会话数（全滤空时给「已隐藏 N 条」提示，区不消失——
	// 否则切换钮跟着没影，想显示回来都没入口）
	const hiddenRouterCount = useMemo(() => {
		if (!activeOnly || !hideRouter || k) return 0;
		const cutoff = Math.floor(Date.now() / 1000) - 24 * 3600;
		return groups
			.flatMap((g) => g.sessions)
			.filter((s) => !runningKeys.has(s.id))
			.filter((s) => s.last_active >= cutoff)
			.filter((s) => !externalOnly || !!s.external)
			.filter((s) => !!(s.judge || s.dispatch || s.system)).length;
	}, [activeOnly, hideRouter, k, groups, externalOnly, runningKeys]);

	// 键盘候选：与视觉顺序一致（分组在前、最近活跃区居中、归档区在尾）
	const flatResults = useMemo(
		() => [...shownGroups.flatMap((g) => g.sessions), ...recentActive, ...shownArchived],
		[shownGroups, recentActive, shownArchived],
	);
	const [selIdx, setSelIdx] = useState(-1);
	const selId = selIdx >= 0 ? (flatResults[selIdx]?.id ?? null) : null;
	useEffect(() => setSelIdx(-1), [k, activeOnly, externalOnly]);

	// 搜索收敛到唯一命中：自动切到主窗显示（2026-12-13 用户需求——定位到
	// 唯一会话还要再点一下/按回车才切换）。防抖后的 k 驱动，打字过程不会
	// 逐字抢切；点的已是当前会话时 selectSession 短路不重载。仅关键词搜索
	// 态触发——活跃/外部纯筛选收窄到一条不打扰（那是浏览不是定位）
	useEffect(() => {
		if (!k || flatResults.length !== 1) return;
		const s = flatResults[0];
		onSelect({ id: s.id, file: s.file, cwd: s.cwd, title: s.title });
	}, [k, flatResults, onSelect]);
	// 选中行滚进可视区（nearest 不动已可见的行）
	useEffect(() => {
		if (selId)
			document
				.querySelector(`[data-ses-id="${CSS.escape(selId)}"]`)
				?.scrollIntoView({ block: "nearest" });
	}, [selId]);
	const hitKey = useCallback(
		(key: "up" | "down" | "enter") => {
			const n = flatResults.length;
			if (!n) return;
			if (key === "enter") {
				const s = flatResults[Math.max(selIdx, 0)];
				onSelect({ id: s.id, file: s.file, cwd: s.cwd, title: s.title });
				setSelIdx(-1); // 打开后清选中：切走的是谁一目了然，不留悬空高亮
				return;
			}
			setSelIdx((i) =>
				i < 0 ? (key === "up" ? n - 1 : 0) : (i + (key === "up" ? -1 : 1) + n) % n,
			);
		},
		[flatResults, selIdx, onSelect],
	);
	return {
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
	};
}
