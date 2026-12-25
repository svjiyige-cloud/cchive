import { useState, type ReactNode } from "react";
import type { OrphanStatus, ProcStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";

/** 溢出 provider 的品牌标识（运行中 badge 用，2026-10-21）：已知 provider 给
 * 单色 SVG（fill＝currentColor，颜色取各家品牌色而非跟随上层文字——GLM 的
 * Z 标是深色/白字双色标，早先跟着 sky 蓝走成了蓝色，2026-11-08 修；形状取
 * 官方标的单路径简化版——DeepSeek 鲸鱼标、GLM＝Z.ai 的 Z 标），未知 provider
 * 回退 null＝上层照旧渲染文字。名字来自 cchive-providers.json 的显示名，
 * 按小写子串匹配 */
function providerLogo(name: string): ReactNode {
	const k = name.toLowerCase();
	if (k.includes("deepseek"))
		return (
			<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className="size-3.5 shrink-0 text-[#4D6BFE]">
				<path d="M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45" />
			</svg>
		);
	if (k.includes("glm") || k.includes("z.ai") || k.startsWith("zai"))
		return (
			// GLM 官方标＝深色底白 Z（bigmodel favicon）：亮色主题用近黑、
			// 暗色主题用近白，别被上层 sky 色带跑
			<svg
				viewBox="0 0 24 24"
				fill="currentColor"
				aria-hidden
				className="size-3.5 shrink-0 text-[#1F1F1F] dark:text-[#F2F2F2]"
			>
				<path d="M12.606 1.806l-1.677 2.388c-.258.374-.697.606-1.161.606h-9.162V1.794C.594 1.806 12.606 1.806 12.606 1.806zM24 1.806L9.6 22.206H0l14.4-20.4zM11.394 22.206l1.69-2.4c.258-.374.697-.606 1.161-.606h9.149v3.006h-10z" />
			</svg>
		);
	return null;
}

/** 会话状态徽章：运行中（本 UI）> 后台运行（重启前遗留）> 外部活跃 > 已休眠。
 * kill_in_secs<0 有两种语义（Rust 侧 turn 进行中与权限待决都回 -1），用
 * pending_perms 区分：>0 等待确认（挂起回收），=0 turn 生成中（同样不回收）。
 * 运行中且给到 onStop 时点击先弹确认再终止——不等 5 分钟自动休眠；
 * kill 后 Rust 侧 exit 事件驱动回落已休眠（记录在 jsonl 已持久化，无丢失） */
export default function StatusPill({
	status,
	active,
	orphan,
	onStop,
}: {
	status: ProcStatus | null;
	active: boolean;
	orphan?: OrphanStatus | null;
	/** 运行中点击 → 弹确认后终止进程（区别于输入区的优雅中断） */
	onStop?: () => void;
}) {
	const { t } = useT();
	const [confirming, setConfirming] = useState(false);
	if (!status || !status.running) {
		// app 重启前自己拉起的进程还在跑（注册表找回）：区别于外部终端的 cc
		if (orphan)
			return (
				<span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-600 dark:text-amber-400">
					<span className="relative flex size-1.5 translate-y-[0.045em]">
						<span className="cc-ping absolute inline-flex size-1.5 rounded-full bg-amber-500" />
						<span className="relative inline-flex size-1.5 rounded-full bg-amber-500" />
					</span>
					{t("status.orphan")}
				</span>
			);
		// CCHive 没有该会话的进程 ≠ 会话没在跑：jsonl 正在被外部终端的 cc 写入
		if (active)
			return (
				<span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-600 dark:text-emerald-400">
					<span className="relative flex size-1.5 translate-y-[0.045em]">
						<span className="cc-ping absolute inline-flex size-1.5 rounded-full bg-emerald-500" />
						<span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
					</span>
					{t("status.external")}
				</span>
			);
		return (
			<span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-[11px] text-muted-foreground">
				<span className="size-1.5 translate-y-[0.045em] rounded-full bg-muted-foreground/40" />
				{t("status.idle")}
			</span>
		);
	}
	const killIn = status.kill_in_secs;
	const body = (
		<>
			<span className="relative flex size-1.5 translate-y-[0.045em]">
				<span className="cc-ping absolute inline-flex size-1.5 rounded-full bg-emerald-500" />
				<span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
			</span>
			{t("status.running")}
			{status.provider && (
				<span
					className="inline-flex items-center gap-1 text-sky-600/80 dark:text-sky-400/80"
					// logo 不带字，渠道名进 tooltip 防信息丢；未知 provider 照旧显文字
					title={t("status.providerTip", { p: status.provider })}
				>
					· {providerLogo(status.provider) ?? status.provider}
				</span>
			)}
			{killIn >= 0 && (
				<span className="text-emerald-600/60 tabular-nums dark:text-emerald-400/60">
					·{" "}
					{t("status.sleepIn", {
						time: `${Math.floor(killIn / 60)}:${String(killIn % 60).padStart(2, "0")}`,
					})}
				</span>
			)}
			{killIn < 0 && (status.pending_perms > 0 ? (
				<span className="text-emerald-600/60 dark:text-emerald-400/60">{t("status.waitConfirm")}</span>
			) : (
				<span className="text-emerald-600/60 dark:text-emerald-400/60">{t("status.generating")}</span>
			))}
		</>
	);
	const cls =
		"inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-600 dark:text-emerald-400";
	if (onStop)
		return (
			<>
				<button
					type="button"
					onClick={() => setConfirming(true)}
					title={t("status.stopTip")}
					className={cn(cls, "transition-colors hover:bg-emerald-500/25")}
				>
					{body}
				</button>
				<Dialog open={confirming} onOpenChange={setConfirming}>
					<DialogContent title={t("status.confirmStopTitle")}>
						<div className="flex flex-col gap-4 px-5 pb-5">
							<p className="text-[13px] leading-relaxed text-muted-foreground">
								{t("status.confirmStopBody")}
							</p>
							<div className="flex justify-end gap-2">
								<Button size="sm" variant="outline" onClick={() => setConfirming(false)}>
									{t("common.cancel")}
								</Button>
								<Button
									size="sm"
									variant="destructive"
									onClick={() => {
										setConfirming(false);
										onStop();
									}}
								>
									{t("common.terminate")}
								</Button>
							</div>
						</div>
					</DialogContent>
				</Dialog>
			</>
		);
	return <span className={cls}>{body}</span>;
}
