/**
 * 侧栏「已归档」分组：记录保留、仅侧栏隐藏，可查看/恢复（参与搜索过滤）。
 * 从 Sidebar 拆出（文件长度守卫）；hover 态自持，与主列表互不影响
 */
import { useState } from "react";
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, MessageSquare, Trash2 } from "lucide-react";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn, relativeTime } from "@/lib/utils";
import type { SessionMeta } from "@/lib/types";

export const ARCHIVED_KEY = "cchive-archived";

export function ArchivedSection({
	shown,
	total,
	open,
	selId,
	onToggle,
	onClear,
	onUnarchive,
	onSelect,
}: {
	/** 搜索/过滤后的可见归档（useSidebarSearch 产出） */
	shown: SessionMeta[];
	/** 全量归档数（清除菜单提示用） */
	total: number;
	/** 手动折叠态（当前形态集合里含 ARCHIVED_KEY＝折叠；过滤态默认展开） */
	open: boolean;
	selId: string | null;
	onToggle: () => void;
	onClear: (mode: "keep" | "delete") => void;
	onUnarchive: (id: string) => void;
	onSelect: (m: { id: string; file: string; cwd: string; title: string }) => void;
}) {
	const [hoverArch, setHoverArch] = useState(false);
	const [hoverSes, setHoverSes] = useState<string | null>(null);
	if (!shown.length) return null;

	return (
		<div className="mt-1 border-t border-sidebar-border/60 px-2 pt-1 pb-1.5">
			<div
				className="flex items-center hover:bg-sidebar-accent/50"
				onMouseEnter={() => setHoverArch(true)}
				onMouseLeave={() => setHoverArch(false)}
			>
				<button
					type="button"
					onClick={onToggle}
					className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[0.92em] text-muted-foreground"
				>
					{open ? (
						<ChevronDown className="size-[0.95em] shrink-0" />
					) : (
						<ChevronRight className="size-[0.95em] shrink-0" />
					)}
					<Archive className="size-[1.05em] shrink-0" />
					<span className="font-medium">已归档</span>
					<span className="shrink-0 text-[0.88em] text-muted-foreground/70 tabular-nums">
						{shown.length}
					</span>
				</button>
				{/* 一键清除：hover 出现，两种口径 */}
				<DropdownMenu>
					<DropdownMenuTrigger
						render={(props) => (
							<button
								{...props}
								type="button"
								title="一键清除归档"
								className={cn(
									"shrink-0 rounded-md py-1 pr-2 pl-1 text-muted-foreground/70 transition-opacity hover:bg-sidebar-accent hover:text-foreground",
									hoverArch ? "opacity-100" : "opacity-0",
								)}
							>
								<Trash2 className="size-[0.9em]" />
							</button>
						)}
					/>
					<DropdownMenuContent align="end" className="min-w-56">
						<DropdownMenuLabel>清除 {total} 个归档</DropdownMenuLabel>
						<DropdownMenuItem onClick={() => onClear("keep")}>
							<ArchiveRestore />
							<span className="flex flex-col font-normal">
								全部恢复到侧栏
								<span className="text-[11px] text-muted-foreground">
									仅清归档标记，记录原样保留
								</span>
							</span>
						</DropdownMenuItem>
						<DropdownMenuItem variant="destructive" onClick={() => onClear("delete")}>
							<Trash2 />
							<span className="flex flex-col font-normal">
								彻底删除全部记录
								<span className="text-[11px] text-muted-foreground">
									会话记录移入回收站（7 天内可恢复）
								</span>
							</span>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{open && (
				<div className="mt-0.5 pb-3">
					{shown.map((s) => (
						<div
							key={s.id}
							data-ses-id={s.id}
							className={cn(
								"relative rounded-lg",
								selId === s.id ? "bg-sidebar-accent/50" : "hover:bg-sidebar-accent/40",
							)}
							onMouseEnter={() => setHoverSes(s.id)}
							onMouseLeave={() => setHoverSes((h) => (h === s.id ? null : h))}
						>
							<button
								type="button"
								onClick={() => onSelect({ id: s.id, file: s.file, cwd: s.cwd, title: s.title })}
								className="flex w-full items-center gap-2 rounded-lg py-1.5 pr-2 pl-7 text-left opacity-70"
							>
								<MessageSquare className="size-[0.95em] shrink-0 text-muted-foreground/70" />
								<span className="flex-1 truncate text-[0.95em] text-sidebar-foreground/70">
									{s.title}
								</span>
								<span
									className={cn(
										"shrink-0 pr-5 text-[0.85em] text-muted-foreground/60 tabular-nums",
										// visibility 替代 opacity 淡出：规避 WKWebView 合成层重绘不稳定
										hoverSes === s.id && "invisible",
									)}
								>
									{relativeTime(s.last_active * 1000)}
								</span>
							</button>
							{hoverSes === s.id && (
								<button
									type="button"
									title="恢复到侧栏"
									onClick={(e) => {
										e.stopPropagation();
										onUnarchive(s.id);
									}}
									className="absolute top-1/2 right-[30px] -translate-y-1/2 rounded-md p-0.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
								>
									<ArchiveRestore className="size-[0.95em]" />
								</button>
							)}
						</div>
					))}
				</div>
			)}
		</div>
	);
}
