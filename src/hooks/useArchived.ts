import { useCallback, useEffect } from "react";
import type { SideGroup } from "@/components/Sidebar";
import type { SessionMeta } from "@/lib/types";
import { call } from "@/lib/ipc";

/**
 * 归档操作层：集合的单一数据源在 Rust（~/.claude/cchive.json 的 archived），
 * 侧栏拆分（groups/archived）由 side_groups 载荷带回（useFeed 维护）。
 * 这里只负责写操作＋乐观挪动（归档即从分组移进归档区、恢复反之），
 * archived_changed 事件触发 useFeed 重扫校准；mcp 等外部入口同样走该事件。
 */
export function useArchived(
	groups: SideGroup[],
	archivedSessions: SessionMeta[],
	setGroups: (g: SideGroup[]) => void,
	setArchivedSessions: (s: SessionMeta[]) => void,
	refreshAll: () => void,
	showToast: (t: string) => void,
) {
	// 旧 localStorage 归档标记一次性迁移到 Rust（迁完即清；幂等）
	useEffect(() => {
		let legacy: string[] = [];
		try {
			legacy = JSON.parse(localStorage.getItem("cchive-archived") || "[]") as string[];
		} catch {
			legacy = [];
		}
		if (!legacy.length) return;
		localStorage.removeItem("cchive-archived");
		call<string[]>("set_archived", { ids: legacy, archived: true })
			.then(() => refreshAll())
			.catch(() => {});
	}, [refreshAll]);

	// stoppedProc：归档的会话进程还活着、由调用方（App）先行终止——toast 口径不同
	const archive = useCallback(
		(id: string, stoppedProc = false) => {
			// 乐观挪动：该会话 meta 从分组移进归档区顶部；事件重扫随后校准。
			// 嵌套视图（设备子分组／子目录条目）同步滤掉，防归档区＋组内双显
			const moved = groups.flatMap((g) => g.sessions).find((s) => s.id === id);
			setGroups(
				groups
					.map((g) => ({
						...g,
						sessions: g.sessions.filter((s) => s.id !== id),
						devices: g.devices
							?.map((d) => ({ ...d, sessions: d.sessions.filter((s) => s.id !== id) }))
							.filter((d) => d.sessions.length > 0),
						children: g.children
							?.map((c) => ({ ...c, sessions: c.sessions.filter((s) => s.id !== id) }))
							.filter((c) => c.sessions.length > 0),
					}))
					.filter((g) => g.sessions.length > 0),
			);
			if (moved && !archivedSessions.some((s) => s.id === id)) {
				setArchivedSessions([moved, ...archivedSessions]);
			}
			call<string[]>("set_archived", { ids: [id], archived: true }).catch((e) => {
				showToast(`归档失败: ${String(e)}`);
				refreshAll(); // 失败回滚乐观态
			});
			showToast(
				stoppedProc
					? "已归档并终止进程（记录保留，侧栏不再显示）"
					: "已归档（记录保留，侧栏不再显示）",
			);
		},
		[groups, archivedSessions, setGroups, setArchivedSessions, refreshAll, showToast],
	);

	const unarchive = useCallback(
		(id: string) => {
			// 恢复的会话回哪个分组由重扫决定（本地无目录结构信息），乐观只做移出归档区
			setArchivedSessions(archivedSessions.filter((s) => s.id !== id));
			call<string[]>("set_archived", { ids: [id], archived: false })
				.then(() => refreshAll())
				.catch(() => {});
		},
		[archivedSessions, setArchivedSessions, refreshAll],
	);

	// 一键清除归档：keep = 清标记全部回侧栏；delete = 记录移回收站（7 天可恢复）
	const clearArchive = useCallback(
		async (mode: "keep" | "delete") => {
			const ids = archivedSessions.map((s) => s.id);
			if (mode === "keep") {
				setArchivedSessions([]);
				await call("set_archived", { ids, archived: false }).catch(() => {});
				refreshAll();
				showToast("已全部恢复到侧栏");
				return;
			}
			const files = archivedSessions.filter((s) => s.file).map((s) => s.file);
			try {
				await call("trash_sessions", { files });
				// 标记一并清空（含记录已不存在的孤儿标记）
				await call("set_archived", { ids, archived: false });
				setArchivedSessions([]);
				showToast(`已彻底删除 ${files.length} 个归档（回收站 7 天内可恢复）`);
				refreshAll();
			} catch (e) {
				showToast(`删除失败: ${String(e)}`);
			}
		},
		[archivedSessions, setArchivedSessions, refreshAll, showToast],
	);

	return { archive, unarchive, clearArchive };
}
