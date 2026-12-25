import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ActiveView, AskQuestion, PermReq } from "@/lib/types";
import { call } from "@/lib/ipc";
import { tCurrent } from "@/i18n";

/** 权限/提问应答 + 挂起恢复：乐观清卡 + 失败恢复（ask 的答案没送达必须可重试） */
export function usePermActions(
	view: ActiveView | null,
	setPerms: Dispatch<SetStateAction<PermReq[]>>,
	showToast: (t: string) => void,
	viewKeyRef: RefObject<string | null>,
) {
	/** 恢复挂起的权限/提问卡片：切走期间事件被 viewKey 过滤丢弃，
	 * 后端 perms 仍挂着（reaper 挂起回收）——不恢复就是永久死锁 */
	const restorePending = useCallback(
		(metaId: string) => {
			call<PermReq[]>("pending_requests", { key: metaId })
				.then((ps) => {
					if (viewKeyRef.current !== metaId || !ps.length) return; // 竞态：已切走则弃
					const mapped = ps.map((d) =>
						d.kind === "ask"
							? {
									...d,
									questions: (d.input as { questions?: AskQuestion[] })?.questions ?? [],
								}
							: d,
					);
					// 按 id 去重合并：invoke 往返窗口事件流可能已先追加同 id 卡片
					setPerms((cur) => {
						const ids = new Set(cur.map((x) => x.id));
						return [...cur, ...mapped.filter((x) => !ids.has(x.id))];
					});
				})
				.catch(() => {});
		},
		[setPerms, viewKeyRef],
	);

	const respondPerm = useCallback(
		async (id: string, allow: boolean) => {
			if (!view) return;
			setPerms((p) => p.filter((x) => x.id !== id));
			await call("respond_permission", {
				key: view.key,
				requestId: id,
				allow,
			}).catch((e) => console.error(e));
		},
		[view, setPerms],
	);

	const respondAsk = useCallback(
		async (p: PermReq, answers: Record<string, string>, response?: string) => {
			if (!view) return;
			setPerms((ps) => ps.filter((x) => x.id !== p.id));
			try {
				await call("respond_ask", {
					key: view.key,
					requestId: p.id,
					answers,
					response: response ?? null,
				});
			} catch (e) {
				// 提交失败放回卡片：卡片已乐观消失而模型没收到答案，必须可重试
				setPerms((ps) => (ps.some((x) => x.id === p.id) ? ps : [...ps, p]));
				showToast(tCurrent("lib.submitFail", { err: String(e) }));
			}
		},
		[view, setPerms, showToast],
	);

	return { respondPerm, respondAsk, restorePending };
}
