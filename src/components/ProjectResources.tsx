import { BookOpen, Brain, FileText, Library, Wrench, X } from "lucide-react";
import Markdown from "react-markdown";
import { mdUrlTransform } from "@/lib/md";
import remarkGfm from "remark-gfm";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { MarkdownCode } from "@/components/CodeBlock";
import { Button } from "@/components/ui/button";
import { call } from "@/lib/ipc";

interface ResEntry {
	path: string;
	scope: "project" | "global" | "memory";
	name?: string | null;
	desc?: string | null;
	/** 小体积内容直接内联（全局 MCP 的 mcpServers 提取段） */
	content?: string | null;
}

interface Resources {
	claudeMd: ResEntry[];
	memory: ResEntry[];
	mcp: ResEntry[];
	skills: ResEntry[];
}

type TabKey = keyof Resources;

const TABS: { key: TabKey; label: string; Icon: typeof FileText }[] = [
	{ key: "claudeMd", label: "CLAUDE.md", Icon: FileText },
	{ key: "memory", label: "记忆", Icon: Brain },
	{ key: "mcp", label: "MCP", Icon: Wrench },
	{ key: "skills", label: "Skills", Icon: Library },
];

const SCOPE_BADGE: Record<string, string> = {
	project: "项目",
	global: "全局",
	memory: "记忆",
};

/** 项目资源查看器（只读）：CLAUDE.md／记忆／MCP／Skills 四类，
 * 左列表右预览；读取走 Rust 侧路径围栏（仅 ~/.claude 与项目子树） */
export default function ProjectResources({
	open,
	onClose,
	cwd,
}: {
	open: boolean;
	onClose: () => void;
	cwd: string | null;
}) {
	const [res, setRes] = useState<Resources | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [tab, setTab] = useState<TabKey>("claudeMd");
	const [sel, setSel] = useState<ResEntry | null>(null);
	const [body, setBody] = useState<string | null>(null);
	const [loadingBody, setLoadingBody] = useState(false);

	// 打开即拉清单；切会话（cwd 变）重拉并复位选中
	useEffect(() => {
		if (!open || !cwd) return;
		setRes(null);
		setErr(null);
		setSel(null);
		setBody(null);
		call<Resources>("project_resources", { cwd })
			.then((r) => {
				setRes(r);
				// 首个非空类直接选中，省一次点击
				const first = TABS.find((t) => (r[t.key] ?? []).length > 0);
				if (first) setTab(first.key);
			})
			.catch((e) => setErr(String(e)));
	}, [open, cwd]);

	// 选中条目 → 拉内容（内联 content 的直接用）
	useEffect(() => {
		if (!sel) return;
		if (sel.content != null) {
			setBody(sel.content);
			return;
		}
		setLoadingBody(true);
		setBody(null);
		call<string>("read_text_file", { path: sel.path, cwd })
			.then(setBody)
			.catch((e) => setBody(`⚠ ${String(e)}`))
			.finally(() => setLoadingBody(false));
	}, [sel, cwd]);

	// Esc 关闭
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, onClose]);

	if (!open) return null;
	const entries = res ? res[tab] ?? [] : [];

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6"
			onClick={onClose}
		>
			<div
				className="flex h-[min(680px,82vh)] w-[min(900px,94vw)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				{/* 头部：标题 + 项目路径 + 关闭 */}
				<div className="flex h-13 shrink-0 items-center gap-3 border-b border-border px-4">
					<BookOpen className="size-4 shrink-0 text-muted-foreground" />
					<span className="text-[13px] font-medium">项目资源</span>
					<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
						{(cwd ?? "").replace(/^\/Users\/[^/]+/, "~")}
					</span>
					<Button variant="ghost" size="icon-sm" onClick={onClose} title="关闭 (Esc)">
						<X className="size-4" />
					</Button>
				</div>
				{err ? (
					<div className="flex flex-1 items-center justify-center p-6 text-[12.5px] text-muted-foreground">
						⚠ {err}
					</div>
				) : (
					<>
						{/* 分类 tab */}
						<div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1.5">
							{TABS.map(({ key, label, Icon }) => {
								const n = res ? (res[key] ?? []).length : 0;
								return (
									<button
										key={key}
										type="button"
										disabled={!res || n === 0}
										onClick={() => {
											setTab(key);
											setSel(null);
											setBody(null);
										}}
										className={cn(
											"flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px]",
											tab === key
												? "bg-secondary font-medium"
												: "text-muted-foreground hover:bg-muted/50 disabled:opacity-40",
										)}
									>
										<Icon className="size-3.5" />
										{label}
										{n > 0 && <span className="tabular-nums opacity-60">{n}</span>}
									</button>
								);
							})}
						</div>
						<div className="flex min-h-0 flex-1">
							{/* 左：条目列表 */}
							<div className="w-60 shrink-0 overflow-y-auto border-r border-border p-1.5">
								{entries.length === 0 && (
									<div className="p-3 text-[12px] text-muted-foreground/70">无</div>
								)}
								{entries.map((e) => (
									<button
										key={e.path}
										type="button"
										onClick={() => setSel(e)}
										className={cn(
											"flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left",
											sel?.path === e.path ? "bg-secondary" : "hover:bg-muted/50",
										)}
									>
										<span className="flex items-center gap-1.5">
											<span className="min-w-0 truncate text-[12px] font-medium">
												{e.name ?? e.path.split("/").pop()}
											</span>
											<span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">
												{SCOPE_BADGE[e.scope] ?? e.scope}
											</span>
										</span>
										{e.desc && (
											<span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
												{e.desc}
											</span>
										)}
									</button>
								))}
							</div>
							{/* 右：内容预览 */}
							<div className="cc-md min-w-0 flex-1 overflow-y-auto p-4 text-[12.5px] leading-relaxed">
								{!sel ? (
									<div className="flex h-full items-center justify-center text-[12px] text-muted-foreground/60">
										选择左侧条目查看
									</div>
								) : loadingBody ? (
									<div className="text-[12px] text-muted-foreground">读取中…</div>
								) : sel.path.endsWith(".json") || sel.content != null ? (
									<pre className="overflow-x-auto rounded-lg bg-muted/40 p-3 font-mono text-[11.5px] whitespace-pre">
										{body ?? ""}
									</pre>
								) : (
									<Markdown remarkPlugins={[remarkGfm]} urlTransform={mdUrlTransform} components={{ code: MarkdownCode }}>
										{body ?? ""}
									</Markdown>
								)}
							</div>
						</div>
					</>
				)}
			</div>
		</div>
	);
}
