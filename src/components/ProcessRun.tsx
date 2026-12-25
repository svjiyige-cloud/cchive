import { Brain, ChevronRight, Wrench } from "lucide-react";
import { createContext, useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ToolBadgePill, type ToolBadge } from "@/components/ToolBadges";
import { onPrefsChanged, prefToolSummary } from "@/lib/prefs";

interface ProcessRunProps {
	/** 段内思考块数 */
	thinkCount: number;
	/** 段内工具调用数（tool_use 块数，不含 result） */
	toolCount: number;
	/** 失败调用数（带 error 的 tool_result） */
	errCount?: number;
	/** 段耗时（秒，按段内消息时间戳首尾差估算；未知/为零则不显示） */
	secs?: number | null;
	/** 段内工具明细（非 Bash 逐类列出：Skill 调用／子代理／MCP／写入等）：
	 * 折叠态可见「这段都做了什么」，设置里可关（默认开） */
	badges?: ToolBadge[];
	/** 该段仍在进行（流式生成中）：强制展开，逐个显示不打扰实时观看 */
	pending?: boolean;
	/** 搜索命中落在段内：强制展开 + 摘要行高亮 */
	forceOpen?: boolean;
	highlight?: boolean;
	/** 展开态内容：逐块渲染，保留详情展开／复制等既有交互 */
	children: ReactNode;
}

function fmtSecs(s: number): string {
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const r = s % 60;
	return r ? `${m}m${r}s` : `${m}m`;
}

/** 段内子块共享：本段当前是否流式进行中（pending 展开中）。ThinkingBlock
 * 以此区分挂载原因——流式 pending 自动展开的，思考默认收起（免得流式期间
 * 展开显示不到一会儿就被收起）；用户手动点开摘要行才挂载的，纯思考段直接
 * 展开内容（defaultOpen && !live，少点一层）。无 pending 的 ProcessRun
 * （AssistantBlocks 路径）初始即折叠，挂载必是用户点击，live 恒 false 正确 */
export const ProcessLiveContext = createContext(false);

/** 过程折叠段（思考＋工具调用序列的灰化摘要行）。
 * 无框设计：折叠态就是一行灰字，展开态内容走左侧细线缩进——正文保持
 * 「连续文本流，中间插灰化过程摘要」的观感，不再框框套框框。
 * 生命周期：流式期间 pending 自动展开逐个看；该段全部结束（pending→false）
 * 后延迟 1s 自动收起；历史加载（生来静止）直接折叠。**手动操作优先**
 * （2026-10-22 用户定案：「我没折叠就不能折叠」）：用户点过折叠条一次
 * （userToggledRef），本段的展开／收起完全归用户——自动展开与定时收起
 * 全部让位；搜索命中 forceOpen 仍最高优先强制展开。 */
export default function ProcessRun({
	thinkCount,
	toolCount,
	errCount = 0,
	secs = null,
	badges = [],
	pending = false,
	forceOpen = false,
	highlight = false,
	children,
}: ProcessRunProps) {
	// 初始：进行中 → 展开；静止（历史）→ 折叠
	const [collapsed, setCollapsed] = useState(!pending);
	const seenLive = useRef(pending);
	// 用户点过折叠条：此后本段展开／收起完全归用户，自动逻辑全部让位
	const userToggledRef = useRef(false);
	// 摘要工具明细开关（本地偏好，设置里切换即时生效）
	const [showSummary, setShowSummary] = useState(prefToolSummary);
	useEffect(() => onPrefsChanged(() => setShowSummary(prefToolSummary())), []);

	useEffect(() => {
		// 手动操作优先：点过一次，pending 自动展开与结束定时收起都不再插手
		if (userToggledRef.current) return;
		if (pending) {
			seenLive.current = true;
			setCollapsed(false);
			return;
		}
		// 生来静止的段初始已折叠，不起定时器
		if (!seenLive.current) return;
		// 段刚结束：延迟一小会儿再收起，给「最后一批结果」留阅读时间。
		// 触发时再核对手动标记——等待窗内（1s 内）用户点开过也不收（点开
		// 即被 1s 后自动收起正是被投诉的症状）
		const t = setTimeout(() => {
			if (!userToggledRef.current) setCollapsed(true);
		}, 1000);
		return () => clearTimeout(t);
	}, [pending]);

	// 搜索命中持续展开（命中期间手动收不起是可接受语义）
	useEffect(() => {
		if (forceOpen) setCollapsed(false);
	}, [forceOpen]);

	return (
		<div className="not-prose my-0.5">
			<button
				type="button"
				onClick={() => {
					userToggledRef.current = true;
					setCollapsed((v) => !v);
				}}
				className={cn(
					"flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[11.5px] text-muted-foreground/60 hover:bg-muted/40 hover:text-muted-foreground",
					highlight && "text-amber-600 dark:text-amber-400",
				)}
			>
				<ChevronRight
					className={cn("size-3 shrink-0 transition-transform", !collapsed && "rotate-90")}
				/>
				{thinkCount > 0 && (
					<>
						<Brain className="size-3 shrink-0" />
						<span className="shrink-0">思考 {thinkCount} 次</span>
					</>
				)}
				{toolCount > 0 && (
					<>
						<Wrench className="size-3 shrink-0" />
						<span className="flex min-w-0 items-center">
							<span className="shrink-0">
								{toolCount} 次工具调用
								{errCount > 0 && <span className="text-destructive"> · {errCount} 失败</span>}
							</span>
							{/* 工具明细：MCP／Skill／子代理本就是工具调用，括号收进
							    计数后作从属明细（「哪些」），不再同级平铺。超长截断 */}
							{showSummary && badges.length > 0 && (
								<span className="ml-0.5 flex min-w-0 items-center gap-1 overflow-hidden opacity-80">
									<span className="shrink-0">（</span>
									{badges.map((b) => (
										<ToolBadgePill key={`${b.kind}|${b.label}|${b.note ?? ""}`} b={b} />
									))}
									<span className="shrink-0">）</span>
								</span>
							)}
						</span>
					</>
				)}
				{secs != null && secs > 0 && (
					<span className="shrink-0 tabular-nums opacity-70">· {fmtSecs(secs)}</span>
				)}
				{pending && <span className="ml-auto shrink-0 opacity-70">运行中…</span>}
			</button>
			{!collapsed && (
				<ProcessLiveContext.Provider value={pending}>
					<div className="mt-0.5 ml-1 space-y-0.5 border-l border-border/60 pl-3">{children}</div>
				</ProcessLiveContext.Provider>
			)}
		</div>
	);
}
