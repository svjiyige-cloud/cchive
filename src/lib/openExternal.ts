// 外链一律交系统浏览器（2026-11-08，collector_e619fa08）：
// WebView 内直接导航会顶掉应用界面，markdown（消息/总结/工具输出）里的
// http(s)/mailto 链接在 document 捕获阶段拦截，href 送 Rust open_external。
// 应用内会话深链（cchive://session/<sid>，Agent 帮找结果的直达链接）在同一
// 拦截点截获，转注册的回调（App 注入：导入侧栏＋打开会话）。
import { invoke } from "@tauri-apps/api/core";

/** 外部链接协议白名单（与 src-tauri/src/openlink.rs 同口径） */
export function isExternalHref(href: string): boolean {
	return /^(https?:|mailto:)/i.test(href.trim());
}

/** 应用内会话深链：cchive://session/<sid> */
export function sessionSidFromHref(href: string): string | null {
	const m = /^cchive:\/\/session\/([0-9a-f-]{8,64})/i.exec(href.trim());
	return m ? m[1] : null;
}

/** 会话深链回调（App 注册：导入＋打开）；未注册时点击静默忽略 */
let sessionLinkHandler: ((sid: string) => void) | null = null;

export function setSessionLinkHandler(fn: ((sid: string) => void) | null): void {
	sessionLinkHandler = fn;
}

/** 交系统默认程序打开；非 Tauri 环境（纯浏览器调试）回落 window.open */
export function openExternal(url: string): void {
	const target = url.trim();
	if (!isExternalHref(target)) return;
	invoke("open_external", { url: target }).catch(() => {
		window.open(target, "_blank", "noopener,noreferrer");
	});
}

/**
 * 全局安装一次：document 捕获阶段接管所有 <a href="http(s)|mailto:">
 * 的点击（含 Cmd/Ctrl＋点击与中键）。捕获阶段先于 React 的委托监听，
 * 组件层不会再拿到这个事件，也就不会误触发 WebView 导航。
 */
export function installExternalLinkHandler(): void {
	if (typeof document === "undefined") return;
	const w = window as unknown as { __cchiveExtLinks?: boolean };
	if (w.__cchiveExtLinks) return;
	w.__cchiveExtLinks = true;

	const onLink = (e: MouseEvent): void => {
		const el = e.target as Element | null;
		const a = el?.closest?.("a[href]") as HTMLAnchorElement | null;
		if (!a) return;
		const href = a.getAttribute("href") ?? "";
		const sid = sessionSidFromHref(href);
		if (sid) {
			e.preventDefault();
			e.stopPropagation();
			sessionLinkHandler?.(sid);
			return;
		}
		if (!isExternalHref(href)) return;
		e.preventDefault();
		e.stopPropagation();
		openExternal(href);
	};
	document.addEventListener("click", onLink, true);
	// 中键点击走 auxclick，不进 click
	document.addEventListener(
		"auxclick",
		(e) => {
			if (e.button === 1) onLink(e);
		},
		true,
	);
}
