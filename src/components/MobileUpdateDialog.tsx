/**
 * Android 更新弹窗（自 collector UpdateDialog 移植，2026-10-14）：
 * 首页空闲检查发现新版自动弹（useMobileUpdateCheck 按版本去重）；notes
 * 逐行展示；预下载进度常显（不等点击——后台下载 10s+ 期间弹窗零感知会被
 * 当「点了没反应」）；「立即更新」单飞复用预下载，resolve＝已唤起系统
 * 安装器（busy 必须复位——Android 不自动重启，确认在系统层）。
 *
 * 2026-10-28 修「弹窗外圈一大圈灰」（collector_5cdfa012）：原先自制
 * fixed inset-0 z-[70] 双层容器，自动弹出时会叠在用户已开的弹窗（Shell
 * z-50 的 bg-card 卡片等）上——背后卡片透出遮罩成灰框。改走项目标准
 * Dialog（Portal + 全屏 Backdrop + 单卡片），与其他弹窗同款形态。
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import {
	installMobileUpdate,
	mobileUpdateInfo,
	onApkProgress,
	type ApkProgressState,
} from "@/lib/updaterMobile";

const mb = (n: number) => `${(n / 1048576).toFixed(1)}`;

export function MobileUpdateDialog({ onClose }: { onClose: () => void }) {
	const info = mobileUpdateInfo();
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(false); // 安装器已唤起（系统层接管）
	const [err, setErr] = useState("");
	// 预下载进度常显（弹窗打开即订阅，下载完 updaterMobile 清进度收起条）
	const [dl, setDl] = useState<ApkProgressState | null>(null);
	useEffect(() => onApkProgress(setDl), []);

	const install = async () => {
		if (busy) return;
		setBusy(true);
		setErr("");
		setDone(false);
		try {
			await installMobileUpdate();
			setDone(true); // 已请求安装器：提示去系统层确认，busy 复位
		} catch (e) {
			setErr(String(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent title={`发现新版本 v${info?.version ?? "?"}`}>
				<div className="flex flex-col px-5 pb-5">
					<div className="max-h-[40vh] space-y-1 overflow-y-auto rounded-md bg-muted/50 p-3 text-[13px] leading-6">
						{(info?.notes ?? "").split("\n").filter(Boolean).map((line, i) => (
							<p key={i} className="flex gap-2">
								<span className="text-muted-foreground">·</span>
								<span>{line.replace(/^[-*]\s*/, "")}</span>
							</p>
						))}
						{!(info?.notes ?? "").trim() && (
							<p className="text-muted-foreground">（本次更新未附说明）</p>
						)}
					</div>
					{err && <p className="mt-2 text-xs text-destructive">{err}</p>}
					{dl && !done && (
						<div aria-live="polite" className="mt-3">
							<div className="h-1.5 overflow-hidden rounded-full bg-muted">
								<div
									className="h-full rounded-full bg-primary transition-[width] duration-300"
									style={
										dl.total
											? { width: `${Math.min(100, (dl.loaded / dl.total) * 100)}%` }
											: { width: "100%", opacity: 0.4 }
									}
								/>
							</div>
							<p className="mt-1 text-xs text-muted-foreground">
								{dl.total ? `${mb(dl.loaded)} / ${mb(dl.total)}` : `${mb(dl.loaded)} MB`}
								· 更新包下载中…
							</p>
						</div>
					)}
					{done && (
						<p className="mt-3 text-xs leading-5 text-muted-foreground">
							已唤起系统安装器，请在系统弹窗中确认安装；若未弹出，先在系统设置里允许「安装未知应用」后再点立即更新。
						</p>
					)}
					<div className="mt-4 flex justify-end gap-2">
						<Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
							稍后
						</Button>
						<Button size="sm" onClick={install} disabled={busy}>
							{busy ? "处理中…" : done ? "再次唤起安装器" : "立即更新"}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
