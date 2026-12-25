// 下载落地页入口（lazy chunk 的默认导出）：自带 I18nProvider 与兜底边界——
// 入口分流（main.tsx）只负责把这一块拉起来，不装载主应用／data 面。
// 边界同时兜住两类失败：chunk 加载失败（离线/资源损坏，React.lazy 会抛）
// 与页面渲染异常——公开页宁可给重试按钮，也不能白屏。
import React from "react";
import { I18nProvider, tCurrent } from "@/i18n";
import { DownloadLanding } from "./DownloadLanding";

class LandingBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	componentDidCatch(error: Error) {
		console.error("[download] landing failed", error);
	}
	render() {
		if (!this.state.failed) return this.props.children;
		return (
			<div className="flex h-full flex-col items-center justify-center gap-3 bg-background px-6 text-center text-sm text-muted-foreground">
				<p>{tCurrent("landing.loadFail")}</p>
				<button
					type="button"
					onClick={() => window.location.reload()}
					className="rounded-xl border px-4 py-2 text-foreground transition hover:bg-muted"
				>
					{tCurrent("landing.retry")}
				</button>
			</div>
		);
	}
}

export default function DownloadRoot() {
	return (
		<LandingBoundary>
			<I18nProvider>
				<DownloadLanding />
			</I18nProvider>
		</LandingBoundary>
	);
}
