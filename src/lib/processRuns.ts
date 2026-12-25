import type { ChatMessage } from "@/lib/types";
import { summarizeTools, type ToolBadge } from "@/components/ToolBadges";

export type Row =
	| { kind: "single"; m: ChatMessage }
	| {
			kind: "process";
			ms: ChatMessage[];
			thinkCount: number;
			toolCount: number;
			errCount: number;
			secs: number | null;
			/** 段内工具明细（非 Bash 逐类列出：Skill 调用／子代理／MCP／写入等）：
			 * 折叠摘要行也带上 */
			badges: ToolBadge[];
	  };

/** 原位展示的工具：文件读改是实质动作，直接可见；其余（Bash／MCP／Skill 等）
 * 照旧收进折叠段。MessageItem 的块级分组与这里的消息级分组共用同一集合 */
const INLINE_TOOLS = new Set(["Edit", "Read"]);
export const isInlineTool = (b: { type: string; name?: string | null }) =>
	b.type === "tool_use" && !!b.name && INLINE_TOOLS.has(b.name);

/** 跨消息过程折叠段：连续的「纯过程 assistant 消息」（thinking／tool_use／
 * tool_result 任意混合，含块拆行 jsonl 的一个 tool_use 一条消息、独立思考行）
 * 整体聚成一段，被 text／user 消息断开。阈值 ≥1 全折叠——正文保持连续文本流，
 * 过程收进灰化摘要行（思考几次／几次工具调用／段耗时按消息时间戳首尾差） */
export function groupProcessRuns(msgs: ChatMessage[]): Row[] {
	const rows: Row[] = [];
	let buf: ChatMessage[] = [];
	const isProcess = (m: ChatMessage) =>
		m.role === "assistant" &&
		m.blocks.length > 0 &&
		m.blocks.every((b) => b.type === "thinking" || b.type === "tool_use" || b.type === "tool_result") &&
		// 含原位工具（Edit／Read）的消息不是纯过程：整条出折叠段，
		// 块级拆分在 MessageItem 内做（thinking 照旧折叠、工具原位）
		!m.blocks.some(isInlineTool);
	const flush = () => {
		if (!buf.length) return;
		const blocks = buf.flatMap((m) => m.blocks);
		const t0 = Date.parse(buf[0].ts ?? "");
		const t1 = Date.parse(buf[buf.length - 1].ts ?? "");
		const secs = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(0, Math.round((t1 - t0) / 1000)) : null;
		rows.push({
			kind: "process",
			ms: buf,
			thinkCount: blocks.filter((b) => b.type === "thinking").length,
			toolCount: blocks.filter((b) => b.type === "tool_use").length,
			errCount: blocks.filter((b) => b.type === "tool_result" && b.is_error).length,
			secs,
			badges: summarizeTools(blocks),
		});
		buf = [];
	};
	for (const m of msgs) {
		if (isProcess(m)) {
			buf.push(m);
			continue;
		}
		flush();
		rows.push({ kind: "single", m });
	}
	flush();
	return rows;
}
