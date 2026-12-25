import { useCallback, useEffect, useMemo, useState } from "react";
import { ARCHIVED_KEY } from "@/components/ArchivedSection";

/** 常态折叠的持久化 key（跟随 cchive- 前缀惯例，同 sidebar-width／send-mode） */
const COLLAPSED_KEY = "cchive-sidebar-collapsed";
/** 自动折叠后用户点开的组（持久化——重开不折回，切走当前会话也不折回） */
const AUTO_OPEN_KEY = "cchive-sidebar-auto-open";

/** 自动折叠阈值：组内会话数超过它且不含当前会话 → 默认折叠，点击展开 */
const AUTO_FOLD_OVER = 5;

/** 读持久化集合；无存储／脏数据返回 null（由调用方回默认） */
const readSet = (key: string): Set<string> | null => {
	try {
		const raw = localStorage.getItem(key);
		if (raw) return new Set(JSON.parse(raw) as string[]);
	} catch {
		/* 回默认 */
	}
	return null;
};

/** 组折叠双集合：常态与过滤态（搜索／只看活跃）各一套。过滤态折叠不写
 * 常态集合——进过滤态命中组默认展开（保持老行为），但组头在过滤态里
 * 照样可点折（即时生效）；退出过滤态即清空过滤集合，恢复常态折叠。
 * 切换／批量折叠展开／定位展开（ensureOpen）都按形态路由到当前集合。
 * 常态集合按组键（cwd+kind）持久化跨重启；过滤态集合不持久化（退出即弃）。
 * 自动折叠（常态专用，2026-10-25）：会话数超过 AUTO_FOLD_OVER 且不含
 * 当前会话的组默认折叠——当前会话所在组恒展开（当前会话始终可见）；
 * 用户点开的组记进显式展开集合并持久化（显式意图优先，切走当前会话
 * 也不折回）；显式折叠最高优先生效。生效集合＝显式折叠 ∪（自动折叠
 * − 显式展开）。过滤态不参与自动折叠——命中组默认展开是既定行为。 */
export function useGroupCollapse(
	filtering: boolean,
	/** 全量分组（批量折叠要列全部组键；自动折叠按 sessions 判定） */
	groups: { cwd: string; kind: string; sessions: { id: string }[] }[],
	/** 当前打开的会话（所在组不自动折叠） */
	activeKey: string | null,
) {
	const [collapsed, setCollapsed] = useState<Set<string>>(
		() => readSet(COLLAPSED_KEY) ?? new Set([ARCHIVED_KEY]),
	); // 已归档默认折叠
	const [autoOpened, setAutoOpened] = useState<Set<string>>(
		() => readSet(AUTO_OPEN_KEY) ?? new Set<string>(),
	);
	const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(new Set());
	// 常态折叠＋显式展开落盘（过滤态集合刻意不落——退出过滤即清空的瞬态）
	useEffect(() => {
		localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
	}, [collapsed]);
	useEffect(() => {
		localStorage.setItem(AUTO_OPEN_KEY, JSON.stringify([...autoOpened]));
	}, [autoOpened]);
	// 退出过滤态（含初始挂载的空跑）即清空：下次进过滤态全部默认展开。
	// 已空则原引用返回（React 免重渲，不占启动路径）
	useEffect(() => {
		setFilterCollapsed((s) => (s.size ? new Set<string>() : s));
	}, [filtering]);
	// 自动折叠组键
	const autoFoldKeys = useMemo(() => {
		const s = new Set<string>();
		if (filtering) return s;
		for (const g of groups) {
			if (g.sessions.length <= AUTO_FOLD_OVER) continue;
			if (activeKey && g.sessions.some((x) => x.id === activeKey)) continue;
			s.add(g.cwd + g.kind);
		}
		return s;
	}, [filtering, groups, activeKey]);
	/** 常态下该键显示为折叠（显式折叠 ∪ 自动折叠−显式展开） */
	const folded = useCallback(
		(key: string) => collapsed.has(key) || (autoFoldKeys.has(key) && !autoOpened.has(key)),
		[collapsed, autoFoldKeys, autoOpened],
	);
	/** 当前形态生效的折叠集合（key＝cwd+kind，归档区用 ARCHIVED_KEY） */
	const active = useMemo(() => {
		if (filtering) return filterCollapsed;
		if (!autoFoldKeys.size) return collapsed;
		const s = new Set(collapsed);
		for (const k of autoFoldKeys) if (!autoOpened.has(k)) s.add(k);
		return s;
	}, [filtering, filterCollapsed, collapsed, autoFoldKeys, autoOpened]);
	const toggle = useCallback(
		(key: string) => {
			if (filtering) {
				setFilterCollapsed((s) => {
					const n = new Set(s);
					if (n.has(key)) n.delete(key);
					else n.add(key);
					return n;
				});
				return;
			}
			if (folded(key)) {
				// 展开：清显式折叠；自动折叠组记显式展开（否则立即折回）
				setCollapsed((s) => {
					if (!s.has(key)) return s;
					const n = new Set(s);
					n.delete(key);
					return n;
				});
				if (autoFoldKeys.has(key))
					setAutoOpened((s) => (s.has(key) ? s : new Set(s).add(key)));
			} else {
				// 折叠：写显式折叠，清显式展开
				setCollapsed((s) => (s.has(key) ? s : new Set(s).add(key)));
				setAutoOpened((s) => {
					if (!s.has(key)) return s;
					const n = new Set(s);
					n.delete(key);
					return n;
				});
			}
		},
		[filtering, folded, autoFoldKeys],
	);
	/** 组已折叠时展开（键盘导航高亮／定位滚动前调用；已展开则不动） */
	const ensureOpen = useCallback(
		(key: string) => {
			if (filtering) {
				setFilterCollapsed((s) => {
					if (!s.has(key)) return s;
					const n = new Set(s);
					n.delete(key);
					return n;
				});
				return;
			}
			if (folded(key)) toggle(key);
		},
		[filtering, folded, toggle],
	);
	const collapseAll = useCallback(() => {
		const all = new Set([...groups.map((g) => g.cwd + g.kind), ARCHIVED_KEY]);
		if (filtering) {
			setFilterCollapsed(all);
			return;
		}
		// 显式展开让位（一键全折语义，自动组随显式折叠一起收上）
		setCollapsed(all);
		setAutoOpened(new Set<string>());
	}, [filtering, groups]);
	const expandAll = useCallback(() => {
		if (filtering) {
			setFilterCollapsed(new Set<string>());
			return;
		}
		// 自动折叠组记显式展开（否则立即折回）
		setCollapsed(new Set<string>());
		setAutoOpened(autoFoldKeys);
	}, [filtering, autoFoldKeys]);
	return { active, toggle, ensureOpen, collapseAll, expandAll };
}
