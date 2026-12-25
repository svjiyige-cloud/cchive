/**
 * 集成终端会话管理（xterm 封装）：
 * - 会话注册表是模块级 Map：组件卸载只摘 DOM，term 实例与 PTY 存活
 *   （会话面板切走再切回内容还在的根基）；显式销毁只走 closeSession
 * - 事件订阅绑定会话而非组件：切走期间输出仍持续写入 term buffer，
 *   不丢数据；exit 经 onExit 回调集通知在场组件
 * - 主题跟随 documentElement 的 .dark（MutationObserver，模块级单例）
 */
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { call, sub } from "@/lib/ipc";

/** term://evt 信封（Rust term.rs） */
interface TermEvt {
	id: string;
	kind: "out" | "exit";
	data: string | { code: number };
}

const FONT =
	'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

/** 暗色背景与 NSWindow 首帧色 #0c0c0d 三层同色（窗口/webview/终端无闪） */
const DARK = {
	background: "#0c0c0d",
	foreground: "#e8e8e8",
	cursor: "#e8e8e8",
	selectionBackground: "#3daee966",
	black: "#1e1e1e",
	red: "#f14c4c",
	green: "#23d18b",
	yellow: "#f5f543",
	blue: "#3b8eea",
	magenta: "#d670d6",
	cyan: "#29b8db",
	white: "#e5e5e5",
	brightBlack: "#666669",
	brightRed: "#ff6e6e",
	brightGreen: "#4ce68c",
	brightYellow: "#ffde6a",
	brightBlue: "#61afef",
	brightMagenta: "#e18ce1",
	brightCyan: "#55d7e8",
	brightWhite: "#ffffff",
};
const LIGHT = {
	background: "#fbfbfa",
	foreground: "#24292f",
	cursor: "#24292f",
	selectionBackground: "#0969da33",
	black: "#24292f",
	red: "#d1242f",
	green: "#1a7f37",
	yellow: "#9a6700",
	blue: "#0969da",
	magenta: "#8250df",
	cyan: "#1b7c83",
	white: "#6e7781",
	brightBlack: "#8c959f",
	brightRed: "#cf222e",
	brightGreen: "#116329",
	brightYellow: "#4d2d00",
	brightBlue: "#0550ae",
	brightMagenta: "#682d8f",
	brightCyan: "#0d7782",
	brightWhite: "#f6f8fa",
};

export interface TermSession {
	id: string;
	cwd: string;
	term: Terminal;
	fit: FitAddon;
	/** shell 是否存活（exit 事件置 false） */
	alive: boolean;
	/** term_create 已发过（幂等标记，配合 Rust 侧同判定） */
	ptyStarted: boolean;
	/** 最近一次同步给 PTY 的尺寸（fit 后变化才调 term_resize） */
	lastCols: number;
	lastRows: number;
	unsub: (() => void) | null;
	/** exit 通知（在场组件刷新浮层；卸载中的组件自动缺席） */
	onExit: Set<() => void>;
}

const sessions = new Map<string, TermSession>();

const isDark = () =>
	document.documentElement.classList.contains("dark");

// 主题跟随：模块级单例，一次观察 documentElement.class，广播给全部会话
let themeWatcher: MutationObserver | null = null;
function ensureThemeWatcher() {
	if (themeWatcher) return;
	const apply = () => {
		const t = isDark() ? DARK : LIGHT;
		for (const s of sessions.values()) s.term.options.theme = t;
	};
	themeWatcher = new MutationObserver(apply);
	themeWatcher.observe(document.documentElement, {
		attributes: true,
		attributeFilter: ["class"],
	});
}

