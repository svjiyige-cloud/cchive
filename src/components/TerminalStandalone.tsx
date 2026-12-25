/**
 * 独立终端窗口（#/term）：全局快捷键唤起的小窗形态。
 * - 起始目录来自 Rust 设置（cchive-term.json：配置值 → ~/dev → $HOME），
 *   加载期间空白（窗口底色已三层对齐，无闪）
 * - id 固定 "termwin"：红灯关窗由 Rust CloseRequested 杀 PTY；快捷键
 *   toggle 的隐藏路径不经关窗，shell 与内容都活着
 */
import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useTerminal } from "@/hooks/useTerminal";
import { call } from "@/lib/ipc";
import { Button } from "@/components/ui/button";

interface TermSettings {
	shortcut: string;
	dir: string;
	effectiveDir: string;
}

export default function TerminalStandalone() {
	const [settings, setSettings] = useState<TermSettings | null>(null);
	const { containerRef, exited, restart } = useTerminal({
		// settings 未到齐前 id 用空串占位：不建 PTY（cwd 未知），effect 等
		// effectiveDir 就绪后再以真实 id 跑
		id: settings ? "termwin" : "",
		cwd: settings?.effectiveDir ?? "",
	});
	useEffect(() => {
		call<TermSettings>("term_get_settings")
			.then(setSettings)
			.catch(() => {
				// 拿不到设置也要能用：cwd 空串在 Rust 侧兜底 $HOME
				setSettings({ shortcut: "", dir: "", effectiveDir: "" });
			});
	}, []);

	return (
		<div className="flex h-dvh w-full flex-col bg-background">
			{/* 让位红绿灯（系统默认 titlebar，非 Overlay 也留呼吸感） */}
			<div className="h-7 shrink-0" />
			<div className="relative min-h-0 flex-1 px-2 pb-2">
				<div ref={containerRef} className="h-full w-full" />
				{exited && (
					<div className="absolute inset-0 flex items-center justify-center bg-background/95">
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
		</div>
	);
}
