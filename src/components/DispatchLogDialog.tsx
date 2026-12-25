/**
 * 设备派发记录：通过 CCHive MCP（dispatch_task / device_send /
 * delegate_session）派给设备的任务流水。数据全在 Rust（dispatch_log op，
 * ~/.claude/cchive-dispatch[-dev].json 单一数据源），这里只消费——
 * 记录变化由 dispatch_log_changed 事件驱动，远端进程态在打开期间低频校准
 * （agent 无推送，只能轮询 statuses；状态口径见弹窗底部说明）。
 */
import { useCallback, useEffect, useState } from "react";
import { History, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { call, sub } from "@/lib/ipc";
import { cn, relativeTime } from "@/lib/utils";

interface DispatchRecord {
	id: string;
	at: number;
	updatedAt?: number;
	kind: string;
	cwd?: string | null;
	deviceId?: string | null;
	deviceName: string;
	local?: boolean;
	sessionId?: string | null;
	key?: string | null;
	text: string;
	status: string;
	error?: string | null;
	reason?: string | null;
	fromSession?: string | null;
}

const KIND_LABEL: Record<string, string> = {
	dispatch: "任务派发",
	send: "追加消息",
	delegate: "会话委托",
};

const STATUS: Record<string, { label: string; dot: string; chip: string }> = {
	sent: {
		label: "已派出",
		dot: "bg-sky-500",
		chip: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
	},
	delegated: {
		label: "已委托",
		dot: "bg-violet-500",
		chip: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
	},
	running: {
		label: "进程在跑",
		dot: "bg-emerald-500",
		chip: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
	},
	idle: {
		label: "进程已退",
		dot: "bg-muted-foreground/40",
		chip: "bg-muted text-muted-foreground",
	},
	failed: {
		label: "派出失败",
		dot: "bg-red-500",
		chip: "bg-red-500/10 text-red-600 dark:text-red-400",
	},
};

/** 正文是否可折叠（3 行/140 字以外才给展开入口；触摸端不做 hover 显隐） */
function collapsible(r: DispatchRecord) {
	return r.text.length > 140 || r.text.split("\n").length > 3;
}

function absTime(ms: number) {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export default function DispatchLogDialog() {
	const narrow = useIsNarrow();
	const [open, setOpen] = useState(false);
	const [records, setRecords] = useState<DispatchRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [err, setErr] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

	const refresh = useCallback(async () => {
		setLoading(true);
		try {
			const r = await call<{ records?: DispatchRecord[] }>("dispatch_log");
			// ?? [] 兜底：缺字段载荷进 state 会让后续 .find/.map 崩
			setRecords(r?.records ?? []);
			setErr(null);
		} catch (e) {
			setErr(String(e));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!open) return;
		void refresh();
		let un: (() => void) | undefined;
		let alive = true;
		sub("dispatch_log_changed", () => {
			void refresh();
		}).then((u) => {
			if (alive) un = u;
			else u();
		});
		// 远端进程态没有推送：打开期间 20s 低频校准（关闭即停，不常驻轮询）
		const timer = setInterval(() => void refresh(), 20_000);
		return () => {
			alive = false;
			un?.();
			clearInterval(timer);
		};
	}, [open, refresh]);

	const toggle = (id: string) => {
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger
				render={(props) => (
					<Button {...props} variant="ghost" size="icon-sm" title="设备派发记录">
						<History className="size-4" />
					</Button>
				)}
			/>
			<DialogContent title="设备派发记录" className="sm:max-w-xl">
				<div className="flex min-h-0 flex-1 flex-col gap-2 px-5 pb-5">
					<div className="flex items-center gap-2">
						<span className="text-[11px] text-muted-foreground">
							{loading && records.length === 0
								? "加载中…（校准远端进程态）"
								: `共 ${records.length} 条 · 来自 MCP / 界面派发`}
						</span>
						<Button
							variant="ghost"
							size="icon-sm"
							className="ml-auto"
							title="刷新（含远端进程态）"
							disabled={loading}
							onClick={() => void refresh()}
						>
							{loading ? (
								<Loader2 className="size-3.5 animate-spin" />
							) : (
								<RefreshCw className="size-3.5" />
							)}
						</Button>
					</div>

					{err && (
						<div className="rounded-lg bg-destructive/10 px-2.5 py-1.5 text-[11.5px] text-destructive">
							读取失败：{err}
						</div>
					)}

					<div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
						{records.map((r) => {
							const st = STATUS[r.status] ?? {
								label: r.status,
								dot: "bg-muted-foreground/40",
								chip: "bg-muted text-muted-foreground",
							};
							const isOpen = expanded.has(r.id);
							const canFold = collapsible(r);
							return (
								<div key={r.id} className="rounded-xl border border-border/70 p-2.5">
									<div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
										<span className={cn("size-1.5 shrink-0 rounded-full", st.dot)} />
										<span className="min-w-0 max-w-[45%] truncate text-[12.5px] font-medium">
											{r.deviceName}
										</span>
										<span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">
											{KIND_LABEL[r.kind] ?? r.kind}
										</span>
										<span className={cn("shrink-0 rounded px-1 py-px text-[10px] font-medium", st.chip)}>
											{st.label}
										</span>
										<span
											className="ml-auto shrink-0 text-[10.5px] text-muted-foreground tabular-nums"
											title={absTime(r.at)}
										>
											{relativeTime(r.at)}
										</span>
									</div>

									<div
										className={cn(
											"mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed",
											!isOpen && canFold && "line-clamp-3 text-muted-foreground",
										)}
									>
										{r.text || "（无内容）"}
									</div>
									{canFold && (
										<button
											type="button"
											className="mt-0.5 text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2"
											onClick={() => toggle(r.id)}
										>
											{isOpen ? "收起" : "展开全文"}
										</button>
									)}

									<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground">
										{r.cwd && (
											<span className="min-w-0 max-w-full truncate font-mono">
												{r.cwd.replace(/^\/(home|Users)\/[^/]+/, "~")}
											</span>
										)}
										{r.sessionId && (
											<span className="shrink-0 font-mono" title={r.sessionId}>
												会话 {r.sessionId.slice(0, 8)}…
											</span>
										)}
										{!narrow && r.reason && (
											<span className="min-w-0 basis-full truncate">决策：{r.reason}</span>
										)}
										{!narrow && r.fromSession && (
											<span className="shrink-0 font-mono">发起 {r.fromSession.slice(0, 8)}…</span>
										)}
									</div>

									{r.error && (
										<div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] text-destructive">
											{r.error}
										</div>
									)}
								</div>
							);
						})}

						{!loading && records.length === 0 && !err && (
							<div className="py-10 text-center text-xs leading-relaxed text-muted-foreground">
								还没有派发记录。
								<br />
								通过 CCHive MCP 的 dispatch_task / device_send / delegate_session
								派给设备后会出现在这里。
							</div>
						)}
					</div>

					<div className="shrink-0 border-t border-border/60 pt-1.5 text-[10.5px] leading-relaxed text-muted-foreground">
						状态来自目标设备 agent：进程在跑＝会话进程存活；进程已退＝进程结束。
						任务语义上的「完成」远端不提供，故不臆造。
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
