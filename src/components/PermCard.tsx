import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { PermReq } from "@/lib/types";

/** 普通权限请求卡片：工具名 + 输入摘要（点击展开全文）+ 允许/拒绝 */
export default function PermCard({
	p,
	onRespond,
}: {
	p: PermReq;
	onRespond: (id: string, allow: boolean) => void;
}) {
	const [detail, setDetail] = useState(false);
	return (
		<div className="w-full rounded-2xl border border-amber-500/40 bg-amber-500/5 p-3.5">
			<div className="flex items-center gap-2 text-[13px] font-medium">
				<ShieldCheck className="size-4 text-amber-600 dark:text-amber-400" />
				Claude 请求使用 <span className="font-mono">{p.tool_name ?? "tool"}</span>
			</div>
			<button
				type="button"
				onClick={() => setDetail((v) => !v)}
				className="mt-1.5 w-full overflow-hidden rounded-xl bg-background/70 px-3 py-2 text-left font-mono text-[11px] whitespace-pre-wrap text-muted-foreground"
			>
				{JSON.stringify(p.input ?? {}, null, 2).slice(0, detail ? 4000 : 300)}
				{!detail && "…"}
			</button>
			<div className="mt-2.5 flex gap-2">
				<Button size="sm" onClick={() => onRespond(p.id, true)}>
					允许
				</Button>
				<Button size="sm" variant="outline" onClick={() => onRespond(p.id, false)}>
					拒绝
				</Button>
			</div>
		</div>
	);
}
