import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { Kbd, KbdGroup } from "@/components/ui/kbd";

interface ChatSearchProps {
	query: string;
	onQuery: (q: string) => void;
	/** 命中总数 */
	hits: number;
	/** 当前命中序号（-1 = 无选中） */
	idx: number;
	onPrev: () => void;
	onNext: () => void;
	onClose: () => void;
}

/** 会话内搜索条（header 下方细条）：n/m 计数 + 上下轮转。
 * ⏎ 下一条 / ⇧⏎ 上一条 / Esc 关闭；IME 组合尾随 keydown 规避同 ChatComposer。 */
export default function ChatSearch({
	query,
	onQuery,
	hits,
	idx,
	onPrev,
	onNext,
	onClose,
}: ChatSearchProps) {
	const inputRef = useRef<HTMLInputElement>(null);
	const imeEndedAt = useRef(0);
	const isImeTailKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) =>
		e.timeStamp - imeEndedAt.current < 100;

	// 打开即聚焦（条件渲染挂载，无需跟踪 open）；已打开时再按 ⌘F 找回焦点
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f") {
				e.preventDefault();
				inputRef.current?.focus();
				inputRef.current?.select();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	return (
		<div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/70 px-4 select-none">
			<Search className="size-3.5 shrink-0 text-muted-foreground" />
			<input
				ref={inputRef}
				value={query}
				onChange={(e) => onQuery(e.target.value)}
				onCompositionEnd={(e) => {
					imeEndedAt.current = e.timeStamp;
				}}
				onKeyDown={(e) => {
					if (isImeTailKeyDown(e)) return;
					if (e.key === "Enter") {
						e.preventDefault();
						e.shiftKey ? onPrev() : onNext();
					} else if (e.key === "Escape") {
						e.preventDefault();
						onClose();
					}
				}}
				placeholder="搜索本会话内容…"
				autoComplete="off"
				autoCorrect="off"
				autoCapitalize="off"
				spellCheck={false}
				className="w-64 bg-transparent text-[12.5px] outline-none placeholder:text-muted-foreground"
			/>
			{query ? null : (
				<KbdGroup className="shrink-0 touch-hide">
					<Kbd className="h-5 min-w-5 px-1 font-normal text-[10px]">⌘</Kbd>
					<Kbd className="h-5 min-w-5 px-1 font-normal text-[10px]">F</Kbd>
				</KbdGroup>
			)}
			<span className="w-14 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">
				{hits ? `${idx + 1}/${hits}` : "无结果"}
			</span>
			<button
				type="button"
				title="上一个（⇧⏎）"
				onClick={onPrev}
				disabled={!hits}
				className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
			>
				<ChevronUp className="size-3.5" />
			</button>
			<button
				type="button"
				title="下一个（⏎）"
				onClick={onNext}
				disabled={!hits}
				className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
			>
				<ChevronDown className="size-3.5" />
			</button>
			<button
				type="button"
				title="关闭（Esc）"
				onClick={onClose}
				className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
			>
				<X className="size-3.5" />
			</button>
		</div>
	);
}
