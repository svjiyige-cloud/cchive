// ─── 入口分流（#/download 公开下载页 vs 主应用）───
// 下载页是无需登录的公开落地页：**刻意不初始化 IPC／远程连接**，也不把主应用
// 打进首屏 bundle——这里先判 hash，命中才 lazy 拉起下载页自己的 chunk；其余
// 路径动态加载 bootstrap-app（原 main.tsx 全部启动逻辑）。
import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";

const el = document.getElementById("root") as HTMLElement;
/** 公开下载页（与桌面主窗 #/term 同款 hash 分流；#/download 后可带参数） */
const isDownload = window.location.hash.startsWith("#/download");

if (isDownload) {
	const DownloadRoot = React.lazy(() => import("@/features/download"));
	ReactDOM.createRoot(el).render(
		<React.StrictMode>
			<React.Suspense
				fallback={
					<div className="flex h-full items-center justify-center bg-background">
						<div className="cchive-boot-spin" />
					</div>
				}
			>
				<DownloadRoot />
			</React.Suspense>
		</React.StrictMode>,
	);
} else {
	// 主应用按需拉起（动态 import）：公开下载页不背 Tauri 数据面与主界面代码
	void import("./bootstrap-app")
		.then((m) => m.mountApp())
		.catch((e: unknown) => {
			// chunk 加载失败（离线/打包损坏）不要留白屏：给出可重试的兜底
			console.error(e);
			const zh = /^zh\b/i.test(navigator.language);
			el.innerHTML = `<div style="display:flex;height:100%;align-items:center;justify-content:center;flex-direction:column;gap:10px;font-family:system-ui;font-size:13px;color:#666"><span>${zh ? "界面加载失败" : "Failed to load the interface"}</span><button type="button" style="border:1px solid #ccc;border-radius:8px;padding:5px 14px;background:transparent;color:inherit;font:inherit;cursor:pointer">${zh ? "重试" : "Retry"}</button></div>`;
			el.querySelector("button")?.addEventListener("click", () => window.location.reload());
		});
}
