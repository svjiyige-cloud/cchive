import { useMemo, useState } from "react";
import Markdown from "react-markdown";
import { mdUrlTransform } from "@/lib/md";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import type { Block } from "@/lib/types";
import { CopyBtn } from "@/components/ui/copy-btn";

/** 悬浮复制按钮：照 markdown 代码块的模式叠在内容区右上角(外层 group.relative + absolute，不占布局流)，
    默认隐形、hover 内容区才显现；自带近实底小方块 + 细边框做「垫底」，
    无论叠在纯文本 / JSON 高亮 / markdown 渲染结果上都与内容隔离，两主题一眼可辨 */
const FLOAT_COPY =
	"absolute top-2 right-2 border border-border/70 bg-background/90 p-1 text-muted-foreground hover:bg-muted hover:text-foreground dark:bg-muted/90";

/** 大文本分段渲染：行多按行分段，单行巨串(pretty JSON 里整个文件内容是一行)按字符分段；
    「继续显示」逐段追加，展开大结果不再一次铺满 DOM，防 WKWebView 卡顿；复制仍走完整原文 */
const FIRST_LINES = 200;
const STEP_LINES = 600;
const CHAR_TRIGGER = 40_000;
const CHAR_STEP = 20_000;

/** markdown 正文超过该字符量不再整篇渲染预览，回退分段原文(计划类文档远小于此) */
const MD_MAX = 100_000;

/** JSON 着色的兜底上限：分段后仍超长(单行巨串等)就退纯文本 */
const JSON_HL_MAX = 60_000;

/**
 * 从 tool_use 的 input(pretty JSON 字符串，见 blocks.rs)里提取可渲染 markdown 的正文：
 * Write / Edit 写 .md 文件取 content / new_string，ExitPlanMode 取 plan；
 * 其余工具与解析失败一律返回 null，展开态回退纯原文，绝不白屏。
 */
function mdSource(b: Block): string | null {
	if (b.type !== "tool_use") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(b.input ?? "");
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const o = parsed as Record<string, unknown>;
	const str = (k: string): string | null => (typeof o[k] === "string" ? (o[k] as string) : null);
	const pick = (s: string | null) => (s && s.trim() && s.length <= MD_MAX ? s : null);
	const path = str("file_path") ?? str("notebook_path");
	if (b.name === "ExitPlanMode") return pick(str("plan"));
	if (b.name === "Write" && path?.toLowerCase().endsWith(".md")) return pick(str("content"));
	if (b.name === "Edit" && path?.toLowerCase().endsWith(".md")) return pick(str("new_string"));
	return null;
}

/** 轻量 JSON 着色：键 / 字符串 / 数字 / 字面量分色，标点走 muted 底色。
    正则手写不引依赖；超长文本或超长字符串退回纯文本。 */
const JSON_TOKEN =
	/("(?:[^"\\]|\\.)*")(\s*:)?|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b/g;

function JsonRaw({ text }: { text: string }) {
	const nodes = useMemo<React.ReactNode[] | null>(() => {
		if (text.length > JSON_HL_MAX) return null;
		const out: React.ReactNode[] = [];
		let last = 0;
		for (const m of text.matchAll(JSON_TOKEN)) {
			const i = m.index ?? 0;
			if (i > last) out.push(text.slice(last, i));
			const full = m[0];
			const strTok = m[1] as string | undefined;
			const colon = m[2] as string | undefined;
			if (strTok !== undefined) {
				// 带冒号的是键；值字符串超过 200 字符不再整段染色，避免一堵色墙
				if (colon !== undefined) {
					out.push(<span key={out.length} className="text-sky-600 dark:text-sky-300">{strTok}</span>);
					out.push(colon);
				} else if (strTok.length <= 200) {
					out.push(<span key={out.length} className="text-emerald-700 dark:text-emerald-300">{strTok}</span>);
				} else {
					out.push(strTok);
				}
			} else if (full === "true" || full === "false" || full === "null") {
				out.push(<span key={out.length} className="text-violet-600 dark:text-violet-300">{full}</span>);
			} else {
				out.push(<span key={out.length} className="text-amber-600 dark:text-amber-400">{full}</span>);
			}
			last = i + full.length;
		}
		if (last < text.length) out.push(text.slice(last));
		return out;
	}, [text]);
	if (!nodes) return <>{text}</>;
	return <>{nodes}</>;
}

