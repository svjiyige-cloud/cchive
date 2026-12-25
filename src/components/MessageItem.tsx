import { ArrowLeftRight, Bell, ChevronRight, History, Layers, Pencil, Terminal, Trash2, Undo2, Wrench } from "lucide-react";
import { memo, useContext, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import { mdUrlTransform } from "@/lib/md";
import remarkGfm from "remark-gfm";
import { cn, isCommandMsg, isCompactMsg, isCrossSessionMsg, isInterruptMsg, isTaskNoticeMsg, parseCommandName, parseCrossSession, parseTaskNotice } from "@/lib/utils";
import { Expandable } from "@/components/Expandable";
import ModelTag from "@/components/ModelTag";
import type { Block, ChatMessage, RewindMode } from "@/lib/types";
import { MarkdownCode } from "@/components/CodeBlock";
import ProcessRun, { ProcessLiveContext } from "@/components/ProcessRun";
import { ToolResultDetails, ToolUseDetails } from "@/components/ToolBlockDetails";
import { ToolBadgePill, summarizeTools, toolBadge } from "@/components/ToolBadges";
import { isInlineTool } from "@/lib/processRuns";
import { CopyBtn } from "@/components/ui/copy-btn";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** 消息正文的 markdown 渲染统一出口（含 cchive:// 深链放行，见 lib/md） */
const MD = ({ children }: { children: string }) => (
	<Markdown remarkPlugins={[remarkGfm]} urlTransform={mdUrlTransform} components={{ code: MarkdownCode }}>
		{children}
	</Markdown>
);

/** 单个工具块（use/result）的既有渲染——导出给跨消息折叠组复用，
 * 保证组内展开与独立消息两处的交互（详情、复制）完全一致 */
export function ToolBlock({ b }: { b: Block }) {
	const [open, setOpen] = useState(false);
	if (b.type === "tool_use") {
		const firstLine = (b.input ?? "").split("\n").find((l) => l.trim() && l.trim() !== "{" && l.trim() !== "}");
		const badge = toolBadge(b);
		return (
			<div className="not-prose my-1 overflow-hidden rounded-xl border border-border/70 bg-muted/40 text-[12px]">
				<button
					type="button"
					onClick={() => setOpen((v) => !v)}
					className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/70"
				>
					<ChevronRight
						className={cn(
							"size-3 shrink-0 text-muted-foreground transition-transform",
							open && "rotate-90",
						)}
					/>
					<Wrench className="size-3 shrink-0 text-muted-foreground" />
					<span className="font-medium">{b.name}</span>
					{badge && <ToolBadgePill b={badge} />}
					<span className="truncate font-mono text-[11px] text-muted-foreground">
						{firstLine?.trim().slice(0, 120)}
					</span>
				</button>
				{open && <ToolUseDetails b={b} codeComponent={MarkdownCode} />}
			</div>
		);
	}
	// tool_result
	const text = b.text ?? "";
	return (
		<div
			className={cn(
				"not-prose my-1 overflow-hidden rounded-xl border text-[12px]",
				b.is_error ? "border-destructive/40 bg-destructive/5" : "border-border/70 bg-muted/30",
			)}
		>
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50"
			>
				<ChevronRight
					className={cn(
						"size-3 shrink-0 text-muted-foreground transition-transform",
						open && "rotate-90",
					)}
				/>
				<Terminal
					className={cn("size-3 shrink-0", b.is_error ? "text-destructive" : "text-muted-foreground")}
				/>
				<span className="text-muted-foreground">
					{b.is_error ? "工具出错" : "工具输出"}
				</span>
				{!text.trim() && <span className="text-muted-foreground/60">(空)</span>}
			</button>
			{open && <ToolResultDetails b={b} />}
		</div>
	);
}

/** 思考块（可折叠）——导出给跨消息工具组复用，组内 thinking 块渲染口径一致。
 * 默认折叠：流式段（ProcessLiveContext live）pending 自动展开期间收着（流式
 * 展开显示不到一会儿就被收起，白闪）；用户手动点开摘要行才挂载的（live=false）
 * 且段内只有思考无工具时（defaultOpen 由调用方传）直接展开内容，少点一层 */
export function ThinkingBlock({ b, defaultOpen = false }: { b: Block; defaultOpen?: boolean }) {
	const live = useContext(ProcessLiveContext);
	const [open, setOpen] = useState(defaultOpen && !live);
	return (
		<div className="not-prose my-1">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground/70 hover:text-muted-foreground"
			>
				<ChevronRight
					className={cn("size-3 transition-transform", open && "rotate-90")}
				/>
				<span className="italic">思考过程</span>
			</button>
			{open && (
				<p className="mt-1 border-l-2 border-border pl-3 text-[12px] leading-relaxed whitespace-pre-wrap text-muted-foreground/80 italic">
					{b.text}
				</p>
			)}
		</div>
	);
}

/** compact 压缩续接行（cc 上下文耗尽续接，isCompactSummary）：系统注入的
 * 总结非用户输入——居中胶囊提示，点开可查总结原文，绝不渲染成「你」的气泡 */
function CompactNotice({ m, highlight }: { m: ChatMessage; highlight?: boolean }) {
	const [open, setOpen] = useState(false);
	const text = m.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
	return (
		<div className="group/msg flex flex-col items-center gap-1 py-1">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className={cn(
					"flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted/60 transition-colors",
					highlight &&
						"border-amber-500/60 bg-amber-500/10 text-foreground dark:border-amber-400/60 dark:bg-amber-400/10",
				)}
				title="上下文压缩续接（cc 注入，非用户消息）"
			>
				<Layers className="size-3 shrink-0" />
				<span className="truncate">上下文已压缩 · 继续自之前的会话</span>
				<ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
			</button>
			{open && (
				<div className="w-full max-w-3xl overflow-hidden rounded-xl border border-border/60 bg-muted/20">
					<div className="cc-md max-h-72 overflow-y-auto px-3.5 py-2.5 text-[12px]">
						<MD>{text}</MD>
					</div>
				</div>
			)}
		</div>
	);
}

/** 跨会话转发条（uds 通道投递进队列、消费后回显的 user 行）：别的会话发来的
 * 消息，非本机用户输入——居中胶囊标注来源，点开渲染正文，绝不渲染成「你」
 * 的气泡（正文往往是实质内容如进度同步，不能整个藏掉） */
function CrossSessionNotice({ m, ts }: { m: ChatMessage; ts: string | null }) {
	const [open, setOpen] = useState(false);
	const text = m.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
	const parsed = parseCrossSession(text);
	const head = parsed?.from
		? `跨会话 · ${parsed.from}`
		: "跨会话消息";
	return (
		<div className="group/msg flex flex-col items-center gap-1 py-1">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted/60"
				title="其他会话经 uds 通道转发（非本机用户消息）"
			>
				<ArrowLeftRight className="size-3 shrink-0" />
				<span className="truncate">{head}</span>
				{ts && <span className="shrink-0 tabular-nums opacity-60">{ts}</span>}
				<ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
			</button>
			{open && (
				<div className="w-full max-w-3xl overflow-hidden rounded-xl border border-border/60 bg-muted/20">
					<div className="cc-md max-h-72 overflow-y-auto px-3.5 py-2.5 text-left text-[12px]">
						<MD>{parsed?.body || text}</MD>
					</div>
				</div>
			)}
		</div>
	);
}

/** 后台任务通知条（Agent 完成等 cc 注入事件）：居中单行 + 可展开的结果详情。
 * Agent 最终报告是完整 markdown：默认原文（等宽），可切预览渲染。 */
function TaskNotice({ m, ts }: { m: ChatMessage; ts: string | null }) {
	const [open, setOpen] = useState(false);
	const [view, setView] = useState<"raw" | "preview">("raw");
	const text = m.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
	const parsed = parseTaskNotice(text);
	const head = parsed?.summary || text.replace(/\s+/g, " ").slice(0, 100);
	// result 是 markdown 报告才给预览（超长不渲染，防 WKWebView 卡顿）
	const md = parsed?.result && parsed.result.trim() && parsed.result.length <= 100_000 ? parsed.result : null;
	return (
		<div className="group/msg flex flex-col items-center gap-1 py-1">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted/60"
				title="后台任务事件（cc 注入，非用户消息）"
			>
				<Bell className="size-3 shrink-0" />
				<span className="truncate">{head}</span>
				{ts && <span className="shrink-0 tabular-nums opacity-60">{ts}</span>}
				<ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
			</button>
			{open && (
				<div className="w-full max-w-3xl overflow-hidden rounded-xl border border-border/60 bg-muted/20">
					{md && (
						<div className="flex items-center gap-1 border-b border-border/60 bg-muted/30 px-2 py-1">
							{(["raw", "preview"] as const).map((v) => (
								<button
									key={v}
									type="button"
									onClick={() => setView(v)}
									className={cn(
										"rounded-md border px-2 py-0.5 text-[10.5px] leading-4",
										view === v
											? "border-border bg-background font-medium text-foreground"
											: "border-transparent text-muted-foreground/80 hover:text-foreground",
									)}
								>
									{v === "preview" ? "预览" : "原文"}
								</button>
							))}
						</div>
					)}
					{md && view === "preview" ? (
						<div className="cc-md max-h-72 overflow-y-auto px-3.5 py-2.5 text-[12px]">
							<MD>{md}</MD>
						</div>
					) : (
						<div className="max-h-56 overflow-y-auto px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
							{parsed?.result || text}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

/** assistant 块流渲染：连续 thinking/tool_use/tool_result 段（≥1 全收）
 * 折叠成灰化摘要行（标准「单行回合」格式与跨消息分段同口径），text 原位保留。
 * Edit／Read 的 tool_use 原位展示（实质动作直读），不进折叠段 */
function AssistantBlocks({ blocks }: { blocks: Block[] }) {
	const out: ReactNode[] = [];
	let run: Block[] = [];
	const flush = (key: number) => {
		if (!run.length) return;
		const tools = run.filter((b) => b.type === "tool_use");
		const thinkCount = run.filter((b) => b.type === "thinking").length;
		// 段内只有一次思考且无工具：手动点开摘要行后思考内容直接可见（少点一层；
		// 流式 pending 挂载仍收着，由 ThinkingBlock 结合 live 判定）
		const autoThink = thinkCount === 1 && tools.length === 0;
		out.push(
			<ProcessRun
				key={`run-${key}`}
				thinkCount={thinkCount}
				toolCount={tools.length}
				errCount={run.filter((b) => b.type === "tool_result" && b.is_error).length}
				badges={summarizeTools(run)}
			>
				{run.map((b, i) =>
					b.type === "thinking" ? (
						<ThinkingBlock key={i} b={b} defaultOpen={autoThink} />
					) : (
						<ToolBlock key={i} b={b} />
					),
				)}
			</ProcessRun>,
		);
		run = [];
	};
	// 原位 use 的紧随 result 已被一起消费的跳读标记（jsonline 解析层把 result
	// 并回同一 assistant 消息：use 与 result 总在同 blocks 里紧邻）
	let skipNext = false;
	blocks.forEach((b, i) => {
		if (skipNext) {
			skipNext = false;
			return;
		}
		if (b.type === "tool_use" || b.type === "tool_result" || b.type === "thinking") {
			// 原位工具（Edit／Read）：断开折叠段独立展示——文件读改直接可见；
			// 紧随的配对 result 一并原位直出「工具输出」折叠条（原形态）——单块
			// 再包 ProcessRun 摘要行是嵌套箭头（2026-10-20 用户定案）
			if (isInlineTool(b)) {
				flush(i);
				out.push(<ToolBlock key={i} b={b} />);
				const nxt = blocks[i + 1];
				if (nxt?.type === "tool_result") {
					out.push(<ToolBlock key={i + 1} b={nxt} />);
					skipNext = true;
				}
				return;
			}
			run.push(b);
			return;
		}
		flush(i);
		// 正文（Agent 的文本）：超长完整报告框起、默认只露上半段（Expandable
		// 高度判定，短回复无框直读）；过程（工具／思考）与「你」的消息仍走折叠
		out.push(
			<Expandable key={i} boxed>
				<MD>{b.text ?? ""}</MD>
			</Expandable>,
		);
	});
	flush(blocks.length);
	return <>{out}</>;
}

interface MessageItemProps {
	m: ChatMessage;
	/** 搜索命中（当前条）：蜂巢琥珀高亮壳 */
	highlight?: boolean;
	/** 编辑重发（仅最后一条 user 消息由 ChatView 决定是否传入）：目标消息由
	 *  组件自报（m 在手），调用方因此可传稳定引用供 memo 比较生效 */
	onEdit?: (m: ChatMessage) => void;
	/** 回退菜单（任意已落盘 user 消息）：uuid 同样自报；both＝代码＋会话
	 *  （重来）等三档 */
	onRewind?: (uuid: string, mode: RewindMode) => void;
	/** 召回还没被消费的队列消息（cancel_async_message；ChatView 按进程
	 *  在跑 + queued 态决定是否传入）：edit＝召回回输入框继续编辑（默认），
	 *  delete＝直接撤掉不回填。成败由 queue_cancel 事件回 */
	onRecallQueued?: (uuid: string, mode: "edit" | "delete") => void;
}

function MessageItem({ m, highlight, onEdit, onRewind, onRecallQueued }: MessageItemProps) {
	const isUser = m.role === "user";
	const ts = m.ts ? new Date(m.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : null;
	// 用户消息里的附件图 blocks（无 data 的坏块剔除）
	const imgs = m.blocks.filter((b) => b.type === "image" && !!b.data);
	// 中断标记行：流程标记而非用户输入 → 居中系统提示，绝不渲染成「你」的气泡
	if (isInterruptMsg(m)) {
		return (
			<div className="group/msg flex items-center justify-center gap-2 py-1 text-[11px] text-muted-foreground/60">
				<span className="h-px w-6 bg-border" />
				<span className="italic">已中断</span>
				<span className="h-px w-6 bg-border" />
			</div>
		);
	}
	// compact 压缩续接（上下文耗尽续接，cc 注入）：居中提示可展开总结，
	// 同样绝不渲染成「你」的气泡（highlight＝总结块跳转／digest 定位闪现）
	if (isCompactMsg(m)) {
		return <CompactNotice m={m} highlight={highlight} />;
	}
	// 后台任务通知（cc 注入的 user 行）：居中通知条，可展开任务结果——
	// 同样绝不渲染成「你」的气泡
	if (isTaskNoticeMsg(m)) {
		return <TaskNotice m={m} ts={ts} />;
	}
	// 跨会话转发行（uds 投递消费后的 user 回显）：中性跨会话条，标注来源
	// 会话、可展开正文——别的会话发来的，绝不渲染成「你」的气泡
	if (isCrossSessionMsg(m)) {
		return <CrossSessionNotice m={m} ts={ts} />;
	}
	// 斜杠命令机制行（/skill 与内置命令触发的 user 行）：居中命令条——
	// 命令是用户触发的流程动作，但 XML 机制文本不是用户说的话
	if (isCommandMsg(m)) {
		const raw = m.blocks
			.filter((b) => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n");
		const name = parseCommandName(raw) ?? "斜杠命令";
		return (
			<div className="group/msg flex items-center justify-center gap-2 py-1 text-[11px] text-muted-foreground/60">
				<span className="h-px w-6 bg-border" />
				<span className="font-mono italic">{name}</span>
				<span className="h-px w-6 bg-border" />
			</div>
		);
	}
	return (
		<div
			className={cn(
				"group/msg flex flex-col gap-1 rounded-xl px-1 transition-colors",
				isUser ? "items-end" : "items-start",
				highlight &&
					"bg-amber-500/10 ring-1 ring-amber-500/60 dark:bg-amber-400/10 dark:ring-amber-400/60",
			)}
		>
			{/* user 消息右对齐 → 头部行同步反转：角色名「你」贴住气泡一侧(最右)，时间/操作图标放左边 */}
			<div
				className={cn(
					"flex items-center gap-2 px-1 text-[11px] text-muted-foreground/70",
					isUser && "flex-row-reverse",
				)}
			>
				{isUser ? (
					<span className="font-medium">你</span>
				) : (
					<ModelTag model={m.model} />
				)}
				{ts && <span className="tabular-nums opacity-70">{ts}</span>}
				{m.local && <span className="opacity-60">发送中…</span>}
				{m.queued && <span className="opacity-60">已插入队列</span>}
				{onRecallQueued && (
					<>
						<button
							type="button"
							title="召回这条消息回输入框继续编辑（还没被处理时可撤回）"
							className="rounded p-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 touch-keep hover:text-foreground"
							onClick={() => onRecallQueued(m.uuid, "edit")}
						>
							<Undo2 className="size-3" />
						</button>
						<button
							type="button"
							title="直接删除这条队列消息（不回填输入框）"
							className="rounded p-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 touch-keep hover:text-foreground"
							onClick={() => onRecallQueued(m.uuid, "delete")}
						>
							<Trash2 className="size-3" />
						</button>
					</>
				)}
				{/* 复制：正文原文（user 纯文本／assistant markdown 源），悬停现身 */}
				<CopyBtn
					text={m.blocks
						.filter((b) => b.type === "text")
						.map((b) => b.text ?? "")
						.join("\n")}
					size="size-3"
					/* 挂在命名 group/msg 下，内置裸 group-hover 永不命中(恒隐形占位)，这里指名现身 */
					hover="group-hover/msg:opacity-100 touch-keep"
					className="p-0.5 hover:text-foreground"
				/>
				{onEdit && (
					<button
						type="button"
						title="编辑并重发（回退到这条消息之前）"
						className="rounded p-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 touch-keep hover:text-foreground"
						onClick={() => onEdit(m)}
					>
						<Pencil className="size-3" />
					</button>
				)}
				{onRewind && (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={(props) => (
								<button
									{...props}
									type="button"
									title="回退（/rewind）"
									className="rounded p-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 touch-keep hover:text-foreground"
								>
									<History className="size-3" />
								</button>
							)}
						/>
						<DropdownMenuContent align="end" className="min-w-64">
							<DropdownMenuItem onClick={() => onRewind(m.uuid, "both")}>
								<span className="flex flex-col gap-0.5 py-0.5">
									<span>回到此点重来 · 代码＋会话</span>
									<span className="text-xs font-normal text-muted-foreground">
										文件回到快照，之后的记录移入回收站，从这里重新开始
									</span>
								</span>
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => onRewind(m.uuid, "files")}>
								<span className="flex flex-col gap-0.5 py-0.5">
									<span>仅回滚代码文件</span>
									<span className="text-xs font-normal text-muted-foreground">
										磁盘文件恢复到这条消息时点的快照，会话记录不动
									</span>
								</span>
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => onRewind(m.uuid, "conversation")}>
								<span className="flex flex-col gap-0.5 py-0.5">
									<span>仅回退会话记录</span>
									<span className="text-xs font-normal text-muted-foreground">
										截断之后的记录（旧轮次进回收站），文件保持现状
									</span>
								</span>
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
			{isUser ? (
				<div className="max-w-[85%] rounded-2xl rounded-tr-md bg-secondary px-3.5 py-2.5 text-[13.5px] leading-relaxed break-words">
					{/* 粘贴附件图（stdin image block 回显／jsonl 读档）：data URL 直出，
					    限高防巨图撑爆气泡；lazy 让视口外大图不解码 */}
					{imgs.length > 0 && (
						<div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
							{imgs.map((b, i) => (
								<img key={i} src={`data:${b.media ?? "image/png"};base64,${b.data}`} alt="" loading="lazy" className="max-h-44 max-w-full rounded-lg" />
							))}
						</div>
					)}
					{m.blocks.some((b) => b.type === "text") && (
						<Expandable>
							<div className="whitespace-pre-wrap">
								{m.blocks
									.filter((b) => b.type === "text")
									.map((b, i) => (
										<span key={i}>{b.text}</span>
									))}
							</div>
						</Expandable>
					)}
					{m.blocks.some((b) => b.type === "tool_result") && (
						<div className="mt-1 space-y-1">
							{m.blocks
								.filter((b) => b.type === "tool_result")
								.map((b, i) => (
									<ToolBlock key={i} b={b} />
								))}
						</div>
					)}
				</div>
			) : (
				<div className="max-w-full min-w-0 flex-1 cc-md text-[13.5px] break-words">
					<AssistantBlocks blocks={m.blocks} />
				</div>
			)}
		</div>
	);
}

/** memo（与 H1 增量跟随配套）：外部写入 append 不再整组替换 messages，既有
 *  消息引用稳定——消息引用 + 高亮 + 回调引用全部相等才跳过重渲，App 层每秒
 *  tick 等无关重渲染不再逐行穿透（markdown 重渲是大头）。回调按引用比较是
 *  安全的：ChatView 侧已传稳定引用（onEdit 无外层捕获、onRewind 透传
 *  useCallback），「生成中/可编辑」等条件翻转时引用在 undefined ↔ 函数间
 *  切换，必不相等——需要的更新不会被挡掉 */
export default memo(
	MessageItem,
	(a, b) =>
		a.m === b.m &&
		a.highlight === b.highlight &&
		a.onEdit === b.onEdit &&
		a.onRewind === b.onRewind,
);
