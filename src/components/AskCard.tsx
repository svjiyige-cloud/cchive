import { CircleHelp } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { PermReq } from "@/lib/types";

/** 半成品作答草稿（按 request_id 挂在 ChatView 层）：卡片曾被 Virtuoso
 * 内联 Footer 连带重挂载，本地 state 一重渲染就丢——提升受控后，
 * 重挂载/事件刷新都不再清用户的已选项 */
export interface AskDraft {
	// 状态按 question 索引存（重复 question 全文互不干扰），提交时才转全文 map
	picked: Record<number, string | string[] | undefined>;
	typed: Record<number, string>;
	note: string;
}
export const emptyAskDraft = (): AskDraft => ({ picked: {}, typed: {}, note: "" });

/**
 * AskUserQuestion 答题卡：选项点选（单选可再点取消/多选 toggle）+ 无选项题自由输入
 * + 工具级补充说明。提交时 answers 的 key 用 question 原文（协议既定，禁 trim/变形）；
 * 多选值逗号 join。不强制每题必答——未答的题不进 map，cc 按部分未答处理。
 */
export default function AskCard({
	p,
	draft,
	onDraft,
	onRespond,
}: {
	p: PermReq;
	draft: AskDraft;
	onDraft: (d: AskDraft) => void;
	onRespond: (p: PermReq, answers: Record<string, string>, response?: string) => void;
}) {
	const qs = p.questions ?? [];
	const [detail, setDetail] = useState(false);
	const { picked, typed, note } = draft;

	const toggle = (i: number, label: string, multi: boolean) => {
		onDraft({
			...draft,
			picked: (() => {
				const cur = picked[i];
				if (!multi) return { ...picked, [i]: cur === label ? undefined : label };
				const arr = Array.isArray(cur) ? cur : cur ? [cur] : [];
				return {
					...picked,
					[i]: arr.includes(label) ? arr.filter((x) => x !== label) : [...arr, label],
				};
			})(),
		});
	};

	const submit = () => {
		const answers: Record<string, string> = {};
		qs.forEach((q, i) => {
			const sel = picked[i];
			const v = Array.isArray(sel) ? sel.join(",") : sel;
			if (v) answers[q.question] = v; // key = question 原文
			const t = typed[i]?.trim();
			if (t && !q.options?.length) answers[q.question] = t;
		});
		// response 与 answers 互斥（实证 probe5：同传时 cc 只呈现 response，
		// 选项会被无视）——仅未选任何选项时把补充说明作为自由作答
		const free = Object.keys(answers).length ? undefined : note.trim() || undefined;
		onRespond(p, answers, free);
	};

	// 兜底：未来其它 requires_user_interaction 工具（无 questions）——保出口不卡会话
	if (!qs.length)
		return (
			<div className="w-full rounded-2xl border border-sky-500/40 bg-sky-500/5 p-3.5">
				<div className="flex items-center gap-2 text-[13px] font-medium">
					<CircleHelp className="size-4 text-sky-600 dark:text-sky-400" />
					Claude 请求交互确认 <span className="font-mono">{p.tool_name ?? "tool"}</span>
				</div>
				<button
					type="button"
					onClick={() => setDetail((v) => !v)}
					className="mt-1.5 w-full overflow-hidden rounded-xl bg-background/70 px-3 py-2 text-left font-mono text-[11px] whitespace-pre-wrap text-muted-foreground"
				>
					{JSON.stringify(p.input ?? {}, null, 2).slice(0, detail ? 4000 : 300)}
					{!detail && "…"}
				</button>
				<div className="mt-2.5">
					<Button size="sm" variant="outline" onClick={() => onRespond(p, {})}>
						跳过
					</Button>
				</div>
			</div>
		);

	return (
		<div className="w-full rounded-2xl border border-sky-500/40 bg-sky-500/5 p-3.5">
			<div className="flex items-center gap-2 text-[13px] font-medium">
				<CircleHelp className="size-4 text-sky-600 dark:text-sky-400" />
				Claude 想向你确认几个问题
			</div>
			<div className="mt-2 space-y-3">
				{qs.map((q, i) => (
					<div key={i} className="rounded-xl bg-background/70 px-3 py-2.5">
						{q.header && (
							<div className="mb-0.5 text-[11px] font-medium tracking-wide text-muted-foreground">
								{q.header}
							</div>
						)}
						<div className="text-[13px] leading-relaxed">{q.question}</div>
						{q.options?.length ? (
							<div className="mt-2 space-y-1.5">
								{q.options.map((o) => {
									const sel = picked[i];
									const on = sel === o.label || (Array.isArray(sel) && sel.includes(o.label));
									return (
										<button
											key={o.label}
											type="button"
											onClick={() => toggle(i, o.label, !!q.multiSelect)}
											className={cn(
												"w-full rounded-lg border px-2.5 py-1.5 text-left text-[12.5px] transition-colors",
												on
													? "border-sky-500/60 bg-sky-500/10"
													: "border-border/70 hover:bg-muted/60",
											)}
										>
											<span className={cn("font-medium", on && "text-sky-700 dark:text-sky-300")}>
												{o.label}
											</span>
											{o.description && (
												<span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">
													{o.description}
												</span>
											)}
										</button>
									);
								})}
							</div>
						) : (
							<Textarea
								rows={1}
								value={typed[i] ?? ""}
								onChange={(e) => onDraft({ ...draft, typed: { ...typed, [i]: e.target.value } })}
								placeholder="输入你的回答…"
								className="mt-1.5 min-h-8 text-[12.5px]"
							/>
						)}
					</div>
				))}
				<Textarea
					rows={1}
					value={note}
					onChange={(e) => onDraft({ ...draft, note: e.target.value })}
					placeholder="补充说明（未选任何选项时作为自由作答发送）"
					className="min-h-8 text-[12.5px]"
				/>
			</div>
			<div className="mt-2.5 flex gap-2">
				<Button size="sm" onClick={submit}>
					提交回答
				</Button>
				<Button size="sm" variant="outline" onClick={() => onRespond(p, {})}>
					跳过
				</Button>
			</div>
		</div>
	);
}
