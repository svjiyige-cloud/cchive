import { Archive, ArrowLeft, Crosshair, FolderOpen, MessageSquare, Newspaper, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import Markdown from "react-markdown";
import { mdUrlTransform } from "@/lib/md";
import remarkGfm from "remark-gfm";
import { Virtuoso } from "react-virtuoso";
import { MarkdownCode } from "@/components/CodeBlock";
import { Button } from "@/components/ui/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { call, dragRegionProps, ipcRuntime } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import type { DigestGroup, DigestItem, DigestSession } from "@/lib/types";

/** 侧栏入口按钮（本文件维护，Sidebar 只加一行引用） */
export function DigestEntryButton({ onOpen }: { onOpen: () => void }) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={(props) => (
					<Button {...props} variant="ghost" size="icon-sm" onClick={onOpen}>
						<Newspaper className="size-4" />
					</Button>
				)}
			/>
			<TooltipContent>会话总结速览</TooltipContent>
		</Tooltip>
	);
}

/** 卡片时间：本年省年份，跨年带年份 */
function fmtTime(unix: number, iso: string | null): string {
	const d = iso ? new Date(iso) : new Date(unix * 1000);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	const now = new Date();
	const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	return d.getFullYear() === now.getFullYear()
		? md
		: `${d.getFullYear()}-${md}`;
}

interface DigestViewProps {
	onBack: () => void;
	/** 点卡片跳回对应会话（与侧栏点开同款载荷）；带 uuid 时定位到对应片段 */
	onSelectSession: (
		m: { id: string; file: string; cwd: string; title: string },
		focusUuid?: string,
	) => void;
	/** 读完即归档：与侧栏同款入口（会终止在跑进程），toast 口径也在那侧 */
	onArchive: (id: string) => void;
}

