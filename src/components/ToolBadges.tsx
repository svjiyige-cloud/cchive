import { Bot, Plug, Sparkles, BookOpen, PenLine } from "lucide-react";
import type { Block } from "@/lib/types";

/**
 * 工具调用的语义标记与折叠摘要明细。两类输出共用一个展示组件（图标＋文本，
 * 不用彩色）：单个工具块的行内徽标（toolBadge）与过程段的摘要明细
 * （summarizeTools：非 Bash 工具逐类列出——Skill 调用、子代理派出、MCP、
 * 写入 Skill／记忆等特殊语义，Bash 只计入总数不列举）。
 */

export type ToolBadge = {
	kind: "mcp" | "skill" | "memory" | "skill-call" | "agent" | "tool";
	label: string;
	/** 名称／描述等高亮部分（Skill 名、MCP server 名、子代理描述） */
	note?: string;
	/** 摘要聚合时的调用次数（>1 才显示 ×N） */
	count?: number;
};

/** Skill/Agent 等小 input 的 JSON 解析上限：超出不做名称提取（防巨型 input） */
const PARSE_MAX = 8_000;

/** 从 tool_use 的 input（pretty JSON 串）里提路径：不整串 parse（Write 的
 * content 可能极大），直接正则取 file_path/notebook_path 的值 */
const PATH_RE = /"(?:file_path|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)*)"/;

function parseInput(b: Block): Record<string, unknown> | null {
	if (!b.input || b.input.length > PARSE_MAX) return null;
	try {
		const v = JSON.parse(b.input);
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export function toolBadge(b: Block): ToolBadge | null {
	if (b.type !== "tool_use" || !b.name) return null;
	// MCP 工具：mcp__server__tool → 提 server 名，明确「调的是哪个服务」
	if (b.name.startsWith("mcp__")) {
		const server = b.name.split("__")[1] ?? "";
		return { kind: "mcp", label: "MCP", note: server || undefined };
	}
	// Skill 调用：Skill 工具本体，skill 参数即名字
	if (b.name === "Skill") {
		const s = parseInput(b)?.skill;
		return { kind: "skill-call", label: "Skill", note: typeof s === "string" ? s : undefined };
	}
	// 子代理派出：description 是人话摘要（截 16 字），subagent_type 兜底
	if (b.name === "Agent") {
		const inp = parseInput(b);
		const desc = typeof inp?.description === "string" ? inp.description : "";
		const type = typeof inp?.subagent_type === "string" ? inp.subagent_type : "";
		const note = desc.slice(0, 16) || type || undefined;
		return { kind: "agent", label: "子代理", note };
	}
	if (b.name === "Write" || b.name === "Edit" || b.name === "NotebookEdit") {
		const p = PATH_RE.exec(b.input ?? "")?.[1] ?? "";
		if (!p) return null;
		if (/(^|\/)skills\//i.test(p) || /SKILL\.md$/i.test(p)) {
			return { kind: "skill", label: "写入 Skill" };
		}
		if (/(^|\/)memory\//i.test(p) || /MEMORY\.md$/i.test(p)) {
			return { kind: "memory", label: "写入记忆" };
		}
	}
	return null;
}

/** 摘要明细的聚合键（同名同 note 合并计数） */
const keyOf = (t: ToolBadge) => `${t.kind}|${t.label}|${t.note ?? ""}`;

/** 一段块序列的工具明细（Bash 只计总数不列；其余按类列出，保出现顺序）：
 * 特殊语义类（MCP／Skill 调用／子代理／写入 Skill／记忆）带图标与名称，
 * 普通工具纯文本计数（Edit×3）。limit 截断（余量 +N 由调用方显示） */
export function summarizeTools(bs: Block[], limit = 6): ToolBadge[] {
	const out: ToolBadge[] = [];
	const idx = new Map<string, number>();
	for (const b of bs) {
		if (b.type !== "tool_use" || !b.name) continue;
		if (b.name === "Bash") continue; // 大头不列举，只进总数
		const t = toolBadge(b) ?? { kind: "tool" as const, label: b.name };
		const k = keyOf(t);
		const i = idx.get(k);
		if (i === undefined) {
			if (out.length >= limit) continue; // 超出上限的类型不计（不追加 +N 的分母）
			idx.set(k, out.length);
			out.push({ ...t, count: 1 });
		} else {
			out[i].count = (out[i].count ?? 1) + 1;
		}
	}
	return out;
}

const KIND_ICON: Record<ToolBadge["kind"], React.ComponentType<{ className?: string }> | null> = {
	mcp: Plug,
	"skill-call": Sparkles,
	agent: Bot,
	skill: PenLine,
	memory: BookOpen,
	tool: null,
};

/** 语义标记展示：图标＋文本（非彩色），note 部分中等字重微提亮 */
export function ToolBadgePill({ b }: { b: ToolBadge }) {
	const Icon = KIND_ICON[b.kind];
	return (
		<span className="flex shrink-0 items-center gap-0.5">
			{Icon && <Icon className="size-3 shrink-0 opacity-70" />}
			<span className="truncate">
				{b.label}
				{b.note && <span className="font-medium text-foreground/75">·{b.note}</span>}
				{(b.count ?? 0) > 1 && <span>×{b.count}</span>}
			</span>
		</span>
	);
}
