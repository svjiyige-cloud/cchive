import { useCallback, useEffect, useRef, useState } from "react";
import type { ActiveView } from "@/lib/types";

/** 切换历史上限：防无限增长，远超「快速切回」的实际伸手范围 */
const HIST_MAX = 50;

/**
 * 会话切换历史（浏览器式 back/forward，2026-11-17）：
 * 侧栏／⌘K 面板／托盘／通知横幅切走会话前，当前视图快照压入后退栈；
 * ⌘[ / ⌘]（Ctrl+[ / ]）、Alt+←/→（仅非编辑焦点——mac 输入框里 ⌥← 是词导航，
 * 不抢）在栈间回放，头部另有按钮入口（窄屏保留＝触屏路径）。
 *
 * 栈存 ActiveView 快照且回放保原 key——ChatComposer 草稿与队列映射都以
 * view.key 为键，回放同 key 即找回打了一半的输入。快照会被 view 变化
 * 同步刷新（见下 sync effect）：新会话占位（sessionId=null）落盘后 init
 * 写回真实 id，栈内旧快照若不跟着长出 sessionId，回放会把已存在的会话
 * 打回「新会话」态（首条消息分叉出第二个 cc 进程）。
 *
 * 列表态（view=null）不入栈：窄屏「返回列表」侧栏就在手边，无需历史兜底。
 */
export function useViewHistory(
	view: ActiveView | null,
	viewRef: { current: ActiveView | null },
	loadView: (v: ActiveView) => void,
) {
	const [histBack, setHistBack] = useState<ActiveView[]>([]);
	const [histFwd, setHistFwd] = useState<ActiveView[]>([]);
	// ref 镜像：navBack 等操作里读最新栈而不依赖重渲时序（连按两下不等
	// 渲染也要读到弹栈后的值）；渲染时 state 覆盖回写，两通道始终一致
	const backRef = useRef<ActiveView[]>([]);
	const fwdRef = useRef<ActiveView[]>([]);
	backRef.current = histBack;
	fwdRef.current = histFwd;

	// 快照刷新：当前 view 的 key 若已在栈里（回放过／占位会话转正），
	// 把 sessionId/file/title 的最新值写回栈内条目
	useEffect(() => {
		if (!view) return;
		const patch = (arr: ActiveView[]) =>
			arr.some((x) => x.key === view.key)
				? arr.map((x) => (x.key === view.key ? { ...x, sessionId: view.sessionId, file: view.file, title: view.title, cwd: view.cwd } : x))
				: arr;
		setHistBack(patch);
		setHistFwd(patch);
	}, [view]);

	/** 切走前记录当前视图（null 列表态不入栈；与栈顶同 key 不重复压） */
	const pushHistory = useCallback((v: ActiveView | null) => {
		if (!v) return;
		setHistBack((b) => (b[b.length - 1]?.key === v.key ? b : [...b, v].slice(-HIST_MAX)));
	}, []);

	/** 开新分支（任何主动切换）清前进栈——浏览器语义 */
	const clearForward = useCallback(() => setHistFwd([]), []);

	const navBack = useCallback(() => {
		const b = backRef.current;
		const target = b[b.length - 1];
		if (!target) return;
		const cur = viewRef.current;
		backRef.current = b.slice(0, -1);
		setHistBack(backRef.current);
		if (cur) {
			fwdRef.current = [...fwdRef.current, cur].slice(-HIST_MAX);
			setHistFwd(fwdRef.current);
		}
		loadView({ ...target });
	}, [viewRef, loadView]);

	const navFwd = useCallback(() => {
		const f = fwdRef.current;
		const target = f[f.length - 1];
		if (!target) return;
		const cur = viewRef.current;
		fwdRef.current = f.slice(0, -1);
		setHistFwd(fwdRef.current);
		if (cur) {
			backRef.current = [...backRef.current, cur].slice(-HIST_MAX);
			setHistBack(backRef.current);
		}
		loadView({ ...target });
	}, [viewRef, loadView]);

	// 快捷键：⌘[ / ⌘]（Windows Ctrl+[ / ]）全局；Alt+←/→ 只在非编辑焦点
	// 响应（textarea 的 ⌥← 是词跳，抢占会破坏输入体验）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const mod = e.metaKey || e.ctrlKey;
			if (mod && !e.shiftKey && !e.altKey && (e.key === "[" || e.key === "]")) {
				e.preventDefault();
				(e.key === "[" ? navBack : navFwd)();
				return;
			}
			if (e.altKey && !mod && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
				const el = e.target as HTMLElement | null;
				if (el?.closest?.('input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
				e.preventDefault();
				(e.key === "ArrowLeft" ? navBack : navFwd)();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [navBack, navFwd]);

	return { histBack, histFwd, pushHistory, clearForward, navBack, navFwd };
}