function createSession(id: string, cwd: string): TermSession {
	const s: TermSession = {
		id,
		cwd,
		term: new Terminal({
			fontFamily: FONT,
			fontSize: 13,
			scrollback: 5000,
			cursorBlink: true,
			// WKWebView 用默认 DOM 渲染器（canvas/webgl addon 不引入）
			theme: isDark() ? DARK : LIGHT,
		}),
		fit: new FitAddon(),
		alive: true,
		ptyStarted: false,
		lastCols: 0,
		lastRows: 0,
		unsub: null,
		onExit: new Set(),
	};
	s.term.loadAddon(s.fit);
	// 键盘输入直达 PTY（xterm onData 已是完整 UTF-8 字符串）
	s.term.onData((d) => {
		call("term_write", { id, data: d }).catch(() => {});
	});
	// 订阅绑定会话生命周期：切走期间输出继续进 buffer，不丢数据
	sub<TermEvt>("term://evt", (p) => {
		if (p.id !== id) return;
		if (p.kind === "out") {
			s.term.write(p.data as string);
		} else {
			s.alive = false;
			s.onExit.forEach((cb) => cb());
		}
	}).then((un) => {
		if (sessions.get(id) === s) s.unsub = un;
		else un();
	});
	sessions.set(id, s);
	ensureThemeWatcher();
	return s;
}

/** 显式销毁一个终端（kill PTY + dispose + 退订） */
export function closeSession(id: string) {
	const s = sessions.get(id);
	if (!s) return;
	sessions.delete(id);
	s.unsub?.();
	s.term.dispose();
	call("term_kill", { id }).catch(() => {});
}

/** 关面板时全清：切过多个会话后旧 shell 不隐形滞留 */
export function closeAllSessions() {
	for (const id of [...sessions.keys()]) closeSession(id);
}

/**
 * 终端会话 hook。id 即 Rust 侧 PTY id（会话面板＝view.key，独立窗口＝
 * "termwin"）；幂等：同 id 重挂复用既有会话。
 */
export function useTerminal(opts: { id: string; cwd: string }): {
	containerRef: React.RefObject<HTMLDivElement | null>;
	session: TermSession | null;
	exited: boolean;
	/** 杀掉重开（exit 浮层的「重新开始」） */
	restart: () => void;
} {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const [session, setSession] = useState<TermSession | null>(null);
	const [exited, setExited] = useState(false);
	const [nonce, setNonce] = useState(0);

	useEffect(() => {
		const container = containerRef.current;
		if (!container || !opts.id) return; // 空占位 id（设置未到齐）不建会话
		const s = sessions.get(opts.id) ?? createSession(opts.id, opts.cwd);
		// 复用既有会话时 cwd 以创建时为准（PTY 已 cd 在那个目录）
		s.term.open(container);
		s.fit.fit();
		if (!s.ptyStarted) {
			s.ptyStarted = true;
			// 起始尺寸即正确：openpty 用 term 实测值，无 resize 闪动
			call("term_create", {
				id: opts.id,
				cwd: opts.cwd,
				cols: s.term.cols,
				rows: s.term.rows,
			}).catch((e) => s.term.write(`\r\n终端启动失败：${String(e)}\r\n`));
		}
		setSession(s);
		setExited(!s.alive);
		const onExit = () => setExited(true);
		s.onExit.add(onExit);

		// 容器尺寸变化 → fit → 尺寸真变了才通知 PTY（rAF 合帧去抖）
		let raf = 0;
		const ro = new ResizeObserver(() => {
			if (raf) cancelAnimationFrame(raf);
			raf = requestAnimationFrame(() => {
				raf = 0;
				try {
					s.fit.fit();
				} catch {
					return; // 容器 0 尺寸（卸载中）等，忽略
				}
				if (s.term.cols !== s.lastCols || s.term.rows !== s.lastRows) {
					s.lastCols = s.term.cols;
					s.lastRows = s.term.rows;
					call("term_resize", {
						id: opts.id,
						cols: s.term.cols,
						rows: s.term.rows,
					}).catch(() => {});
				}
			});
		});
		ro.observe(container);
		return () => {
			s.onExit.delete(onExit);
			if (raf) cancelAnimationFrame(raf);
			ro.disconnect();
			// 只摘监听：会话与 PTY 存活（保活分界线，销毁走 closeSession）
		};
	}, [opts.id, opts.cwd, nonce]);

	return {
		containerRef,
		session,
		exited,
		restart: () => {
			closeSession(opts.id);
			setExited(false);
			setNonce((n) => n + 1);
		},
	};
}
