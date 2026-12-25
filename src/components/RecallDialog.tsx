/**
 * 批量回拉对话框（多设备协同）：选设备 → 拉远端项目清单（勾选）→
 * 逐项目 recall_project（远端全部会话覆盖/落位到本机，补进订阅勾选）。
 * 动机：搜索/速览/总结只吃本机 jsonl，云端会话拉回来才算统一归档。
 */
import { useCallback, useEffect, useState } from "react";
import { Check, CloudDownload, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { call } from "@/lib/ipc";
import { cn } from "@/lib/utils";

interface RemoteProject {
	remote_cwd: string;
	cwd: string | null;
	sessions: { sid: string; size: number; running: boolean }[];
	memory_files: number;
}

interface Props {
	open: boolean;
	onClose: () => void;
	/** 全部完成后回调（父层刷新侧栏） */
	onDone: () => void;
	onToast: (t: string) => void;
}

export default function RecallDialog({ open, onClose, onDone, onToast }: Props) {
	const [devices, setDevices] = useState<{ id: string; name: string; online: boolean }[]>([]);
	const [dev, setDev] = useState("");
	const [projects, setProjects] = useState<RemoteProject[]>([]);
	const [checked, setChecked] = useState<Set<string>>(new Set());
	const [loading, setLoading] = useState(false);
	const [running, setRunning] = useState(false);
	// remote_cwd → run/ok/fail（逐项目进度）
	const [progress, setProgress] = useState<Record<string, string>>({});

	// 打开时拉设备表，默认选第一台在线
	useEffect(() => {
		if (!open) return;
		setProgress({});
		setProjects([]);
		setChecked(new Set());
		call<{ devices?: { id: string; name: string; online: boolean }[] }>("device_list")
			.then((r) => {
				const list = r?.devices ?? [];
				setDevices(list);
				const first = list.find((d) => d.online);
				if (first) setDev(first.id);
			})
			.catch(() => setDevices([]));
	}, [open]);

	// 选中设备后拉远端项目清单（默认全选有 Mac 映射的项目）
	const loadProjects = useCallback(async (deviceId: string) => {
		setLoading(true);
		setProjects([]);
		try {
			const r = await call<{ projects?: RemoteProject[] }>("device_sessions", {
				device: deviceId,
			});
			const list = r?.projects ?? [];
			setProjects(list);
			setChecked(new Set(list.filter((p) => p.cwd).map((p) => p.remote_cwd)));
		} catch (e) {
			onToast(`拉取远端清单失败：${String(e)}`);
		} finally {
			setLoading(false);
		}
	}, [onToast]);

	useEffect(() => {
		if (open && dev) loadProjects(dev);
	}, [open, dev, loadProjects]);

	const toggle = (key: string) => {
		setChecked((s) => {
			const n = new Set(s);
			if (n.has(key)) n.delete(key);
			else n.add(key);
			return n;
		});
	};

	const run = async () => {
		if (!dev || checked.size === 0 || running) return;
		setRunning(true);
		let okCount = 0;
		let failCount = 0;
		for (const rcwd of checked) {
			const p = projects.find((x) => x.remote_cwd === rcwd);
			if (!p?.cwd) continue;
			setProgress((m) => ({ ...m, [rcwd]: "run" }));
			try {
				const r = await call<{ ok?: number }>("recall_project", {
					cwd: p.cwd,
					device: dev,
				});
				okCount += r?.ok ?? 0;
				setProgress((m) => ({ ...m, [rcwd]: "ok" }));
			} catch (e) {
				failCount++;
				setProgress((m) => ({ ...m, [rcwd]: "fail" }));
				onToast(`${p.cwd} 回拉失败：${String(e)}`);
			}
		}
		setRunning(false);
		onToast(`回拉完成：${okCount} 个会话${failCount ? `，${failCount} 个项目失败` : ""}`);
		onDone();
		onClose();
	};

	return (
		<Dialog open={open} onOpenChange={() => !running && onClose()}>
			<DialogContent title="从云端设备拉回会话">
				<div className="flex flex-col gap-3">
					{/* 设备选择 */}
					<div className="flex flex-wrap gap-1.5">
						{devices.map((d) => (
							<button
								key={d.id}
								type="button"
								disabled={!d.online || running}
								onClick={() => setDev(d.id)}
								className={cn(
									"rounded-lg border px-2.5 py-1 text-xs transition-colors",
									dev === d.id
										? "border-primary bg-primary/10 text-foreground"
										: "text-muted-foreground hover:text-foreground",
									!d.online && "cursor-not-allowed opacity-40",
								)}
							>
								{d.online ? "🟢" : "⚫"} {d.name}
							</button>
						))}
						{devices.length === 0 && (
							<span className="text-xs text-muted-foreground">
								无注册设备（经 agent 会话的 device_manage 配置）
							</span>
						)}
					</div>

					{/* 项目清单 */}
					{loading ? (
						<div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
							<Loader2 className="size-4 animate-spin" />
							拉取远端会话清单…
						</div>
					) : projects.length > 0 ? (
						<div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
							{projects.map((p) => {
								const key = p.remote_cwd;
								const runCnt = p.sessions.filter((s) => s.running).length;
								const st = progress[key];
								const disabled = !p.cwd || running;
								return (
									<button
										key={key}
										type="button"
										disabled={disabled}
										onClick={() => toggle(key)}
										className={cn(
											"flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-[13px] transition-colors",
											checked.has(key) ? "border-primary/60 bg-primary/5" : "border-border",
											disabled && "cursor-not-allowed opacity-50",
										)}
									>
										<span
											className={cn(
												"flex size-4 shrink-0 items-center justify-center rounded border",
												checked.has(key) ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40",
											)}
										>
											{checked.has(key) && <Check className="size-3" />}
										</span>
										<span className="flex min-w-0 flex-1 flex-col">
											<span className="truncate font-mono text-[12px]">
												{(p.cwd ?? p.remote_cwd).replace(/^\/(home|Users)\/[^/]+/, "~")}
											</span>
											<span className="text-[11px] text-muted-foreground">
												{p.sessions.length} 会话{runCnt > 0 ? `（${runCnt} 运行中）` : ""}
												{p.memory_files > 0 ? ` · ${p.memory_files} 记忆文件` : ""}
												{!p.cwd && " · 无 pathMap 映射，不可拉"}
											</span>
										</span>
										{st === "run" && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
										{st === "ok" && <Check className="size-4 text-emerald-500" />}
										{st === "fail" && <X className="size-4 text-destructive" />}
									</button>
								);
							})}
						</div>
					) : (
						dev && !loading && (
							<div className="py-4 text-center text-sm text-muted-foreground">
								远端没有会话
							</div>
						)
					)}

					<div className="flex justify-end gap-2">
						<Button variant="ghost" size="sm" onClick={onClose} disabled={running}>
							取消
						</Button>
						<Button size="sm" onClick={run} disabled={running || checked.size === 0}>
							{running ? (
								<Loader2 className="size-3.5 animate-spin" />
							) : (
								<CloudDownload className="size-3.5" />
							)}
							{running ? "回拉中…" : `拉回 ${checked.size} 个项目`}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
