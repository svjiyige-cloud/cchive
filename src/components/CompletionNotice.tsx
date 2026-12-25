/**
 * 完成提醒横幅（watch 会话/目录 turn 收尾时弹出，useWatchNotice 消费产物）：
 * 响铃在 hook 内（chimeDone），这里只渲染堆叠通知条——标题 + 任务摘要 +
 * 「切换过去」跳转按钮。右上角悬浮，不遮挡底部输入区；点跳转/关闭即清。
 */
import { ArrowRight, BellRing, X } from "lucide-react";
import type { WatchNotice } from "@/hooks/useWatchNotice";
import { cn } from "@/lib/utils";

function shortDir(cwd: string): string {
	return cwd.replace(/\/+$/, "").split("/").pop() || cwd;
}

export default function CompletionNotice({
	notices,
	onJump,
	onDismiss,
}: {
	notices: WatchNotice[];
	onJump: (n: WatchNotice) => void;
	onDismiss: (id: string) => void;
}) {
	if (!notices.length) return null;
	return (
		<div className="pointer-events-none fixed top-10 right-3 z-50 flex w-72 max-w-[calc(100vw-1.5rem)] flex-col gap-2">
			{notices.map((n) => (
				<div
					key={n.id}
					className="pointer-events-auto rounded-2xl bg-popover/95 p-3 text-[13px] text-popover-foreground shadow-lg ring-1 ring-foreground/10 backdrop-blur"
				>
					<div className="flex items-center gap-2">
						<BellRing className="size-3.5 shrink-0 text-muted-foreground" />
						<span className="min-w-0 flex-1 truncate font-medium">
							{n.subtype && n.subtype !== "success" ? "会话已结束" : "会话已完成"}
						</span>
						{n.device && n.device !== "local" && (
							<span className="shrink-0 rounded-md bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">
								{n.device}
							</span>
						)}
						<button
							type="button"
							className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
							onClick={() => onDismiss(n.id)}
							aria-label="关闭"
						>
							<X className="size-3.5" />
						</button>
					</div>
					{/* 会话标题（侧栏快照）；无快照退任务摘要，再退目录名 */}
					<div className="mt-1 line-clamp-2 text-[12px] leading-snug text-muted-foreground">
						{n.meta?.title || n.task || shortDir(n.cwd)}
					</div>
					<div className="mt-2 flex items-center gap-2">
						<button
							type="button"
							className={cn(
								"flex items-center gap-1 rounded-lg bg-foreground px-2.5 py-1 text-[12px] font-medium text-background hover:opacity-90",
								!n.meta && "cursor-not-allowed opacity-50",
							)}
							disabled={!n.meta}
							title={n.meta ? undefined : "会话不在侧栏（未订阅或已删除）"}
							onClick={() => {
								if (!n.meta) return;
								onJump(n);
								onDismiss(n.id);
							}}
						>
							切换过去
							<ArrowRight className="size-3" />
						</button>
						<span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground/70">
							{shortDir(n.cwd)}
						</span>
					</div>
				</div>
			))}
		</div>
	);
}
