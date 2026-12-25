import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { tCurrent } from "@/i18n";
import type { ChatMessage } from "@/lib/types";

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}

/** cc 的中断标记行：普通 user 消息但文本是 "[Request interrupted...]"
 * （实证变体：by user / by user for tool use）。是流程标记而非用户输入——
 * 编辑目标定位、消息渲染都要区别对待。 */
export function isInterruptMsg(m: ChatMessage): boolean {
	return (
		m.role === "user" &&
		m.blocks
			.filter((b) => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n")
			.trimStart()
			.startsWith("[Request interrupted")
	);
}

/** cc 上下文压缩续接行（isCompactSummary 标记，jsonl 行级 flag）：「This
 *  session is being continued from a previous conversation…」是系统注入的
 * 总结，不是用户输入——渲染走居中提示条（可展开看总结），编辑/回退定位
 * 跳过。文本前缀兜底：屏上旧消息（follow 增量时代久远）可能没带上标记 */
export function isCompactMsg(m: ChatMessage): boolean {
	if (m.compact) return true;
	if (m.role !== "user") return false;
	const t = (m.blocks.find((b) => b.type === "text")?.text ?? "").trimStart();
	return t.startsWith("This session is being continued from a previous conversation");
}

/** cc 注入的后台任务通知（Agent 完成时的 user 行，内容是 `<task-notification>`
 * XML 文本）。不是用户输入：渲染走系统通知条，编辑/回退定位也要跳过
 * （与 Rust is_task_notice 同口径）。 */
export function isTaskNoticeMsg(m: ChatMessage): boolean {
	return (
		m.role === "user" &&
		m.blocks
			.filter((b) => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n")
			.trimStart()
			.startsWith("<task-notification>")
	);
}

/** cc 的斜杠命令机制行（user 行，内容是命令展开的 XML 文本；实证两种顺序：
 * `<command-message>` 在前（skill）与 `<command-name>` 在前（内置命令），
 * 配套 `<local-command-caveat>`/`<local-command-stdout>` 同属机制行——
 * 前缀口径与 Rust is_command_msg / clean_first_user 一致）。不是用户说的
 * 话：渲染成系统命令条，编辑/回退定位跳过。 */
export function isCommandMsg(m: ChatMessage): boolean {
	const t = m.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n")
		.trimStart();
	return (
		m.role === "user" &&
		(t.startsWith("<command-message>") ||
			t.startsWith("<command-name>") ||
			t.startsWith("<local-command"))
	);
}

/** uds 通道转发进来的跨会话消息（user 行，内容是 `<cross-session-message
 * from="..." from-name="...">` XML 包装文本——别的会话经 /tmp/cc-socks 投递，
 * 队列消费后流层回显）。不是本机用户输入：渲染走中性跨会话条，编辑/回退
 * 定位跳过（与 Rust is_cross_session_text 同口径）。 */
export function isCrossSessionMsg(m: ChatMessage): boolean {
	return (
		m.role === "user" &&
		m.blocks
			.filter((b) => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n")
			.trimStart()
			.startsWith("<cross-session-message")
	);
}

/** cross-session-message 文本 → { from, body }（来源会话名与剥掉 XML 包装的
 * 正文）；结构不符（截断/变体）返回 null，调用方退回渲染原文 */
export function parseCrossSession(
	text: string,
): { from: string; body: string } | null {
	const m = text.match(/^<cross-session-message[^>]*>/);
	if (!m) return null;
	const from = m[0].match(/from-name="([^"]*)"/)?.[1] ?? "";
	const body = text.slice(m[0].length).replace(/<\/cross-session-message>\s*$/, "");
	return { from: from.trim(), body: body.trim() };
}

/** command-message 文本 → 命令名（如 "/accounts-cards"）；结构不符返回 null，
 * 调用方退回渲染原文摘要 */
export function parseCommandName(text: string): string | null {
	return text.match(/<command-name>([^<]*)<\/command-name>/)?.[1]?.trim() ?? null;
}

/** task-notification 文本 → { summary, result }；结构不符（截断/变体）返回 null，
 * 调用方退回渲染原文摘要 */
export function parseTaskNotice(
	text: string,
): { summary: string; result: string } | null {
	const summary = text.match(/<summary>([^<]*)<\/summary>/)?.[1]?.trim();
	const result = text.match(/<result>([\s\S]*)<\/result>/)?.[1]?.trim();
	if (!summary && !result) return null;
	return { summary: summary ?? "", result: result ?? "" };
}

/** 相对时间：3分钟内「刚刚」，然后 N分钟/N小时/N天，超过30天给日期 */
export function relativeTime(ms: number): string {
	const diff = Date.now() - ms;
	const min = 60_000;
	if (diff < 3 * min) return tCurrent("lib.justNow");
	if (diff < 60 * min) return tCurrent("lib.minAgo", { n: Math.floor(diff / min) });
	if (diff < 24 * 60 * min) return tCurrent("lib.hourAgo", { n: Math.floor(diff / (60 * min)) });
	if (diff < 30 * 24 * 60 * min) return tCurrent("lib.dayAgo", { n: Math.floor(diff / (24 * 60 * min)) });
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// 本地乐观消息的临时 uuid：模块级自增保证唯一（跨模块共享，避免同毫秒撞 key）
let uid = 0;
export const nextUid = () => `local-${Date.now()}-${uid++}`;

/** 消息流内容签名（条数＋总块数）：外部会话跟随轮询的变更判定——
 * tool_result 并回已有消息不增条数，只比条数会漏掉「工具结果／总结落盘」的刷新 */
export const msgFlowSize = (xs: ChatMessage[]) =>
	xs.length + xs.reduce((a, x) => a + x.blocks.length, 0);
