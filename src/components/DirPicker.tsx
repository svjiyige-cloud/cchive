import { ArrowLeft, Check, Search, Trash2, X } from "lucide-react";
import DirTree from "@/components/DirTree";
import { useEffect, useMemo, useState } from "react";
import { Shell } from "@/components/Shell";
import { Button } from "@/components/ui/button";
import { cn, relativeTime } from "@/lib/utils";
import type { ProjectGroup } from "@/lib/types";
import { call } from "@/lib/ipc";

/** 订阅目录：浏览全部项目 → 勾选要显示的会话 */
export function DirPicker({
	open,
	onClose,
	projects,
	initialDir,
	initialSelected,
	onSave,
	onCleaned,
}: {
	open: boolean;
	onClose: () => void;
	projects: ProjectGroup[];
	initialDir?: string | null;
	initialSelected?: string[];
	onSave: (cwd: string, sessionIds: string[]) => void;
	onCleaned: () => void;
}) {
	const [dir, setDir] = useState<string | null>(null);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [q, setQ] = useState("");
	const [showEmpty, setShowEmpty] = useState(false);
	const [confirmClean, setConfirmClean] = useState(false);
	const [cleaning, setCleaning] = useState(false);
	const [confirmDelAll, setConfirmDelAll] = useState(false);
	const [delTarget, setDelTarget] = useState<string | null>(null); // 树里待删项目
	const [deleting, setDeleting] = useState(false);
	// 目录树批量删除：选择模式下项目行点击变勾选，一次性清理多个目录
	const [multi, setMulti] = useState(false);
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [confirmDelPicked, setConfirmDelPicked] = useState(false);

	const deleteFiles = async (files: string[], after?: () => void) => {
		setDeleting(true);
		try {
			// 统一走回收站（~/.Trash/cchive，7 天后自动彻底删除）
			await call("trash_sessions", { files });
			onCleaned();
			after?.();
		} finally {
			setDeleting(false);
		}
	};

	useEffect(() => {
		if (open) {
			setDir(initialDir ?? null);
			setSelected(new Set(initialSelected ?? []));
			setQ("");
			setShowEmpty(false);
			setConfirmClean(false);
			setConfirmDelAll(false);
			setDelTarget(null);
			setMulti(false);
			setPicked(new Set());
			setConfirmDelPicked(false);
		}
		// 只在弹窗开关边界重置：initial*（尤其 initialSelected）随 groups 重扫
		// 换引用，列进依赖会让 watcher 的 store_changed（会话写入/增删）把
		// 弹窗里正在进行的搜索词、勾选状态闪没。打开瞬间 props 与本次渲染
		// 同步，读取无陈旧问题
	}, [open]);

	const togglePicked = (path: string) => {
		setPicked((s) => {
			const n = new Set(s);
			if (n.has(path)) n.delete(path);
			else n.add(path);
			return n;
		});
	};

	// 已选目录对应的全部会话文件（跨搜索过滤，按 projects 真值收集）
	const pickedFiles = useMemo(
		() =>
			projects
				.filter((p) => picked.has(p.cwd))
				.flatMap((p) => p.sessions.map((s) => s.file)),
		[projects, picked],
	);

	const group = useMemo(
		() => (dir ? projects.find((p) => p.cwd === dir) : null),
		[dir, projects],
	);
	if (!open) return null;

	if (!group) {
		return (
			<Shell
				title="订阅项目目录"
				desc="选择一个有 Claude Code 会话的目录，再勾选要在侧栏显示的会话"
				onClose={onClose}
			>
				<div className="px-5 pb-2">
					<div className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-2.5 py-1.5 transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
						<Search className="size-3.5 shrink-0 text-muted-foreground" />
						<input
							autoFocus
							value={q}
							onChange={(e) => setQ(e.target.value)}
							placeholder="搜索目录或会话…"
							autoComplete="off"
							autoCorrect="off"
							autoCapitalize="off"
							spellCheck={false}
							className="w-full bg-transparent text-[12.5px] outline-none placeholder:text-muted-foreground"
						/>
						{q && (
							<button
								type="button"
								title="清空"
								onClick={() => setQ("")}
								className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:text-foreground"
							>
								<X className="size-3.5" />
							</button>
						)}
					</div>
					{/* 批量删除：多选目录一次性清理（单个仍走 hover 垃圾桶） */}
					<div className="mt-1.5 flex justify-end text-[11px]">
						{multi ? (
							<div className="flex w-full items-center gap-2">
								<span className="flex-1 text-muted-foreground">
									已选 {picked.size} 个目录 · {pickedFiles.length} 个会话
								</span>
								{confirmDelPicked ? (
									<span className="flex shrink-0 items-center gap-1.5">
										<button
											type="button"
											disabled={deleting || pickedFiles.length === 0}
											className="font-medium text-destructive underline underline-offset-2"
											onClick={() =>
												deleteFiles(pickedFiles, () => {
													setConfirmDelPicked(false);
													setMulti(false);
													setPicked(new Set());
												})
											}
										>
											{deleting ? "删除中…" : `确认删除 ${pickedFiles.length} 个会话`}
										</button>
										<button
											type="button"
											className="text-muted-foreground underline underline-offset-2"
											onClick={() => setConfirmDelPicked(false)}
										>
											取消
										</button>
									</span>
								) : (
									<>
										<button
											type="button"
											disabled={picked.size === 0}
											className="flex shrink-0 items-center gap-1 text-muted-foreground underline underline-offset-2 hover:text-destructive disabled:opacity-50"
											onClick={() => setConfirmDelPicked(true)}
										>
											<Trash2 className="size-3" />
											删除所选
										</button>
										<button
											type="button"
											className="shrink-0 text-muted-foreground underline underline-offset-2 hover:text-foreground"
											onClick={() => {
												setMulti(false);
												setPicked(new Set());
											}}
										>
											退出多选
										</button>
									</>
								)}
							</div>
						) : (
							projects.length > 0 && (
								<button
									type="button"
									className="flex items-center gap-1 text-muted-foreground/70 underline underline-offset-2 hover:text-destructive"
									onClick={() => setMulti(true)}
								>
									<Trash2 className="size-3" />
									批量删除
								</button>
							)
						)}
					</div>
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
					<DirTree
						projects={projects}
						q={q}
						multi={multi}
						picked={picked}
						onPick={togglePicked}
						onEnter={setDir}
						delTarget={delTarget}
						onDelTarget={setDelTarget}
						deleting={deleting}
						deleteFiles={deleteFiles}
					/>
					{projects.length === 0 && (
						<p className="py-10 text-center text-[12.5px] text-muted-foreground">
							没有匹配的项目目录
						</p>
					)}
				</div>
			</Shell>
		);
	}

	const toggle = (id: string) => {
		setSelected((s) => {
			const n = new Set(s);
			if (n.has(id)) n.delete(id);
			else n.add(id);
			return n;
		});
	};

	const emptySessions = group.sessions.filter((s) => s.is_empty);
	const visible = showEmpty ? group.sessions : group.sessions.filter((s) => !s.is_empty);

	const doClean = async () => {
		setCleaning(true);
		try {
			await call("clean_empty_sessions", {
				files: emptySessions.map((s) => s.file),
			});
			// 从勾选中去掉被清理的
			setSelected((s) => {
				const n = new Set(s);
				for (const e of emptySessions) n.delete(e.id);
				return n;
			});
			setConfirmClean(false);
			onCleaned();
		} finally {
			setCleaning(false);
		}
	};

	return (
		<Shell title="勾选要显示的会话" onClose={onClose}>
			<div className="flex items-center gap-2 px-5 pb-2">
				<Button variant="ghost" size="icon-sm" onClick={() => setDir(null)}>
					<ArrowLeft className="size-4" />
				</Button>
				<span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
					{group.cwd.replace(/^\/Users\/[^/]+/, "~")}
				</span>
			</div>
			{emptySessions.length > 0 && (
				<div className="mx-5 mb-2 flex items-center gap-2 rounded-xl bg-muted/70 px-3 py-2 text-[12px] text-muted-foreground">
					<span className="flex-1">识别到 {emptySessions.length} 个空会话</span>
					<button
						type="button"
						className="shrink-0 underline underline-offset-2 hover:text-foreground"
						onClick={() => setShowEmpty((v) => !v)}
					>
						{showEmpty ? "隐藏" : "显示"}
					</button>
					{confirmClean ? (
						<span className="flex shrink-0 items-center gap-1.5">
							<button
								type="button"
								disabled={cleaning}
								className="font-medium text-destructive underline underline-offset-2"
								onClick={doClean}
							>
								{cleaning ? "清理中…" : `确认删除 ${emptySessions.length} 个文件`}
							</button>
							<button
								type="button"
								className="underline underline-offset-2"
								onClick={() => setConfirmClean(false)}
							>
								取消
							</button>
						</span>
					) : (
						<button
							type="button"
							className="flex shrink-0 items-center gap-1 underline underline-offset-2 hover:text-destructive"
							onClick={() => setConfirmClean(true)}
						>
							<Trash2 className="size-3" />
							一键清理
						</button>
					)}
				</div>
			)}
			<div className="flex items-center justify-end gap-1 px-5 pb-1 text-[11px]">
				<button
					type="button"
					className="text-muted-foreground hover:text-foreground"
					onClick={() =>
						setSelected((s) =>
							s.size === visible.length && visible.every((v) => s.has(v.id))
								? new Set()
								: new Set(visible.map((v) => v.id)),
						)
					}
				>
					{selected.size === visible.length && visible.every((v) => selected.has(v.id))
						? "全不选"
						: "全选"}
				</button>
				<span className="text-muted-foreground/50">·</span>
				{confirmDelAll ? (
					<span className="flex items-center gap-1">
						<button
							type="button"
							disabled={deleting}
							className="font-medium text-destructive underline underline-offset-2"
							onClick={() => deleteFiles(group.sessions.map((s) => s.file), () => setConfirmDelAll(false))}
						>
							{deleting ? "删除中…" : `确认删除全部 ${group.sessions.length} 个会话`}
						</button>
						<button
							type="button"
							className="text-muted-foreground underline underline-offset-2"
							onClick={() => setConfirmDelAll(false)}
						>
							取消
						</button>
					</span>
				) : (
					<button
						type="button"
						className="flex items-center gap-1 text-muted-foreground hover:text-destructive"
						onClick={() => setConfirmDelAll(true)}
					>
						<Trash2 className="size-3" />
						删除全部会话
					</button>
				)}
			</div>
			<div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 pb-3">
				{visible.map((s) => {
					const on = selected.has(s.id);
					return (
						<div
							key={s.id}
							className={cn(
								"group/ses relative flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left",
								on ? "bg-primary/8 hover:bg-primary/12" : "hover:bg-muted/70",
								s.is_empty && "opacity-55",
							)}
						>
							<button
								type="button"
								onClick={() => toggle(s.id)}
								className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
							>
								<span
									className={cn(
										"flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors",
										on
											? "border-primary bg-primary text-primary-foreground"
											: "border-border bg-background",
									)}
								>
									{on && <Check className="size-3" strokeWidth={3} />}
								</span>
								<span className="min-w-0 flex-1 truncate text-[12.5px]">{s.title}</span>
								{s.is_empty ? (
									<span className="shrink-0 pr-5 text-[11px] text-muted-foreground/60 group-hover/ses:invisible">
										空
									</span>
								) : (
									<span className="shrink-0 pr-5 text-[11px] text-muted-foreground tabular-nums group-hover/ses:invisible">
										{relativeTime(s.last_active * 1000)}
									</span>
								)}
							</button>
							<button
								type="button"
								title="删除该会话"
								onClick={() => deleteFiles([s.file])}
								className="absolute top-1/2 right-1.5 hidden -translate-y-1/2 rounded-md p-1 text-muted-foreground group-hover/ses:block hover:bg-muted hover:text-destructive"
							>
								<Trash2 className="size-3.5" />
							</button>
						</div>
					);
				})}
				{visible.length === 0 && (
					<p className="py-10 text-center text-[12.5px] text-muted-foreground">没有可显示的会话</p>
				)}
			</div>
			<div className="flex justify-end gap-2 border-t border-border/60 px-5 py-3">
				<Button variant="ghost" size="sm" onClick={onClose}>
					取消
				</Button>
				<Button
					size="sm"
					disabled={selected.size === 0}
					onClick={() => {
						onSave(group.cwd, [...selected]);
						onClose();
					}}
				>
					订阅 {selected.size} 个会话
				</Button>
			</div>
		</Shell>
	);
}
