/**
 * 外出工作台（云端直连）：手机/桌面不经 Mac 直连服务器 agent 工作——
 * Mac 与服务器是平级工作机（Mac 平时主力、服务器外出主力，会话按需
 * 委托/回拉同步）。视图栈：设备 → 项目（＋新任务）→ 会话跟进（tail＋
 * 续聊/打断）。设备直连配置存 localStorage（连 Mac 时自动从 device_list
 * 缓存带 publicHost 的设备；也可手动添加）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	ArrowLeft,
	Loader2,
	Plus,
	RefreshCw,
	Send,
	Square,
	Cloud,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { cn, relativeTime } from "@/lib/utils";

/** 直连地址（agent 同款协议：POST {op,args}+Bearer，CORS 全开 WebView 直 fetch） */
interface CloudDev {
	id: string;
	name: string;
	host: string;
	port: number;
	token: string;
}
interface RemoteSession {
	sid: string;
	size: number;
	mtime: number;
	running: boolean;
}
interface RemoteProject {
	cwd: string | null;
	remote_cwd: string;
	sessions: RemoteSession[];
}

const CACHE_KEY = "cchive-cloud-devices";

async function agentFetch(d: CloudDev, op: string, args: Record<string, unknown> = {}) {
	// host 支持完整 URL（Tailscale Funnel 的 https 直连）或裸 host:port（局域网/Tailnet）
	const base = /^https?:\/\//.test(d.host) ? d.host : `http://${d.host}:${d.port || 17883}`;
	const r = await fetch(`${base.replace(/\/$/, "")}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${d.token}` },
		body: JSON.stringify({ op, args }),
	});
	const j = (await r.json()) as { ok: boolean; data?: unknown; error?: string };
	if (!j.ok) throw new Error(j.error || "op 失败");
	return j.data;
}

/** 直连配置持久化（localStorage）。注意 device_list 不回显 token——直连
 *  条目必须手动添加（token 录一次），Mac 设备表变化不影响这里 */
function loadCached(): CloudDev[] {
	try {
		return JSON.parse(localStorage.getItem(CACHE_KEY) || "[]");
	} catch {
		return [];
	}
}

