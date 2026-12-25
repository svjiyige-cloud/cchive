import { useEffect } from "react";
import type { ActiveView } from "@/lib/types";

/**
 * ⌘N 全局快捷键：任意位置（含当前会话输入框内）立即在当前目录新建会话。
 * 新会话 key 是新 UUID，ChatComposer 的 view.key effect 会自动把光标落回输入框。
 */
export function useNewSessionShortcut(
	viewRef: { current: ActiveView | null },
	newSession: (cwd: string) => void,
) {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "n" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
			const v = viewRef.current;
			if (!v) return; // 列表页无「当前目录」参照，不响应
			e.preventDefault();
			newSession(v.cwd);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [viewRef, newSession]);
}
