import { Bot, CornerDownLeft, FileText, Loader2, MessageSquare, Newspaper, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import useDebouncedValue from "@/hooks/useDebouncedValue";
import { call } from "@/lib/ipc";
import type { ContentHit, DigestGroup, DigestItem, SessionMeta } from "@/lib/types";
import { cn } from "@/lib/utils";

/** 模糊子序列匹配：k 的字符按序出现即可（fzf 式，大小写不敏感）——
 *  记漏一两个字／词序有偏差也能命中（「登录面」→「修复登录页面布局」）；
 *  单字符不走（误命中太宽） */
function fuzzySubseq(text: string, k: string): boolean {
	if (k.length < 2) return false;
	let i = 0;
	for (const ch of text) {
		if (ch === k[i]) i++;
		if (i >= k.length) return true;
	}
	return false;
}

/** 标题层单会话命中（与侧栏搜索同口径：标题、项目路径或会话 id——粘 id 直达）。
 *  substring 不中再走模糊子序列（标题/项目名），全局「模糊」搜索名副其实 */
function sessionMatches(s: SessionMeta, k: string): boolean {
	const t = s.title.toLowerCase();
	const c = s.cwd.toLowerCase();
	if (t.includes(k) || c.includes(k) || s.id.toLowerCase().includes(k)) return true;
	return fuzzySubseq(t, k) || fuzzySubseq(c, k);
}

/** digest 层单会话命中段：标题或任一总结段正文匹配（取前 3 段展示） */
function digestHits(s: DigestGroup["sessions"][number], k: string): DigestItem[] {
	if (s.title.toLowerCase().includes(k)) return s.items.slice(0, 3);
	return s.items.filter((it) => it.text.toLowerCase().includes(k)).slice(0, 3);
}

/** digest 命中行的上下文摘录：命中词前后各 ~60 字 */
function excerpt(text: string, k: string): string {
	const i = text.toLowerCase().indexOf(k);
	if (i < 0) return text.slice(0, 140);
	const from = Math.max(0, i - 60);
	const to = Math.min(text.length, i + k.length + 80);
	return (from > 0 ? "…" : "") + text.slice(from, to).replace(/\n+/g, " ") + (to < text.length ? "…" : "");
}

type SelArg = { id: string; file: string; cwd: string; title: string };
type Row =
	| { kind: "title"; m: SelArg }
	| { kind: "digest"; m: SelArg; item: DigestItem }
	| { kind: "deep"; m: SelArg; hit: ContentHit };

/**
 * 全局搜索浮层（⌘K）：三级渐进——标题/项目路径（内存，即时）→ 总结速览
 * （digest 磁盘缓存，标题层无命中才加载）→ 深入内容搜索（全 jsonl 流式
 * 扫描，前两级都无命中时自动跑一次；扫描含归档会话）。都找不到可
 * 「让 Agent 帮找」——按描述全盘 rg 会话日志，结果链接点击直达。
 * 原侧栏会话搜索快捷键改为 ⌘⇧F。
 */
export default function CommandPalette({
	open,
	onClose,
	groups,
	archivedSessions,
	onSelectSession,
	onAgentFind,
}: {
	open: boolean;
	onClose: () => void;
	/** 订阅分组全量（不经侧栏归档过滤——全局搜索搜全部） */
	groups: { cwd: string; sessions: SessionMeta[] }[];
	archivedSessions: SessionMeta[];
	onSelectSession: (m: SelArg) => void;
	/** Agent 帮找：按自然语言描述全盘搜会话（App 侧建会话派活） */
	onAgentFind: (q: string) => void;
}) {
	const [query, setQuery] = useState("");
	const k = useDebouncedValue(query.trim().toLowerCase(), 150);
	const [selIdx, setSelIdx] = useState(-1);
	const inputRef = useRef<HTMLInputElement>(null);
	// IME 组合期双层防线（同 ChatComposer/ChatSearch 范式）：组合中的 keydown
	// 看 isComposing；WebKit 里组合结束那次 keydown 在 compositionend 之后才
	// 派发、isComposing 已 false——按「与 compositionend 时间戳几乎重合」识别
	// （同一次物理按键相差几 ms，人手下一次按键远超 100ms）。否则中文输入法
	// 敲回车确认候选词会被当成「选中第一条结果」，浮层自己搜了
	const imeEndedAt = useRef(0);
	const isImeTailKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) =>
		e.timeStamp - imeEndedAt.current < 100;

	// digest 层缓存：单次打开期内复用（会话内敲键不重复 invoke）
	const [digest, setDigest] = useState<DigestGroup[] | null>(null);
	const [digestLoading, setDigestLoading] = useState(false);

	// 深入搜索：只在当前关键词下人工触发；换词即作废重来
	const [deep, setDeep] = useState<{ loading: boolean; hits: ContentHit[] | null }>({
		loading: false,
		hits: null,
	});
	useEffect(() => setDeep({ loading: false, hits: null }), [k]);

	// 打开即聚焦；digest 缓存随打开失效重拉——总结数据随会话演进，常驻
	// 缓存会让上次打开之后的新总结永远搜不到；重复拉取由 Rust 侧
	// mtime＋size 增量缓存兜底（未变文件直接回缓存），代价极小
	useEffect(() => {
		if (open) {
			setQuery("");
			setSelIdx(-1);
			setDigest(null);
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	}, [open]);

	// 层1：标题/项目路径（纯内存）
	const titleHits = useMemo(() => {
		if (!k) return [];
		return [
			...groups.flatMap((g) => g.sessions),
			...archivedSessions,
		].filter((s) => sessionMatches(s, k));
	}, [groups, archivedSessions, k]);

	// 层2：总结速览——标题层无命中才按需加载（一次性），此后内存过滤
	const needDigest = open && !!k && titleHits.length === 0;
	useEffect(() => {
		if (!needDigest || digest) return;
		let live = true;
		setDigestLoading(true);
		call<DigestGroup[]>("digest_groups")
			.then((d) => live && setDigest(d))
			.catch(() => live && setDigest([]))
			.finally(() => live && setDigestLoading(false));
		return () => {
			live = false;
		};
	}, [needDigest, digest]);

	const digestRows = useMemo(() => {
		if (!k || !digest || titleHits.length > 0) return [];
		const rs: Row[] = [];
		for (const g of digest) {
			for (const s of g.sessions) {
				for (const item of digestHits(s, k)) {
					rs.push({
						kind: "digest",
						m: { id: s.session_id, file: s.file, cwd: g.cwd, title: s.title },
						item,
					});
				}
			}
		}
		return rs.slice(0, 12);
	}, [digest, k, titleHits.length]);

	// 层3：深入搜索——前两级都无命中时自动跑一次（每词一次；含归档会话）。
	// 换词即作废重来；「找不到之前的会话」大抵内容词只在这一层命中，
	// 藏在手动按钮后面等于没有（2026-11-12 用户反馈全局搜索找不到）
	const deepTriggered =
		!!k && titleHits.length === 0 && !!digest && !digestLoading && digestRows.length === 0;
	useEffect(() => {
		if (!deepTriggered || deep.loading || deep.hits !== null) return;
		setDeep({ loading: true, hits: null });
		call<ContentHit[]>("content_search", { q: query.trim() })
			.then((hits) => setDeep({ loading: false, hits }))
			.catch(() => setDeep({ loading: false, hits: [] }));
	}, [deepTriggered, deep.loading, deep.hits, query]);

	const deepRows: Row[] = useMemo(() => {
		if (!deep.hits) return [];
		return deep.hits
			.slice(0, 20)
			.map((hit) => ({ kind: "deep" as const, m: { id: hit.session_id, file: hit.file, cwd: hit.cwd, title: hit.title }, hit }));
	}, [deep.hits]);

	// 键盘候选：标题层 → digest 层 → 深入层（与视觉顺序一致）
	const rows: Row[] = useMemo(
		() => [...titleHits.map((m) => ({ kind: "title" as const, m })), ...digestRows, ...deepRows],
		[titleHits, digestRows, deepRows],
	);
	useEffect(() => setSelIdx(-1), [k]);
	const pick = (r: Row | undefined) => {
		if (!r) return;
		onSelectSession(r.m);
		onClose();
	};

	if (!open) return null;
	const empty = !!k && titleHits.length === 0 && digestRows.length === 0 && deepRows.length === 0;

	return (
		<div
			data-cmd-palette=""
			className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 p-6 pt-[12vh] backdrop-blur-[2px]"
			onClick={onClose}
		>
			<div
				className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-border/60 bg-card shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				{/* 输入区 */}
				<div className="flex items-center gap-2.5 border-b border-border/60 px-4">
					<Search className="size-4 shrink-0 text-muted-foreground" />
					<input
						ref={inputRef}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onCompositionEnd={(e) => {
							imeEndedAt.current = e.timeStamp;
						}}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing || isImeTailKeyDown(e)) return;
							if (e.key === "ArrowDown" || e.key === "ArrowUp") {
								e.preventDefault();
								const n = rows.length;
								if (n)
									setSelIdx((i) =>
										i < 0 ? (e.key === "ArrowUp" ? n - 1 : 0) : (i + (e.key === "ArrowUp" ? -1 : 1) + n) % n,
									);
							} else if (e.key === "Enter") {
								e.preventDefault();
								pick(rows[Math.max(selIdx, 0)]);
							} else if (e.key === "Escape") {
								e.preventDefault();
								onClose();
							}
						}}
						placeholder="搜索会话标题、总结速览…"
						autoComplete="off"
						autoCorrect="off"
						autoCapitalize="off"
						spellCheck={false}
						className="h-12 w-full min-w-0 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground"
					/>
					{query ? (
						<button
							type="button"
							title="清空"
							onClick={() => setQuery("")}
							className="shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground"
						>
							<X className="size-4" />
						</button>
					) : (
						<KbdGroup className="shrink-0 touch-hide">
							<Kbd className="h-[1.45em] min-w-[1.45em] px-1 text-[0.72em] font-normal">esc</Kbd>
						</KbdGroup>
					)}
				</div>

				{/* 结果区 */}
				<div className="min-h-0 flex-1 overflow-y-auto p-2">
					{!k ? (
						<div className="px-3 py-6 text-center text-[12px] text-muted-foreground">
							先搜会话标题与项目路径；没有再搜总结速览；都没有可手动深入搜索全部内容
						</div>
					) : empty && digestLoading ? (
						<div className="flex items-center justify-center gap-2 px-3 py-6 text-[12px] text-muted-foreground">
							<Loader2 className="size-3.5 animate-spin" /> 正在搜索总结速览…
						</div>
					) : empty && deep.loading ? (
						<div className="px-3 py-6 text-center">
							<div className="flex items-center justify-center gap-2 text-[12px] text-muted-foreground">
								<Loader2 className="size-3.5 animate-spin" /> 正在扫描会话内容…
							</div>
							<button
								type="button"
								onClick={() => {
									onAgentFind(query.trim());
									onClose();
								}}
								className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-muted/50 px-3 py-1.5 text-[12px] font-medium hover:bg-muted"
							>
								<Bot className="size-3.5" /> 不等扫描，让 Agent 帮找
							</button>
						</div>
					) : empty && deep.hits?.length === 0 ? (
						<div className="px-3 py-6 text-center">
							<div className="text-[12px] text-muted-foreground">三层搜索都没有命中</div>
							<button
								type="button"
								onClick={() => {
									onAgentFind(query.trim());
									onClose();
								}}
								className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-muted/50 px-3 py-1.5 text-[12px] font-medium hover:bg-muted"
							>
								<Bot className="size-3.5" /> 让 Agent 帮找
							</button>
						</div>
					) : (
						<>
							{titleHits.length > 0 && (
								<SectionLabel>会话 · {titleHits.length}</SectionLabel>
							)}
							{rows.map((r, i) => (
								<button
									type="button"
									key={`${r.kind}:${r.m.id}:${r.kind === "digest" ? r.item.uuid : r.kind === "deep" ? i : "t"}`}
									className={cn(
										"flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-left transition-colors",
										i === selIdx ? "bg-muted" : "hover:bg-muted/60",
									)}
									onMouseEnter={() => setSelIdx(i)}
									onClick={() => pick(r)}
								>
									{r.kind === "title" ? (
										<MessageSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
									) : r.kind === "digest" ? (
										<Newspaper className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
									) : (
										<FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
									)}
									<span className="min-w-0 flex-1">
										<span className="flex min-w-0 items-center gap-2">
											<span className="truncate text-[13px] font-medium">{r.m.title}</span>
											<span className="shrink-0 text-[10.5px] text-muted-foreground/70">
												{r.m.cwd.replace(/^\/Users\/[^/]+/, "~")}
											</span>
											{r.kind === "digest" && (
												<span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
													第 {r.item.turn} 轮
												</span>
											)}
											{r.kind === "deep" && (
												<span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums">
													{r.hit.count} 处
												</span>
											)}
										</span>
										{(r.kind === "digest" || r.kind === "deep") && (
											/* 摘录固定占位两行（em 随字号走）：一／两行换行结果不同也不改变行高 */
											<span className="mt-0.5 block line-clamp-2 min-h-[3.25em] text-[12px] leading-relaxed text-muted-foreground">
												{r.kind === "digest"
													? excerpt(r.item.text, k)
													: r.hit.preview}
											</span>
										)}
									</span>
									{/* 选中图标常驻占位（未选中 invisible）：若按选中态挂卸，hover 时
									    内容可用宽度骤变，摘录在两行与一行间重排，行高跳动感即来于此 */}
									<CornerDownLeft
										className={cn(
											"mt-0.5 size-3.5 shrink-0 text-muted-foreground/60",
											i === selIdx ? "visible" : "invisible",
										)}
									/>
								</button>
							))}
							{/* 有结果但可能不是想要的：Agent 帮找常驻入口（语义搜全部
							    会话内容，比关键词 substring 强得多） */}
							{k && (
								<button
									type="button"
									onClick={() => {
										onAgentFind(query.trim());
										onClose();
									}}
									className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
								>
									<Bot className="size-3.5" /> 没找到想要的？让 Agent 帮找
								</button>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	);
}

function SectionLabel({ children }: { children: React.ReactNode }) {
	return (
		<div className="px-3 pt-2 pb-1 text-[10.5px] font-medium tracking-wide text-muted-foreground/70">
			{children}
		</div>
	);
}
