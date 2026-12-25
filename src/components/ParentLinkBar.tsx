/**
 * 子会话顶部的「来自主会话」跳转条：分发关联（lineage）在载荷里带出，
 * 点击按主会话 id 解析并打开（快照标题仅展示——主会话后续改名/归档不
 * 影响按 id 跳转；不在侧栏订阅也能打开）。
 */
import { CornerLeftUp } from "lucide-react";
import type { ParentLink } from "@/lib/types";

export default function ParentLinkBar({
	link,
	onOpen,
}: {
	link: ParentLink;
	onOpen: (link: ParentLink) => void;
}) {
	const title = link.title?.trim() || `${link.sid.slice(0, 8)}…`;
	return (
		<button
			type="button"
			onClick={() => onOpen(link)}
			title={link.sid}
			className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-muted/40 px-3 py-1.5 text-left text-[12px] text-muted-foreground hover:bg-muted"
		>
			<CornerLeftUp className="size-3.5 shrink-0" />
			<span className="shrink-0">来自主会话</span>
			<span className="max-w-[40%] truncate font-medium text-foreground">{title}</span>
			<span className="shrink-0 text-muted-foreground/60">点击跳转</span>
		</button>
	);
}