export default function DigestView({ onBack, onSelectSession, onArchive }: DigestViewProps) {
	const narrow = useIsNarrow();
	const [groups, setGroups] = useState<DigestGroup[] | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	// 按需拉取一次（挂载即提取，缓存命中秒回）；无轮询，手动刷新重 invoke
	const load = useCallback(() => {
		setLoading(true);
		setError(null);
		call<DigestGroup[]>("digest_groups")
			.then(setGroups)
			.catch((e) => setError(String(e)))
			.finally(() => setLoading(false));
	}, []);
	useEffect(() => {
		load();
	}, [load]);

	// 扁平行：项目头 → 会话头 → 轮次卡片（会话内轮次升序、会话/项目均按最新降序，服务端已排好）
	const rows = useMemo(() => {
		type Row =
			| { kind: "head"; key: string; cwd: string; count: number }
			| {
					kind: "session";
					key: string;
					cwd: string;
					session: DigestSession;
			  }
			| {
					kind: "card";
					key: string;
					item: DigestItem;
					/** 定位回原会话所需（卡片跳转用，不逐条存在 item 里） */
					sessionId: string;
					file: string;
					cwd: string;
					title: string;
			  };
		const rs: Row[] = [];
		for (const g of groups ?? []) {
			rs.push({
				kind: "head",
				key: `head:${g.cwd}`,
				cwd: g.cwd,
				count: g.sessions.reduce((a, s) => a + s.items.length, 0),
			});
			for (const ses of g.sessions) {
				rs.push({ kind: "session", key: `ses:${ses.session_id}`, cwd: g.cwd, session: ses });
				for (const it of ses.items) {
					rs.push({
						kind: "card",
						key: `${ses.session_id}:${it.uuid}`,
						item: it,
						sessionId: ses.session_id,
						file: ses.file,
						cwd: g.cwd,
						title: ses.title,
					});
				}
			}
		}
		return rs;
	}, [groups]);
	const total = useMemo(
		() => (groups ?? []).reduce((a, g) => a + g.sessions.reduce((b, s) => b + s.items.length, 0), 0),
		[groups],
	);

	// 快速归档：本地立即移出阅读流（Rust 端 digest 同口径过滤归档，重拉一致）
	const archiveHere = useCallback(
		(sid: string) => {
			setGroups((gs) =>
				(gs ?? [])
					.map((g) => ({ ...g, sessions: g.sessions.filter((s) => s.session_id !== sid) }))
					.filter((g) => g.sessions.length > 0),
			);
			onArchive(sid);
		},
		[onArchive],
	);

	return (
		// main 自身铺拖拽属性：header 让位红绿灯用的是 mt-7（margin），顶部
		// 28px 条不属于 header（ChatView 是 padding、属于 header 可拖），这里
		// 由 main 兜住可拖；列表区点击落在卡片元素上，不受影响
		<main className="flex min-w-0 flex-1 flex-col" {...dragRegionProps()}>
			{/* header（桌面态上移让位红绿灯，与 ChatView 同款）。drag region
			    属性只对直接挂的元素生效、不继承子树——非交互子元素逐个铺
			    dragRegionProps()，button 等可点元素天然不挂（2026-10-22 与
			    ChatView／Sidebar 统一口径） */}
			<header
				className={
					"flex h-13 shrink-0 items-center gap-3 border-b border-border/70 px-4 select-none " +
					(ipcRuntime() === "desktop" ? "mt-7" : "")
				}
				{...dragRegionProps()}
			>
				{narrow && (
					<Button variant="ghost" size="icon-sm" title="返回列表" onClick={onBack}>
						<ArrowLeft className="size-4" />
					</Button>
				)}
				<div className="flex min-w-0 flex-1 items-center gap-2" {...dragRegionProps()}>
					{/* svg 内部的 path 才是点击目标、svg 挂属性够不着——
					    pointer-events-none 让命中穿透到挂了属性的父元素 */}
					<Newspaper className="pointer-events-none size-4 shrink-0 text-muted-foreground" />
					<span className="text-[13px] font-medium" {...dragRegionProps()}>
						会话总结速览
					</span>
					{!loading && !error && (
						<span
							className="shrink-0 text-[11px] text-muted-foreground tabular-nums"
							{...dragRegionProps()}
						>
							{total} 段
						</span>
					)}
				</div>
				<Tooltip>
					<TooltipTrigger
						render={(props) => (
							<Button {...props} variant="ghost" size="icon-sm" title="重新提取" onClick={load}>
								<RefreshCw className={cn("size-4", loading && "animate-spin")} />
							</Button>
						)}
					/>
					<TooltipContent>重新提取（会话有更新时刷新）</TooltipContent>
				</Tooltip>
			</header>

			{/* 列表（虚拟滚动：项目头＋卡片混排） */}
			{loading ? (
				<div className="flex-1 px-4 py-5">
					<div className="mx-auto flex max-w-3xl flex-col gap-4">
						<Skeleton className="h-5 w-40" />
						<Skeleton className="h-28 w-full" />
						<Skeleton className="h-20 w-5/6" />
					</div>
				</div>
			) : error ? (
				<Empty className="flex-1">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<Newspaper />
						</EmptyMedia>
						<EmptyTitle>提取总结段失败</EmptyTitle>
						<EmptyDescription className="break-all">{error}</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : rows.length === 0 ? (
				<Empty className="flex-1">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<Newspaper />
						</EmptyMedia>
						<EmptyTitle>还没有可读的总结段</EmptyTitle>
						<EmptyDescription>
							各会话回合收尾的长总结（完成情况、结论、下一步）会集中出现在这里；
							短回复与进行中的回合不算。
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<Virtuoso
					data={rows}
					computeItemKey={(_, r) => r.key}
					initialTopMostItemIndex={0}
					// 上翻缓冲带（与 ChatView 同款）：卡片高度方差大，滚出渲染区时的
					// 紧急插入＋高度修正会闪；多渲染一段让行先测量好
					increaseViewportBy={{ top: 800, bottom: 400 }}
					itemContent={(_, r) =>
						r.kind === "head" ? (
							<div className="flex items-center gap-1.5 px-1 pt-4 pb-1.5 text-muted-foreground">
								<FolderOpen className="size-[1.05em] shrink-0" />
								<span className="truncate text-[1em] font-medium" title={r.cwd}>
									{r.cwd.replace(/^\/Users\/[^/]+/, "~")}
								</span>
								<span className="shrink-0 text-[0.88em] text-muted-foreground/70 tabular-nums">
									{r.count}
								</span>
							</div>
						) : r.kind === "session" ? (
							<div className="flex min-w-0 items-center gap-2 px-1 pt-2.5 pb-1.5 text-[12px] text-muted-foreground">
								<MessageSquare className="size-3.5 shrink-0" />
								<button
									type="button"
									title="打开会话"
									className="min-w-0 truncate text-left text-[12.5px] font-medium text-foreground hover:underline"
									onClick={() =>
										onSelectSession({
											id: r.session.session_id,
											file: r.session.file,
											cwd: r.cwd,
											title: r.session.title,
										})
									}
								>
									{r.session.title}
								</button>
								<span className="shrink-0 text-[0.88em] text-muted-foreground/70 tabular-nums">
									{fmtTime(r.session.last_active, null)}
								</span>
								<span className="ml-auto shrink-0 text-[0.88em] text-muted-foreground/70 tabular-nums">
									{r.session.items.length} 段
								</span>
								{/* 读完即收：快速归档（与侧栏同款入口与口径） */}
								<button
									type="button"
									title="归档该会话"
									className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
									onClick={() => archiveHere(r.session.session_id)}
								>
									<Archive className="size-3.5" />
								</button>
							</div>
						) : (
							<div className="pb-2.5">
								<div className="min-w-0 rounded-xl border border-border/70 bg-card px-4 py-3">
									<div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
										<span className="shrink-0 tabular-nums">
											{fmtTime(r.item.ts_unix, r.item.ts)}
										</span>
										<span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10.5px]">
											第 {r.item.turn} 轮
										</span>
										{/* 定位到原会话对应片段（跳过去滚到这条消息并高亮） */}
										<button
											type="button"
											title="定位到原会话对应片段"
											className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
											onClick={() =>
												onSelectSession(
													{
														id: r.sessionId,
														file: r.file,
														cwd: r.cwd,
														title: r.title,
													},
													r.item.uuid,
												)
											}
										>
											<Crosshair className="size-3.5" />
										</button>
									</div>
									{/* 正文 markdown 渲染（与消息流同款口径）；min-w-0 压住表格/代码块的固有宽度 */}
									<div className="cc-md mt-1.5 min-w-0 text-[13px] break-words">
										<Markdown
											remarkPlugins={[remarkGfm]}
											urlTransform={mdUrlTransform}
											components={{ code: MarkdownCode }}
										>
											{r.item.text}
										</Markdown>
									</div>
								</div>
							</div>
						)
					}
					className="flex-1"
					style={{
						flex: 1,
						minWidth: 0, // flex 子项防内容固有宽度撑开（卡片右侧溢出的根因）
						paddingTop: 20,
						paddingLeft: 16,
						paddingRight: 16,
						overflowX: "hidden",
					}}
				/>
			)}
		</main>
	);
}
