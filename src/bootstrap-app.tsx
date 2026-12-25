// ─── 主应用启动（非 #/download 路径）───
// 原 main.tsx 的全部启动逻辑搬到这里，按需 import（main.tsx 里动态加载）：
// 公开下载页只需要自己的 lazy chunk，不背主应用与 Tauri 数据面。
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import TerminalStandalone from "@/components/TerminalStandalone";
import { call, initIpc, startAnnounceLoop } from "@/lib/ipc";
import { installExternalLinkHandler } from "@/lib/openExternal";
import { I18nProvider, tCurrent } from "@/i18n";

// ---- UI 驱动通道：MCP/HTTP 在本 webview 执行 JS 并回传结果（自动化测试用）----
(window as unknown as Record<string, unknown>).__cchiveCall = async (
	id: string,
	code: string,
	url: string,
) => {
	let result: unknown = null;
	let error: string | null = null;
	try {
		result = await (0, eval)(code);
	} catch (e) {
		error = e instanceof Error ? (e.stack ?? e.message) : String(e);
	}
	try {
		await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				op: "eval_result",
				args: { id, result: result === undefined ? null : result, error },
			}),
		});
	} catch {
		/* 回传失败则 ui_call 超时 */
	}
};

// ---- 前端错误全量上报到 Rust 侧 dev 日志（黑屏问题的线索来源）----
function report(level: string, args: unknown[]) {
	const fmt = (a: unknown): string => {
		if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ""}`;
		if (typeof a === "object") {
			try {
				return JSON.stringify(a);
			} catch {
				return String(a);
			}
		}
		return String(a);
	};
	// console.error("%o", err) 之类：格式串没意义，直接拼全部实参
	const msg = args.map(fmt).join(" | ").replace(/%[osdif]/g, "");
	call("js_log", { level, msg }).catch(() => {});
}
window.addEventListener("error", (e) =>
	report("error", [`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`, e.error]),
);
window.addEventListener("unhandledrejection", (e) => report("unhandled", [e.reason]));
const origError = console.error.bind(console);
console.error = (...a: unknown[]) => {
	report("console.error", a);
	origError(...a);
};
const origWarn = console.warn.bind(console);
console.warn = (...a: unknown[]) => {
	report("console.warn", a);
	origWarn(...a);
};

// ---- React 崩溃兜底：红底白字、可复制、可关闭 ----
// 关闭＝整树重挂（onReset → 外层换 key）：只清 error 会用旧 hooks state
// 渲染同一崩点，错误立刻复发——移动端「关闭按钮没用」实录（undefined 进
// state 后 useMemo .find 每帧必抛）。重挂即全部 state 归零重新拉数据
class ErrorBoundary extends React.Component<
	{ children: React.ReactNode; onReset?: () => void },
	{ error: Error | null; copyOk: boolean }
> {
	state = { error: null as Error | null, copyOk: false };
	static getDerivedStateFromError(error: Error) {
		return { error };
	}
	componentDidCatch(error: Error, info: React.ErrorInfo) {
		report("react", [error, info.componentStack]);
	}
	copyTimer: ReturnType<typeof setTimeout> | null = null;
	componentWillUnmount() {
		if (this.copyTimer) clearTimeout(this.copyTimer);
	}
	render() {
		if (!this.state.error) return this.props.children;
		const err = this.state.error;
		const copy = () => {
			navigator.clipboard
				.writeText(`${err.name}: ${err.message}\n\n${err.stack ?? ""}`)
				.then(() => {
					this.setState({ copyOk: true });
					if (this.copyTimer) clearTimeout(this.copyTimer);
					this.copyTimer = setTimeout(() => this.setState({ copyOk: false }), 1500);
				})
				.catch(() => {});
		};
		const btn: React.CSSProperties = {
			background: "rgba(255,255,255,0.16)",
			color: "#fff",
			border: "none",
			borderRadius: 8,
			padding: "5px 12px",
			fontSize: 12,
			cursor: "pointer",
		};
		return (
			<div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
				{/* 上部留空（界面已不可用），错误只占底部 */}
				<div style={{ flex: 1, background: "#faf9f5" }} />
				<div
					style={{
						background: "#b3261e",
						color: "#fff",
						fontFamily: "ui-monospace, Menlo, monospace",
						padding: "16px 20px",
						maxHeight: "38vh",
						overflow: "auto",
						userSelect: "text",
						boxShadow: "0 -8px 24px rgba(0,0,0,0.25)",
					}}
				>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							gap: 10,
							marginBottom: 10,
						}}
					>
						<strong style={{ fontSize: 13 }}>{tCurrent("common.uiError")}</strong>
						<span
							style={{
								flex: 1,
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap",
								fontSize: 12,
								opacity: 0.9,
							}}
						>
							{err.message}
						</span>
						<button type="button" style={btn} onClick={copy}>
							{this.state.copyOk
								? tCurrent("common.copied")
								: tCurrent("common.copyError")}
						</button>
						<button
							type="button"
							style={btn}
							onClick={() => this.props.onReset?.()}
						>
							{tCurrent("common.close")}
						</button>
					</div>
					<pre
						style={{
							whiteSpace: "pre-wrap",
							wordBreak: "break-all",
							fontSize: 11.5,
							lineHeight: 1.65,
							margin: 0,
						}}
					>
						{err.stack ?? String(err)}
					</pre>
				</div>
			</div>
		);
	}
}

/** 挂载主应用（#/term 独立终端窗与主窗共用同一入口） */
export function mountApp() {
	// markdown 外链交系统浏览器（WebView 内导航会顶掉应用界面）
	installExternalLinkHandler();
	// 先判定运行形态（desktop 直连／mobile 远程）再挂载：App 首帧即拿到正确
	// 模式，远程 SSE 也在此建立。失败不阻塞渲染（按本地模式兜底）。
	// #/term＝独立终端窗口（全局快捷键唤起，Rust 动态建窗走同一入口）
	initIpc().finally(() => {
		// Mac 端：远程地址 announce 心跳（手机断连自愈的地址源）
		startAnnounceLoop();
		const isTermWin = window.location.hash.startsWith("#/term");
		/** 关闭报错＝重挂整树（ErrorBoundary 换 key，state 全归零） */
		const Root = () => {
			const [resetKey, setResetKey] = React.useState(0);
			return (
				// I18nProvider 在 ErrorBoundary 外：两个入口（主窗／#/term 终端窗）
				// 同一渲染树都吃语言上下文；崩溃兜底文案走 tCurrent（模块快照）
				<I18nProvider>
					<ErrorBoundary key={resetKey} onReset={() => setResetKey((k) => k + 1)}>
						{isTermWin ? <TerminalStandalone /> : <App />}
					</ErrorBoundary>
				</I18nProvider>
			);
		};
		ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
			<React.StrictMode>
				<Root />
			</React.StrictMode>,
		);
	});
}
