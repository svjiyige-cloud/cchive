/**
 * 组头「目录显示选项」下拉。两个聚合入口开同一个父目录视图，差别在成员：
 * - 把同级目录聚合到父目录＝全量（全部同级兄弟＋当前组一个不落；未订阅
 *   的自动订阅，此后同级新目录随订阅自动进视图）
 * - 按目录显示＝只把当前操作的这个目录加进父视图（增量，不覆盖已有成员）
 * - 解散目录视图＝移除父视图配置，子目录组回顶层平铺
 * - 完成时提醒＝目录级 watch：本目录下任意会话 turn 收尾响铃＋横幅跳转
 * 已在视图里的组以折叠子条目形态存在（顶层组头不再出现），天然不重复触发。
 */
import { Bell, BellOff, FolderOpen } from "lucide-react";
import type { SideGroup } from "@/components/Sidebar";

/** cwd 的父目录路径（单段路径无父） */
function parentOf(cwd: string): string | null {
	const t = cwd.replace(/\/+$/, "");
	const i = t.lastIndexOf("/");
	return i > 0 ? t.slice(0, i) : null;
}

/** 菜单可聚合的父目录（未折叠的物理 dir 组才有） */
function menuParentOf(g: SideGroup, folded: boolean): string | null {
	if (folded || g.kind !== "dir") return null;
	return parentOf(g.cwd);
}

/** 目录级完成提醒菜单项（目录视图组头与最近活跃区子组头共用）：
 *  目录树前缀命中——本目录及子目录任意会话 turn 收尾都响铃＋横幅 */
export function DirWatchItem({
	cwd,
	watched,
	onToggleWatch,
}: {
	cwd: string;
	/** 目录级完成提醒已挂（toggle 切换态） */
	watched: boolean;
	onToggleWatch: (cwd: string, on: boolean) => void;
}) {
	const short = cwd.replace(/^\/Users\/[^/]+/, "~").split("/").pop() || cwd;
	return (
		<button
			type="button"
			className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
			onClick={() => onToggleWatch(cwd, !watched)}
		>
			{watched ? (
				<BellOff className="size-3.5 text-muted-foreground" />
			) : (
				<Bell className="size-3.5 text-muted-foreground" />
			)}
			<span className="flex min-w-0 flex-col">
				{watched ? `取消目录提醒（${short}）` : `目录完成时提醒（${short}）`}
				<span className="text-[11px] text-muted-foreground">
					{watched ? "目录下会话完成不再提示" : "任意会话完成都响铃＋横幅"}
				</span>
			</span>
		</button>
	);
}

export default function DirViewMenu({
	g,
	folded,
	watched,
	onDirViewAdd,
	onDirViewDisband,
	onAggregateSiblings,
	onToggleWatch,
	onDone,
}: {
	g: SideGroup;
	folded: boolean;
	/** 目录级完成提醒已挂（toggle 切换态） */
	watched: boolean;
	onDirViewAdd: (cwd: string) => void;
	onDirViewDisband: (parent: string) => void;
	onAggregateSiblings: (cwd: string) => void;
	/** 完成提醒打/清（协议层 set_watch；目录级 kind="dir"） */
	onToggleWatch: (cwd: string, on: boolean) => void;
	onDone: () => void;
}) {
	const parent = menuParentOf(g, folded);
	return (
		<div
			className="absolute top-full right-1 z-20 min-w-44 rounded-xl bg-popover p-1 text-[0.95em] text-popover-foreground shadow-lg ring-1 ring-foreground/5"
			onPointerDown={(e) => e.stopPropagation()}
		>
			{parent ? (
				<>
					<button
						type="button"
						className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
						onClick={() => {
							onDone();
							onAggregateSiblings(g.cwd);
						}}
					>
						<FolderOpen className="size-3.5 text-muted-foreground" />
						把同级目录聚合到父目录
					</button>
					<button
						type="button"
						className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
						onClick={() => {
							onDone();
							onDirViewAdd(g.cwd);
						}}
					>
						<FolderOpen className="size-3.5 text-muted-foreground" />
						按目录显示：聚合到 {parent.replace(/^\/Users\/[^/]+/, "~").split("/").pop()}
					</button>
				</>
			) : (
				folded && (
					<button
						type="button"
						className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent"
						onClick={() => {
							onDone();
							onDirViewDisband(g.cwd);
						}}
					>
						<FolderOpen className="size-3.5 text-muted-foreground" />
						解散目录视图（恢复平铺）
					</button>
				)
			)}
			{/* 目录级完成提醒：本目录及子目录任意会话 turn 收尾都响铃＋横幅
			    （目录视图组头挂的是父目录，命中按前缀连带子目录——「目录下
			    任意一个会话」的目录树语义） */}
			<DirWatchItem
				cwd={g.cwd}
				watched={watched}
				onToggleWatch={(c, on) => {
					onDone();
					onToggleWatch(c, on);
				}}
			/>
		</div>
	);
}
