/**
 * 设置弹窗「应用更新」区。桌面状态单一来源在 Rust（src-tauri/src/updater.rs）
 * 经 src/lib/updater.ts 订阅广播：
 * - 桌面＝完整流程：当前版本、检查按钮、新版本提示（notes 逐行）、下载进度、
 *   一键「立即更新」（下载→校验→安装→自动重启，全在 Rust 侧）。
 * - Android WebView（本地 app）＝应用内更新（src/lib/updaterMobile.ts 自制
 *   链路：manifest 比对 → APK 预下载 → 唤系统安装器，2026-10-13）。
 * - 远程（浏览器/其他面板）＝只读展示 Mac 桌面端的当前与最新版本——更新
 *   主体在桌面端（app_info op，不触发检查／安装）。
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { call, ipcMode, ipcRuntime } from "@/lib/ipc";
import { onUpdate, type UpdateState } from "@/lib/updater";
import {
	checkMobileUpdate,
	installMobileUpdate,
	mobileUpdateInfo,
	mobileUpdateReady,
	onApkProgress,
	type ApkProgressState,
} from "@/lib/updaterMobile";

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

export function AppUpdateSection({ onToast }: { onToast: (t: string) => void }) {
	// 判定口径：Android WebView 本地 app（ipcRuntime=mobile）＝应用内更新——
	// 它配对后 ipcMode 也是 remote（数据连桌面），但不能据此判只读；浏览器
	// 远程面板才是只读展示桌面版本
	const isAndroid = ipcRuntime() === "mobile";
	const isRemote = ipcMode() === "remote" && !isAndroid;
	const [st, setSt] = useState<UpdateState | null>(null);
	const [busy, setBusy] = useState(false);
	// Android 应用内更新态（本地 state，不与桌面 Rust 状态机混流）
	const [mUpd, setMUpd] = useState(mobileUpdateInfo());
	const [mReady, setMReady] = useState(mobileUpdateReady());
	const [mProg, setMProg] = useState<ApkProgressState | null>(null);
	const [mStatus, setMStatus] = useState<"idle" | "uptodate" | "available" | "error">("idle");
	const [mErr, setMErr] = useState("");
	useEffect(() => onUpdate(setSt), []);
	useEffect(() => {
		if (!isAndroid) return;
		setTimeout(() => void mCheck(false), 4000); // 启动静默检查
		return onApkProgress((p) => setMProg(p));
	}, [isAndroid]);
	const mCheck = async (manual: boolean) => {
		if (busy) return;
		if (manual) setBusy(true);
		try {
			const has = await checkMobileUpdate();
			setMUpd(mobileUpdateInfo());
			setMReady(mobileUpdateReady());
			setMStatus(has ? "available" : "uptodate");
			setMErr("");
		} catch (e) {
			setMStatus("error");
			setMErr(String(e));
			if (manual) onToast(`检查更新失败：${String(e)}`);
		} finally {
			if (manual) setBusy(false);
		}
	};
	const mInstall = async () => {
		if (busy) return;
		setBusy(true);
		try {
			await installMobileUpdate();
			onToast("已唤起系统安装器——确认安装即可");
		} catch (e) {
			onToast(`更新失败：${String(e)}`);
		} finally {
			setBusy(false);
		}
	};

	const check = async () => {
		if (busy) return;
		setBusy(true);
		try {
			await call("updater_check");
		} catch (e) {
			onToast(`检查更新失败：${String(e)}`);
		} finally {
			setBusy(false);
		}
	};

	const install = async () => {
		if (busy) return;
		setBusy(true);
		try {
			// 成功路径不回头：安装后 app 自动重启——macOS Rust 侧
			// request_restart；Windows install() 启动安装器（装完 /R 自动
			// 重启）后进程 exit(0)，invoke 永不 settle。两平台的 installing
			// 态都由 Rust 侧 install 前广播，UI 停在「正在安装，即将重启…」
			await call("updater_install");
		} catch (e) {
			onToast(`更新失败：${String(e)}`);
			setBusy(false);
		}
	};

	if (isAndroid) {
		const downloading = mProg !== null;
		return (
			<section className="flex flex-col gap-0.5">
				<h3 className="text-[11px] font-medium text-muted-foreground">应用更新</h3>
				<div className="flex items-center justify-between gap-4 py-2 text-xs text-muted-foreground">
					<span>
						当前版本 v{__APP_VERSION__}
						{mStatus === "uptodate" && " · 已是最新"}
						{mStatus === "idle" && " · 启动后自动检查"}
						{mStatus === "error" && (mErr ? ` · ${mErr}` : " · 检查失败")}
					</span>
					<Button variant="outline" size="sm" disabled={busy} onClick={() => mCheck(true)}>
						{busy ? "检查中…" : "检查更新"}
					</Button>
				</div>
				{mUpd && (
					<div className="flex flex-col gap-2 rounded-md bg-muted/50 p-3">
						<div className="flex items-center justify-between gap-3 text-sm">
							<span>
								新版本 <span className="font-mono text-primary">v{mUpd.version}</span>
							</span>
							<Button size="sm" disabled={busy || downloading} onClick={mInstall}>
								{downloading
									? "下载中…"
									: mReady
										? "立即更新（已就绪）"
										: "立即更新"}
							</Button>
						</div>
						{mUpd.notes?.trim() ? (
							<div className="max-h-40 space-y-1 overflow-y-auto text-[13px] leading-6">
								{mUpd.notes
									.split("\n")
									.filter(Boolean)
									.map((line, i) => (
										<p key={i} className="flex gap-2">
											<span className="text-muted-foreground">·</span>
											<span>{line.replace(/^[-*]\s*/, "")}</span>
										</p>
									))}
							</div>
						) : null}
						{downloading && (
							<div aria-live="polite">
								<div className="h-1.5 overflow-hidden rounded-full bg-background">
									<div
										className="h-full rounded-full bg-primary transition-[width] duration-300"
										style={
											mProg.total
												? { width: `${Math.min(100, (mProg.loaded / mProg.total) * 100)}%` }
												: { width: "100%", opacity: 0.4 }
										}
									/>
								</div>
								<p className="mt-1 text-xs text-muted-foreground">
									{mProg.total ? `${mb(mProg.loaded)} / ${mb(mProg.total)}` : mb(mProg.loaded)}
									{mReady ? " · 已就绪" : " · 下载中…"}
								</p>
							</div>
						)}
					</div>
				)}
			</section>
		);
	}

	if (isRemote) {
		return (
			<section className="flex flex-col gap-0.5">
				<h3 className="text-[11px] font-medium text-muted-foreground">应用</h3>
				<div className="py-2 text-xs text-muted-foreground">
					桌面端版本 v{st?.current ?? "…"}
					{st?.latest
						? st.current === st.latest
							? " · 已是最新"
							: ` · 最新 v${st.latest}（请在 Mac 桌面端更新）`
						: ""}
				</div>
			</section>
		);
	}

	const status = st?.status ?? "idle";
	const available = status === "available" || status === "downloading" || status === "ready";
	const progress = status === "downloading" || status === "ready";
	return (
		<section className="flex flex-col gap-0.5">
			<h3 className="text-[11px] font-medium text-muted-foreground">应用更新</h3>
			<div className="flex items-center justify-between gap-4 py-2 text-xs text-muted-foreground">
				<span>
					当前版本 v{st?.current ?? "…"}
					{status === "uptodate" && " · 已是最新"}
					{status === "checking" && " · 正在检查…"}
					{status === "installing" && " · 正在安装，即将重启…"}
					{status === "error" && st?.error ? ` · ${st.error}` : ""}
				</span>
				{(status === "idle" || status === "uptodate" || status === "error") && (
					<Button variant="outline" size="sm" disabled={busy} onClick={check}>
						{busy ? "检查中…" : "检查更新"}
					</Button>
				)}
			</div>
			{available && st && (
				<div className="flex flex-col gap-2 rounded-md bg-muted/50 p-3">
					<div className="flex items-center justify-between gap-3 text-sm">
						<span>
							新版本 <span className="font-mono text-primary">v{st.latest}</span>
						</span>
						<Button size="sm" disabled={busy || progress} onClick={install}>
							{progress ? "下载中…" : "立即更新（将重启）"}
						</Button>
					</div>
					{st.notes?.trim() ? (
						<div className="max-h-40 space-y-1 overflow-y-auto text-[13px] leading-6">
							{st.notes
								.split("\n")
								.filter(Boolean)
								.map((line, i) => (
									<p key={i} className="flex gap-2">
										<span className="text-muted-foreground">·</span>
										<span>{line.replace(/^[-*]\s*/, "")}</span>
									</p>
								))}
						</div>
					) : (
						<p className="text-xs text-muted-foreground">（本次更新未附说明）</p>
					)}
					{progress && (
						<div aria-live="polite">
							{/* 总长未知（total=0）走不确定动画：填充条占满做呼吸感 */}
							<div className="h-1.5 overflow-hidden rounded-full bg-background">
								<div
									className="h-full rounded-full bg-primary transition-[width] duration-300"
									style={
										st.total
											? {
													width: `${Math.min(100, (st.downloaded / st.total) * 100)}%`,
												}
											: { width: "100%", opacity: 0.4 }
									}
								/>
							</div>
							<p className="mt-1 text-xs text-muted-foreground">
								{st.total ? `${mb(st.downloaded)} / ${mb(st.total)}` : mb(st.downloaded)}
								{status === "ready" ? " · 下载完成，正在安装…" : " · 下载中…"}
							</p>
						</div>
					)}
				</div>
			)}
		</section>
	);
}
