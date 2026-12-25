/**
 * 项目同步对话框（多设备协同·推送向，批量回拉的镜像）：选设备 → 拉本机
 * 订阅项目清单（逐项目指纹门控状态）→ 勾选推送。「有选择的同步」：
 * - 项目级勾选（状态面一眼看出谁需推/谁冲突）
 * - 方式两档：工作区快照（tar 全量，含未提交改动）／GitHub 拉取（远端
 *   clone/fetch-reset，需本地已 push；仅 git 项目可选）
 * - 冲突（远端被 agent 改过）不覆盖——行内「强制覆盖」明确点击才强推
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, CloudUpload, Loader2, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { call } from "@/lib/ipc";
import { cn, relativeTime } from "@/lib/utils";

interface ProjectStatus {
	cwd: string;
	/** git origin（GitHub 方式可选依据）；null＝非 git 项目 */
	git_remote: string | null;
	branch: string | null;
	files?: number;
	total_bytes?: number;
	head?: string | null;
	/** in_sync | push_needed | conflict | no_support | error | local_missing */
	state: string;
	reason: string;
	/** 上次同步时刻（ms epoch） */
	synced_at?: number;
}

/** 状态徽标（色点＋文案） */
function StateBadge({ p }: { p: ProjectStatus }) {
	const map: Record<string, { dot: string; text: string }> = {
		in_sync: { dot: "bg-emerald-500", text: p.synced_at ? `已一致 · ${relativeTime(p.synced_at / 1000)}同步` : "已一致" },
		push_needed: { dot: "bg-sky-500", text: p.reason },
		conflict: { dot: "bg-amber-500", text: "远端被改过——需强制覆盖" },
		no_support: { dot: "bg-muted-foreground/40", text: p.reason },
		error: { dot: "bg-destructive", text: p.reason },
		local_missing: { dot: "bg-muted-foreground/40", text: p.reason },
	};
	const s = map[p.state] ?? { dot: "bg-muted-foreground/40", text: p.reason };
	return (
		<span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
			<span className={cn("size-1.5 rounded-full", s.dot)} />
			<span className="max-w-44 truncate" title={s.text}>
				{s.text}
			</span>
		</span>
	);
}

interface Props {
	open: boolean;
	onClose: () => void;
	onToast: (t: string) => void;
}

