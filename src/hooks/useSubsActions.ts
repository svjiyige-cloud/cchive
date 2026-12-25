import { useCallback } from "react";
import type { PermissionMode } from "@/lib/types";
import { call } from "@/lib/ipc";
import { tCurrent } from "@/i18n";

/**
 * 订阅与数据操作的写侧（读侧在 useFeed）：
 * 订阅增删、会话进回收站、导入、重启唤醒——全是「invoke + 刷新 + toast」的薄编排。
 */
export function useSubsActions(
	refreshAll: () => void,
	showToast: (t: string) => void,
	permMode: PermissionMode,
) {
	// 订阅操作：全部 Rust 侧持久化，返回后刷新视图
	const saveDir = useCallback(
		async (cwd: string, sessionIds: string[]) => {
			await call("save_dir_sub", { cwd, sessionIds }).catch(console.error);
			// 目录以订阅方式管理后清掉残留 import 条目，避免同目录双分组
			await call("remove_import_group", { cwd }).catch(() => {});
			refreshAll();
		},
		[refreshAll],
	);
	const removeDir = useCallback(
		async (cwd: string) => {
			await call("remove_dir_sub", { cwd }).catch(console.error);
			refreshAll();
		},
		[refreshAll],
	);
	const removeImport = useCallback(
		async (id: string) => {
			await call("remove_import_sub", { id }).catch(console.error);
			refreshAll();
		},
		[refreshAll],
	);
	const removeImportGroup = useCallback(
		async (cwd: string) => {
			await call("remove_import_group", { cwd }).catch(console.error);
			refreshAll();
		},
		[refreshAll],
	);
	// 删除会话 → 回收站（~/.Trash/cchive，7 天后彻底清除）
	const trashSession = useCallback(
		async (file: string) => {
			try {
				await call("trash_sessions", { files: [file] });
				showToast(tCurrent("lib.trashed"));
				refreshAll();
			} catch (e) {
				console.error(e);
				showToast(tCurrent("lib.trashFail"));
			}
		},
		[refreshAll, showToast],
	);

	const importText = useCallback(
		async (text: string): Promise<{ ok: number; fail: string[] }> => {
			try {
				const r = await call<{ ok: number; fail: string[] }>("import_sessions", {
					text,
				});
				refreshAll();
				return r;
			} catch (e) {
				return { ok: 0, fail: [String(e)] };
			}
		},
		[refreshAll],
	);

	// 重启会话：在跑则先停再拉起（--resume），没跑则直接唤醒
	const restartSession = useCallback(
		async (id: string, cwd: string) => {
			showToast(tCurrent("lib.restarting"));
			await call("stop_session", { key: id }).catch(() => {});
			try {
				await call("start_session", {
					key: id,
					cwd,
					resume: id,
					permissionMode: permMode,
				});
				showToast(tCurrent("lib.resumed"));
			} catch (e) {
				showToast(tCurrent("lib.resumeFail", { err: String(e) }));
			}
		},
		[permMode, showToast],
	);

	return {
		saveDir,
		removeDir,
		removeImport,
		removeImportGroup,
		trashSession,
		importText,
		restartSession,
	};
}
