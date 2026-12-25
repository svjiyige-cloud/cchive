import { BellRing, ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProcStatus, SessionMeta } from "@/lib/types";
import type { SideGroup } from "@/components/Sidebar";
import { sub } from "@/lib/ipc";
import { useT } from "@/i18n";

export interface PendingTarget {
	id: string;
	file: string;
	cwd: string;
	title: string;
}

/** 菜单栏图标菜单项（goto:sid）→ 直切会话，与横幅同一入口。
 * onSelect 经 ref 解耦：调用点可在 selectSession 定义之前 */
export function useTrayGoto(groups: SideGroup[], onSelect: (t: PendingTarget) => void) {
	const cb = useRef(onSelect);
	cb.current = onSelect;
	useEffect(() => {
		const un = sub<{ sid: string }>("tray://goto", (p) => {
			const sid = p?.sid;
			if (!sid) return;
			for (const g of groups)
				for (const s of g.sessions)
					if (s.id === sid) {
						cb.current(s);
						return;
					}
		});
		return () => {
			un.then((f) => f());
		};
	}, [groups]);
}

/**
 * 顶部横幅：其它会话挂着待处理的人工请求（ask/permission）时提示，
 * 点击直切该会话（切过去 selectSession 会从 pending_requests 恢复卡片）。
 * 当前视图自身的挂起不提示——卡片就在眼前。
 */
export default function PendingBanner({
	statuses,
	groups,
	viewKey,
	onSelect,
}: {
	statuses: ProcStatus[];
	groups: SideGroup[];
	viewKey: string | null;
	onSelect: (t: PendingTarget) => void;
}) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	const pending = useMemo(() => {
		const byId = new Map<string, SessionMeta>();
		for (const g of groups) for (const s of g.sessions) byId.set(s.id, s);
		return statuses
			.filter((s) => s.running && s.pending_perms > 0 && s.key !== viewKey)
			.map((s) => {
				const meta = byId.get(s.key) ?? (s.live_sid ? byId.get(s.live_sid) : undefined);
				return {
					id: s.key,
					file: meta?.file ?? "",
					cwd: s.cwd,
					title: meta?.title ?? (s.cwd.split("/").pop() || t("status.sessionFallback")),
				};
			});
	}, [statuses, groups, viewKey, t]);

	if (!pending.length) return null;
	const one = pending[0];
	return (
		<div className="fixed top-3 left-1/2 z-40 -translate-x-1/2">
			<button
				type="button"
				onClick={() => (pending.length === 1 ? onSelect(one) : setOpen((v) => !v))}
				className="flex items-center gap-2 rounded-full border border-amber-500/50 bg-amber-500/10 px-3.5 py-1.5 text-[12.5px] font-medium text-amber-700 shadow-lg backdrop-blur hover:bg-amber-500/20 dark:text-amber-300"
			>
				<span className="relative flex size-1.5">
					<span className="cc-ping absolute inline-flex size-1.5 rounded-full bg-amber-500" />
					<span className="relative inline-flex size-1.5 rounded-full bg-amber-500" />
				</span>
				{pending.length === 1 ? (
					<span className="max-w-64 truncate">{t("status.pendingOne", { title: one.title })}</span>
				) : (
					<>
						<span>{t("status.pendingMany", { n: pending.length })}</span>
						<ChevronDown className={`size-3.5 transition-transform ${open && "rotate-180"}`} />
					</>
				)}
				<BellRing className="size-3.5 opacity-70" />
			</button>
			{open && pending.length > 1 && (
				<div className="mt-1.5 max-h-72 w-72 overflow-y-auto rounded-xl border border-border/60 bg-card p-1 shadow-2xl">
					{pending.map((t) => (
						<button
							key={t.id}
							type="button"
							onClick={() => {
								setOpen(false);
								onSelect(t);
							}}
							className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] hover:bg-muted/70"
						>
							<span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
							<span className="truncate">{t.title}</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
}