/** 分段原文视图：贴 muted/border 色系的内嵌浅底(标记 .cc-tool-raw 以跳出 .cc-md pre 的深色代码块配色),
    highlight 时做轻量 JSON 着色(只着色已渲染的分段) */
function RawPre({
	text,
	className,
	highlight = false,
}: {
	text: string;
	className?: string;
	highlight?: boolean;
}) {
	const [step, setStep] = useState(0);
	const lines = useMemo(() => text.split("\n"), [text]);
	// 行多走行分段；行少字多(整文件内容挤在一行)走字符分段
	const lineMode = lines.length > FIRST_LINES;
	const total = lineMode ? lines.length : text.length;
	const first = lineMode ? FIRST_LINES : CHAR_TRIGGER;
	const unit = lineMode ? STEP_LINES : CHAR_STEP;
	const shownCount = first + step * unit;
	const truncated = total > shownCount;
	const shown = truncated
		? lineMode
			? lines.slice(0, shownCount).join("\n")
			: text.slice(0, shownCount)
		: text;
	return (
		<div>
			<pre
				className={cn(
					"cc-tool-raw max-h-80 overflow-auto border-t border-border/70 bg-background/60 px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground",
					className,
				)}
			>
				{highlight ? <JsonRaw text={shown} /> : shown}
			</pre>
			{truncated && (
				<button
					type="button"
					onClick={() => setStep((v) => v + 1)}
					className="w-full border-t border-border/70 bg-muted/30 px-3 py-1.5 text-center text-[11px] text-muted-foreground hover:bg-muted/60 hover:text-foreground"
				>
					继续显示(还有 {total - shownCount} {lineMode ? "行" : "字符"})
				</button>
			)}
		</div>
	);
}

/**
 * tool_use 展开态：能提取 markdown 正文的(Write/Edit 写 .md、ExitPlanMode 计划)顶部给「预览 / 原文」切换，
    默认渲染预览；其余工具就是纯原文。复制按钮悬浮在内容区右上角，拷的是 input 原始 JSON，与视图无关。
 */
export function ToolUseDetails({
	b,
	codeComponent,
}: {
	b: Block;
	/** markdown 预览里代码块的渲染器(CodeBlock 的 MarkdownCode，带复制按钮与语言角标) */
	codeComponent?: React.ComponentType<React.ComponentProps<"code">>;
}) {
	const md = mdSource(b);
	const [view, setView] = useState<"preview" | "raw">("preview");
	return (
		<div>
			{md && (
				<div className="flex items-center gap-1 border-t border-border/70 bg-muted/30 px-2 py-1">
					{(["preview", "raw"] as const).map((v) => (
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
			<div className="group relative">
				{md && view === "preview" ? (
					<div className="cc-md max-h-80 overflow-auto border-t border-border/70 px-3.5 py-2.5 text-[12px]">
						<Markdown remarkPlugins={[remarkGfm]} urlTransform={mdUrlTransform} components={codeComponent ? { code: codeComponent } : {}}>
							{md}
						</Markdown>
					</div>
				) : (
					<RawPre text={b.input ?? ""} highlight />
				)}
				<CopyBtn text={b.input ?? ""} className={FLOAT_COPY} title="复制原始 JSON" />
			</div>
		</div>
	);
}

/** tool_result 展开态：不做视图切换，纯输出就是纯输出；能整体识别为 JSON 就着色。
    显示截断在 4000 字符(blocks.rs 侧已截 8000)，复制按钮悬浮右上角、拿完整 b.text */
export function ToolResultDetails({ b }: { b: Block }) {
	const text = b.text ?? "";
	const preview = text.slice(0, 4000);
	const isJson = useMemo(() => {
		const t = text.trim();
		if (!t || t.length > JSON_HL_MAX) return false;
		try {
			JSON.parse(t);
			return true;
		} catch {
			return false;
		}
	}, [text]);
	return (
		<div className="group relative">
			<pre
				className={cn(
					"cc-tool-raw max-h-96 overflow-auto border-t px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap",
					b.is_error
						? "border-destructive/30 bg-destructive/5 text-destructive/90"
						: "border-border/70 bg-background/60 text-muted-foreground",
				)}
			>
				{isJson ? <JsonRaw text={preview} /> : preview}
				{text.length > 4000 && "\n…(已截断，完整内容见 jsonl)"}
			</pre>
			<CopyBtn
				text={text}
				className={cn(FLOAT_COPY, b.is_error && "text-destructive/80 hover:text-destructive")}
				title="复制完整输出"
			/>
		</div>
	);
}