export default function RemoteWorkPanel({
	open,
	onClose,
	onToast,
}: {
	open: boolean;
	onClose: () => void;
	onToast: (t: string) => void;
}) {
	const [devs, setDevs] = useState<CloudDev[]>([]);
	const [dev, setDev] = useState<CloudDev | null>(null);
	const [projects, setProjects] = useState<RemoteProject[]>([]);
	const [loading, setLoading] = useState(false);
	// 跟进中的会话：{sid, cwd(远端视角), running}
	const [focus, setFocus] = useState<{ sid: string; cwd: string; running: boolean } | null>(null);
	const [tail, setTail] = useState<{ role: string; text: string }[]>([]);
	const [input, setInput] = useState("");
	const [busy, setBusy] = useState(false);
	// 新任务表单（展开于所选项目）
	const [newTaskFor, setNewTaskFor] = useState<string | null>(null);
	const [newTaskText, setNewTaskText] = useState("");
	const tailTimer = useRef<ReturnType<typeof setInterval> | null>(null);

	useEffect(() => {
		if (open) setDevs(loadCached());
	}, [open]);

	const stopTailTimer = () => {
		if (tailTimer.current) {
			clearInterval(tailTimer.current);
			tailTimer.current = null;
		}
	};
	useEffect(() => stopTailTimer, []);

	const loadProjects = useCallback(
		async (d: CloudDev) => {
			setLoading(true);
			try {
				const v = (await agentFetch(d, "sessions_list")) as { projects?: RemoteProject[] };
				const running = new Set(
					(((await agentFetch(d, "statuses").catch(() => [])) as { live_sid?: string }[]) || [])
						.map((s) => s.live_sid)
						.filter(Boolean),
				);
				const list = (v.projects ?? []).map((p) => ({
					...p,
					sessions: (p.sessions ?? []).map((s) => ({ ...s, running: running.has(s.sid) })),
				}));
				list.sort((a, b) => Math.max(...b.sessions.map((s) => s.mtime), 0) - Math.max(...a.sessions.map((s) => s.mtime), 0));
				setProjects(list);
			} catch (e) {
				onToast(`连接失败：${String(e)}`);
				setProjects([]);
			} finally {
				setLoading(false);
			}
		},
		[onToast],
	);

	const openDev = (d: CloudDev) => {
		setDev(d);
		setFocus(null);
		setNewTaskFor(null);
		loadProjects(d);
	};

	/** 会话跟进：tail 拉＋10s 自动刷新（agent 无事件推送，轮询是既定形态） */
	const openSession = useCallback(
		async (d: CloudDev, sid: string, cwd: string, running: boolean) => {
			setFocus({ sid, cwd, running });
			setTail([]);
			stopTailTimer();
			const pull = async () => {
				try {
					const t = (await agentFetch(d, "session_tail", { cwd, sid, n: 16 })) as {
						role: string;
						text: string;
					}[];
					setTail(t ?? []);
				} catch {
					/* 轮询失败静默等下轮 */
				}
			};
			pull();
			tailTimer.current = setInterval(pull, 10000);
		},
		[],
	);

	/** 发消息：在跑直接 send；没跑（含 statuses 残留死条目）start(resume) 再 send */
	const sendToSession = async () => {
		if (!dev || !focus || !input.trim() || busy) return;
		setBusy(true);
		try {
			if (focus.running) {
				// 死条目不算在跑：agent 空闲回收 stop 后 procs 表不删，live_sid 仍
				// 挂着但 running=false——按死 key send 会报「会话进程未运行」
				const sts = (await agentFetch(dev, "statuses")) as {
					key: string;
					live_sid?: string;
					running?: boolean;
				}[];
				const hit = sts.find((s) => s.live_sid === focus.sid && s.running);
				if (hit) {
					await agentFetch(dev, "send", { key: hit.key, text: input });
				} else {
					// 进程已退出（空闲回收）→ resume 重启再发，不逼用户重进会话
					const key = crypto.randomUUID();
					await agentFetch(dev, "start", { key, cwd: focus.cwd, resume: focus.sid });
					await agentFetch(dev, "send", { key, text: input });
				}
			} else {
				const key = crypto.randomUUID();
				await agentFetch(dev, "start", { key, cwd: focus.cwd, resume: focus.sid });
				await agentFetch(dev, "send", { key, text: input });
				setFocus({ ...focus, running: true });
			}
			setInput("");
			onToast("已发送到远端会话");
		} catch (e) {
			onToast(`发送失败：${String(e)}`);
		} finally {
			setBusy(false);
		}
	};

	const startTask = async (cwd: string) => {
		if (!dev || !newTaskText.trim() || busy) return;
		setBusy(true);
		try {
			const key = crypto.randomUUID();
			await agentFetch(dev, "start", { key, cwd });
			await agentFetch(dev, "send", { key, text: newTaskText });
			setNewTaskText("");
			setNewTaskFor(null);
			onToast("任务已在服务器启动");
			loadProjects(dev);
		} catch (e) {
			onToast(`启动失败：${String(e)}`);
		} finally {
			setBusy(false);
		}
	};

	const interruptSession = async () => {
		if (!dev || !focus || busy) return;
		setBusy(true);
		try {
			const sts = (await agentFetch(dev, "statuses")) as { key: string; live_sid?: string }[];
			const hit = sts.find((s) => s.live_sid === focus.sid);
			if (hit) {
				await agentFetch(dev, "interrupt", { key: hit.key });
				onToast("已中断当前轮（保留状态）");
			} else onToast("会话未在运行");
		} catch (e) {
			onToast(`中断失败：${String(e)}`);
		} finally {
			setBusy(false);
		}
	};

	// ── 手动添加直连设备 ──
	const [adding, setAdding] = useState(false);
	const [form, setForm] = useState({ name: "", host: "", port: "17883", token: "" });
	const addDev = () => {
		if (!form.name || !form.host || !form.token) {
			onToast("名称/地址/token 都要填");
			return;
		}
		const next = [
			...devs.filter((x) => x.id !== form.name),
			{ id: form.name, name: form.name, host: form.host, port: Number(form.port) || 17883, token: form.token },
		];
		setDevs(next);
		localStorage.setItem(CACHE_KEY, JSON.stringify(next));
		setAdding(false);
		setForm({ name: "", host: "", port: "17883", token: "" });
	};

	const close = () => {
		stopTailTimer();
		setDev(null);
		setFocus(null);
		onClose();
	};

	return (
		<Dialog open={open} onOpenChange={(o) => !o && close()}>
			<DialogContent title="外出工作台（云端直连）">
				<div className="flex min-h-64 flex-col gap-3">
					{/* 面包屑 */}
					<div className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<button
							type="button"
							className={cn("flex items-center gap-1 rounded px-1 py-0.5", (dev || adding) && "hover:bg-accent")}
							onClick={() => {
								stopTailTimer();
								setFocus(null);
								setDev(null);
								setAdding(false);
							}}
						>
							{(dev || adding) && <ArrowLeft className="size-3" />}
							云端设备
						</button>
						{focus && dev && (
							<>
								<span>/</span>
								<span className="truncate">{dev.name}</span>
								<span>/</span>
								<span className="truncate font-mono">{focus.sid.slice(0, 8)}…</span>
							</>
						)}
					</div>

					{/* ── 设备列表 ── */}
					{!dev && !adding && (
						<div className="flex flex-col gap-1.5">
							{devs.map((d) => (
								<button
									key={d.id}
									type="button"
									onClick={() => openDev(d)}
									className="flex items-center gap-2.5 rounded-xl border border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/60"
								>
									<Cloud className="size-4 text-muted-foreground" />
									<span className="flex-1 text-[13px] font-medium">{d.name}</span>
									<span className="font-mono text-[11px] text-muted-foreground">
										{d.host}:{d.port}
									</span>
								</button>
							))}
							{devs.length === 0 && (
								<div className="py-6 text-center text-xs text-muted-foreground">
									还没有直连设备——手动添加（服务器跑 agent/cchive-agent.mjs，
									地址用手机可达的公网 IP:17883）
								</div>
							)}
							<Button variant="outline" size="sm" className="self-start" onClick={() => setAdding(true)}>
								<Plus className="size-3.5" />
								添加设备
							</Button>
						</div>
					)}

					{/* ── 手动添加表单 ── */}
					{adding && !dev && (
						<div className="flex flex-col gap-2">
							{(
								[
									["name", "名称（如 remotedev）"],
									["host", "地址：https://relay.932324.xyz/cchive（remotedev 反代）"],
									["port", "端口"],
									["token", "Bearer token（CCHIVE_AGENT_TOKEN）"],
								] as const
							).map(([k, ph]) => (
								<input
									key={k}
									className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] outline-none focus:ring-1 focus:ring-ring"
									placeholder={ph}
									value={form[k]}
									onChange={(e) => setForm({ ...form, [k]: e.target.value })}
								/>
							))}
							<div className="flex gap-2">
								<Button size="sm" onClick={addDev}>
									保存
								</Button>
								<Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
									取消
								</Button>
							</div>
						</div>
					)}

					{/* ── 项目/会话列表 ── */}
					{dev && !focus && (
						<div className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
							<div className="flex items-center justify-between px-1 pb-1">
								<span className="text-xs text-muted-foreground">{dev.name} · 会话按项目分组</span>
								<Button variant="ghost" size="icon-sm" title="刷新" onClick={() => loadProjects(dev)}>
									{loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
								</Button>
							</div>
							{projects.map((p) => (
								<div key={p.remote_cwd} className="rounded-xl border border-border/70 p-2">
									<div className="flex items-center justify-between gap-2 px-1 pb-1">
										<span className="min-w-0 flex-1 truncate font-mono text-[12px]">
											{(p.cwd || p.remote_cwd).replace(/^\/(home|Users)\/[^/]+/, "~")}
										</span>
										<Button
											variant="ghost"
											size="sm"
											className="h-6 px-2 text-xs"
											onClick={() => setNewTaskFor(newTaskFor === p.remote_cwd ? null : p.remote_cwd)}
										>
											<Plus className="size-3" />
											新任务
										</Button>
									</div>
									{newTaskFor === p.remote_cwd && (
										<div className="flex flex-col gap-1.5 px-1 pb-1.5">
											<textarea
												className="min-h-16 w-full resize-y rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] outline-none focus:ring-1 focus:ring-ring"
												placeholder="任务书（发给服务器 agent 的首条消息）"
												value={newTaskText}
												onChange={(e) => setNewTaskText(e.target.value)}
											/>
														<Button size="sm" className="self-end" disabled={busy || !newTaskText.trim()} onClick={() => startTask(p.remote_cwd)}>
											{busy ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
											在服务器启动
										</Button>
										</div>
									)}
									{(p.sessions ?? []).map((s) => (
										<button
											key={s.sid}
											type="button"
											onClick={() => openSession(dev, s.sid, p.cwd || p.remote_cwd, s.running)}
											className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent/60"
										>
											<span className={cn("size-1.5 shrink-0 rounded-full", s.running ? "bg-emerald-500" : "bg-muted-foreground/30")} />
											<span className="flex-1 truncate font-mono text-[12px]">{s.sid.slice(0, 8)}…</span>
											<span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
												{(s.size / 1024).toFixed(0)}KB · {relativeTime(s.mtime)}
											</span>
										</button>
									))}
									{(p.sessions ?? []).length === 0 && (
										<div className="px-2 py-1 text-[11px] text-muted-foreground">（无会话）</div>
									)}
								</div>
							))}
							{!loading && projects.length === 0 && (
								<div className="py-6 text-center text-xs text-muted-foreground">远端没有会话</div>
							)}
						</div>
					)}

					{/* ── 会话跟进 ── */}
					{dev && focus && (
						<div className="flex max-h-[60vh] flex-1 flex-col gap-2">
							<div className="flex-1 space-y-1.5 overflow-y-auto rounded-xl border border-border/70 p-2.5">
								{tail.map((m, i) => (
									<div key={i} className="text-[12.5px] leading-relaxed">
										<span
											className={cn(
												"mr-1.5 font-mono text-[10px]",
												m.role === "user" ? "text-sky-500" : "text-muted-foreground",
											)}
										>
											{m.role === "user" ? "❯" : "◆"}
										</span>
										<span className="whitespace-pre-wrap break-words">{m.text}</span>
									</div>
								))}
								{tail.length === 0 && (
									<div className="py-4 text-center text-xs text-muted-foreground">拉取尾部…（10s 自动刷新）</div>
								)}
							</div>
							<div className="flex items-center gap-1.5">
								<Button variant="ghost" size="icon-sm" title="中断当前轮（保留状态）" disabled={busy} onClick={interruptSession}>
									<Square className="size-3.5" />
								</Button>
								<input
									className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] outline-none focus:ring-1 focus:ring-ring"
									placeholder={focus.running ? "发消息给远端会话…" : "唤醒并继续这个会话…"}
									value={input}
									onChange={(e) => setInput(e.target.value)}
									onKeyDown={(e) => e.key === "Enter" && sendToSession()}
								/>
								<Button size="icon-sm" disabled={busy || !input.trim()} onClick={sendToSession}>
									{busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
								</Button>
							</div>
						</div>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