export default function SyncDialog({ open, onClose, onToast }: Props) {
	const [devices, setDevices] = useState<{ id: string; name: string; online: boolean }[]>([]);
	const [dev, setDev] = useState("");
	const [projects, setProjects] = useState<ProjectStatus[]>([]);
	const [checked, setChecked] = useState<Set<string>>(new Set());
	const [loading, setLoading] = useState(false);
	const [running, setRunning] = useState(false);
	/** 同步方式：tar（工作区快照）| git（GitHub 拉取） */
	const [mode, setMode] = useState<"tar" | "git">("tar");
	// cwd → 执行结果（ok 文案 / conflict / fail 原因）
	const [progress, setProgress] = useState<Record<string, string>>({});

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

	const loadStatus = useCallback(
		async (deviceId: string) => {
			setLoading(true);
			setProjects([]);
			try {
				const r = await call<{ projects?: ProjectStatus[] }>("sync_status", { device: deviceId });
				const list = r?.projects ?? [];
				setProjects(list);
				// 默认勾选需推送/冲突的项目（用户来同步就是为了这些）
				setChecked(new Set(list.filter((p) => p.state === "push_needed" || p.state === "conflict").map((p) => p.cwd)));
			} catch (e) {
				onToast(`拉取同步状态失败：${String(e)}`);
				setProjects([]);
			} finally {
				setLoading(false);
			}
		},
		[onToast],
	);

	useEffect(() => {
		if (open && dev) loadStatus(dev);
	}, [open, dev, loadStatus]);

	const toggle = (key: string) => {
		setChecked((s) => {
			const n = new Set(s);
			if (n.has(key)) n.delete(key);
			else n.add(key);
			return n;
		});
	};

	/** 单项目同步（force 供冲突行「强制覆盖」；返回结果文案） */
	const syncOne = async (cwd: string, force: boolean): Promise<string> => {
		const r = await call<{ action?: string; reason?: string; tar_bytes?: number; repo?: string; ref?: string }>(
			"project_sync",
			{ device: dev, cwd, force, mode },
		);
		if (r?.action === "pushed")
			return `已推送 ${((r.tar_bytes ?? 0) / 1048576).toFixed(1)}MB`;
		if (r?.action === "git_synced") return `GitHub 已同步（${r.ref ?? ""}）`;
		if (r?.action === "skipped") return "已一致（无需推送）";
		if (r?.action === "conflict") return "conflict";
		return r?.action ?? "完成";
	};

	const run = async () => {
		if (!dev || checked.size === 0 || running) return;
		setRunning(true);
		let okCount = 0;
		let conflictCount = 0;
		let failCount = 0;
		for (const cwd of checked) {
			setProgress((m) => ({ ...m, [cwd]: "run" }));
			try {
				const msg = await syncOne(cwd, false);
				if (msg === "conflict") {
					conflictCount++;
					setProgress((m) => ({ ...m, [cwd]: "conflict" }));
				} else {
					okCount++;
					setProgress((m) => ({ ...m, [cwd]: `ok:${msg}` }));
				}
			} catch (e) {
				failCount++;
				setProgress((m) => ({ ...m, [cwd]: `fail:${String(e)}` }));
			}
		}
		setRunning(false);
		onToast(
			`同步完成：${okCount} 个项目${conflictCount ? `，${conflictCount} 个冲突待定` : ""}${failCount ? `，${failCount} 个失败` : ""}`,
		);
	};

	/** 冲突行「强制覆盖」（force 跳过门控，以本地方份/GitHub 为准） */
	const forceOne = async (cwd: string) => {
		setProgress((m) => ({ ...m, [cwd]: "run" }));
		try {
			const msg = await syncOne(cwd, true);
			setProgress((m) => ({ ...m, [cwd]: `ok:${msg}` }));
			onToast(`${cwd} 已强制覆盖`);
		} catch (e) {
			setProgress((m) => ({ ...m, [cwd]: `fail:${String(e)}` }));
			onToast(`强制覆盖失败：${String(e)}`);
		}
	};

	const refresh = () => dev && loadStatus(dev);

	return (
		<Dialog open={open} onOpenChange={() => !running && onClose()}>
			<DialogContent title="同步代码到云端设备">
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
							<span className="text-xs text-muted-foreground">无注册设备（经 agent 会话的 device_manage 配置）</span>
						)}
					</div>

					{/* 同步方式 */}
					<div className="flex flex-wrap items-center gap-1.5">
						{(
							[
								["tar", "工作区快照", "tar 全量（含未提交改动；node_modules/target 等产物自动排除）"],
								["git", "GitHub 拉取", "远端 clone/fetch-reset 到 origin/分支（轻量；需本地已 push）"],
							] as const
						).map(([m, label, title]) => (
							<button
								key={m}
								type="button"
								title={title}
								disabled={running}
								onClick={() => setMode(m)}
								className={cn(
									"rounded-lg border px-2.5 py-1 text-xs transition-colors",
									mode === m
										? "border-primary bg-primary/10 text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{label}
							</button>
						))}
					</div>

					{/* 项目状态清单 */}
					{loading ? (
						<div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
							<Loader2 className="size-4 animate-spin" />
							比对本地与远端指纹…
						</div>
					) : projects.length > 0 ? (
						<div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
							{projects.map((p) => {
								const st = progress[p.cwd] ?? "";
								// git 方式下非 git 项目不可勾（GitHub 拉取没有 origin 无从拉）
								const gitDisabled = mode === "git" && !p.git_remote;
								const disabled = running || p.state === "local_missing" || gitDisabled;
								const repoName = p.git_remote?.replace(/^.*github\.com[:/]/, "").replace(/\.git$/, "");
								return (
									<div
										key={p.cwd}
										className={cn(
											"flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-[13px] transition-colors",
											checked.has(p.cwd) ? "border-primary/60 bg-primary/5" : "border-border",
											disabled && "cursor-not-allowed opacity-50",
										)}
									>
										<button
											type="button"
											disabled={disabled}
											onClick={() => toggle(p.cwd)}
											className="flex min-w-0 flex-1 items-center gap-2.5"
										>
											<span
												className={cn(
													"flex size-4 shrink-0 items-center justify-center rounded border",
													checked.has(p.cwd)
														? "border-primary bg-primary text-primary-foreground"
														: "border-muted-foreground/40",
												)}
											>
												{checked.has(p.cwd) && <Check className="size-3" />}
											</span>
											<span className="flex min-w-0 flex-1 flex-col">
												<span className="truncate font-mono text-[12px]">
													{p.cwd.replace(/^\/(home|Users)\/[^/]+/, "~")}
												</span>
												<span className="text-[11px] text-muted-foreground">
													{p.files != null && `${p.files} 文件 · ${((p.total_bytes ?? 0) / 1048576).toFixed(1)}MB`}
													{repoName && ` · ${repoName}${p.branch ? `(${p.branch})` : ""}`}
													{gitDisabled && " · 无 git origin，GitHub 方式不可用"}
												</span>
											</span>
										</button>
										<StateBadge p={p} />
										{st === "run" && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />}
										{st.startsWith("ok:") && (
											<span className="flex shrink-0 items-center gap-1 text-[11px] text-emerald-600">
												<Check className="size-3.5" />
												{st.slice(3)}
											</span>
										)}
										{st.startsWith("fail:") && (
											<span className="flex shrink-0 items-center gap-1 text-[11px] text-destructive" title={st.slice(5)}>
												<X className="size-3.5" />
												失败
											</span>
										)}
										{(st === "conflict" || (p.state === "conflict" && !st)) && (
											<Button
												variant="outline"
												size="sm"
												className="h-6 shrink-0 px-2 text-[11px]"
												disabled={running}
												title="跳过门控强推（远端 agent 的改动会被覆盖）"
												onClick={() => forceOne(p.cwd)}
											>
												<AlertTriangle className="size-3" />
												强制覆盖
											</Button>
										)}
									</div>
								);
							})}
						</div>
					) : (
						dev && !loading && <div className="py-4 text-center text-sm text-muted-foreground">本机没有订阅目录</div>
					)}

					<div className="flex items-center justify-between gap-2">
						<Button variant="ghost" size="sm" disabled={running || !dev} onClick={refresh}>
							<RefreshCw className="size-3.5" />
							重新比对
						</Button>
						<div className="flex justify-end gap-2">
							<Button variant="ghost" size="sm" onClick={onClose} disabled={running}>
								取消
							</Button>
							<Button size="sm" onClick={run} disabled={running || checked.size === 0}>
								{running ? <Loader2 className="size-3.5 animate-spin" /> : <CloudUpload className="size-3.5" />}
								{running ? "同步中…" : `同步 ${checked.size} 个项目`}
							</Button>
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
