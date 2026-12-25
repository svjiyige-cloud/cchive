/**
 * 会话底部终端面板：
 * - 顶部 4px 拖拽条调高度（Sidebar.startDrag 的垂直反向版：往下拖变小），
 *   高度持久化 localStorage
 * - termKey 即 Rust PTY id（view.key）；每会话独立实例，切走再切回
 *   内容还在（useTerminal 的会话注册表保活）
 * - WKWebView 约束：本组件整体由父级条件渲染（显隐不用 opacity）
 */
import { useRef, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import { useTerminal } from "@/hooks/useTerminal";
import { Button } from "@/components/ui/button";

const LS_HEIGHT = "cchive-term-height";
const MIN_H = 160;

function readHeight(): number {
	const v = Number(localStorage.getItem(LS_HEIGHT));
	if (!Number.isFinite(v)) return 280;
	// 读时同 clamp：窗口此后变小/脏数据不至把面板顶爆
	return Math.min(Math.max(v, MIN_H), Math.floor(window.innerHeight * 0.7));
}

export default function TerminalPanel({
	termKey,
	cwd,
	onClose,
}: {
	termKey: string;
	cwd: string;
	onClose: () => void;
}) {
	const [height, setHeight] = useState(readHeight);
	const dragRef = useRef<{ y: number; h: number } | null>(null);
	const { containerRef, exited, restart } = useTerminal({ id: termKey, cwd });

	const startDrag = (e: React.PointerEvent) => {
		e.preventDefault();
		dragRef.current = { y: e.clientY, h: height };
		let latest = height; // 拖拽终值：up 时落盘（闭包里的 height 是拖前旧值）
		const move = (ev: PointerEvent) => {
			const d = dragRef.current;
			if (!d) return;
			const h = Math.min(
				Math.floor(window.innerHeight * 0.7),
				Math.max(MIN_H, d.h - (ev.clientY - d.y)),
			);
			latest = h;
			setHeight(h);
		};
		const up = () => {
			dragRef.current = null;
			localStorage.setItem(LS_HEIGHT, String(latest));
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	};

	return (
		<div
			className="relative flex shrink-0 flex-col border-t border-border/70 bg-background"
			style={{ height }}
		>
			{/* 拖拽条：面板顶缘，row-resize */}
			<div
				className="absolute inset-x-0 top-0 z-10 h-1 -translate-y-1/2 cursor-row-resize"
				onPointerDown={startDrag}
			/>
			<div className="flex h-8 shrink-0 items-center gap-2 px-3 select-none">
				<span className="text-[11px] font-medium text-muted-foreground">终端</span>
				<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground/70">
					{cwd.replace(/^\/Users\/[^/]+/, "~")}
				</span>
				<Button variant="ghost" size="icon-sm" title="关闭终端" onClick={onClose}>
					<X className="size-4" />
				</Button>
			</div>
			{/* xterm 挂载点：flex-1 让 FitAddon 拿到正确可用尺寸 */}
			<div ref={containerRef} className="min-h-0 flex-1 px-2 pb-2" />
			{exited && (
				<div className="absolute inset-0 top-8 flex items-center justify-center bg-background/95">
					<div className="flex items-center gap-3 text-[12px] text-muted-foreground">
						进程已退出
						<Button variant="outline" size="sm" onClick={restart}>
							<RotateCcw className="size-3.5" />
							重新开始
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}
