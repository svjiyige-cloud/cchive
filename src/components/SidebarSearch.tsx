import { Activity, Search, Terminal, X } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

/** 侧栏顶部搜索框 + 活跃/外部过滤 toggle：受控输入（过滤与键盘导航逻辑在
 * useSidebarSearch）。⌘⇧F 随时聚焦；空态右侧亮快捷键提示，输入后换成清空
 * 按钮。活跃按钮＝只看在跑／外部活跃的会话（与绿点同口径，事件驱动实时）；
 * 外部按钮＝只看终端里打开的会话（ghostty 里 p 命令等，s.external——
 * jsonl 首条用户行 entrypoint=cli，历史属性非运行态）。
 * 路由判定会话不再有独立视图入口——会话标题前的路由指示已经够认，搜索
 * 「路由／判定／router／judge」仍能直达（见 useSidebarSearch）。 */
export default function SidebarSearch({
	query,
	onQuery,
	activeOnly,
	onActiveOnly,
	externalOnly,
	onExternalOnly,
	onHitKey,
	runningCount,
	total,
	trailing,
}: {
	query: string;
	onQuery: (q: string) => void;
	activeOnly: boolean;
	onActiveOnly: (v: boolean) => void;
	externalOnly: boolean;
	onExternalOnly: (v: boolean) => void;
	onHitKey: (k: "up" | "down" | "enter") => void;
	/** 活跃会话数（本 UI 在跑 ∪ 外部 cc 写入，与过滤同口径） */
	runningCount: number;
	/** 可搜的会话总数（未归档 ∪ 归档，搜索范围口径）：placeholder 顺带展示 */
	total: number;
	/** 行尾附加位（过滤按钮右侧，放三点菜单等） */
	trailing?: ReactNode;
}) {
	const { t } = useT();
	const inputRef = useRef<HTMLInputElement>(null);
	// ⌘⇧F / Ctrl+⇧F 聚焦侧栏会话搜索（⌘K 让位全局搜索浮层；会话内搜索是 ⌘F）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
				// 全局搜索浮层打开时不抢焦点（模态在顶）
				if (document.querySelector("[data-cmd-palette]")) return;
				e.preventDefault();
				inputRef.current?.focus();
				inputRef.current?.select();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	return (
		<div className="flex items-stretch gap-1.5 px-3 pb-2">
			<div className="group/search flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-sidebar-border bg-sidebar-accent/40 px-2.5 py-1.5 transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
				<Search className="size-[0.95em] shrink-0 text-muted-foreground" />
				<input
					ref={inputRef}
					value={query}
					onChange={(e) => onQuery(e.target.value)}
					onKeyDown={(e) => {
						// 键盘导航：↑↓ 循环选中、Enter 打开（判定在 useSidebarSearch）
						if (e.key === "ArrowDown" || e.key === "ArrowUp") {
							e.preventDefault();
							onHitKey(e.key === "ArrowDown" ? "down" : "up");
						} else if (e.key === "Enter") {
							e.preventDefault();
							onHitKey("enter");
						} else if (e.key === "Escape" && query) {
							e.stopPropagation();
							onQuery("");
						}
					}}
					placeholder={total > 0 ? t("sidebar.searchWithTotal", { total }) : t("sidebar.search")}
					autoComplete="off"
					autoCorrect="off"
					autoCapitalize="off"
					spellCheck={false}
					className="w-full bg-transparent text-[1em] outline-none placeholder:text-muted-foreground"
				/>
				{query ? (
					<button
						type="button"
						title={t("common.clear")}
						onClick={() => onQuery("")}
						className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:text-foreground"
					>
						<X className="size-[0.95em]" />
					</button>
				) : (
					<KbdGroup className="group-focus-within/search:hidden touch-hide">
						<Kbd className="h-[1.45em] min-w-[1.45em] px-1 text-[0.72em] font-normal">⌘⇧</Kbd>
						<Kbd className="h-[1.45em] min-w-[1.45em] px-1 text-[0.72em] font-normal">F</Kbd>
					</KbdGroup>
				)}
			</div>
			<Tooltip>
				<TooltipTrigger
					render={(props) => (
						<button
							{...props}
							type="button"
							onClick={() => onActiveOnly(!activeOnly)}
							className={cn(
								"relative flex shrink-0 items-center justify-center rounded-xl border px-2 transition-colors",
								activeOnly
									? "border-emerald-500/50 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
									: "border-sidebar-border bg-sidebar-accent/40 text-muted-foreground hover:text-foreground",
							)}
						>
							<Activity className="size-[1.05em]" />
							{runningCount > 0 && (
								// 角标 ring 用侧栏底色描边：选中态的翠绿底上也能切出轮廓
								<span className="absolute top-0 right-0 flex h-3.5 min-w-3.5 -translate-y-1/2 translate-x-1/2 items-center justify-center rounded-full bg-emerald-500 px-[3px] text-[9px] font-semibold leading-none text-white ring-2 ring-sidebar tabular-nums">
									{runningCount > 99 ? "99+" : runningCount}
								</span>
							)}
						</button>
					)}
				/>
				<TooltipContent>{t("sidebar.activeOnly")}</TooltipContent>
			</Tooltip>
			<Tooltip>
				<TooltipTrigger
					render={(props) => (
						<button
							{...props}
							type="button"
							onClick={() => onExternalOnly(!externalOnly)}
							className={cn(
								"flex shrink-0 items-center justify-center rounded-xl border px-2 transition-colors",
								externalOnly
									? "border-sky-500/50 bg-sky-500/15 text-sky-600 dark:text-sky-400"
									: "border-sidebar-border bg-sidebar-accent/40 text-muted-foreground hover:text-foreground",
							)}
						>
							<Terminal className="size-[1.05em]" />
						</button>
					)}
				/>
				<TooltipContent>{t("sidebar.externalOnly")}</TooltipContent>
			</Tooltip>
			{trailing}
		</div>
	);
}
