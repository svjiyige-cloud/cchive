import { Check, ChevronDown, ChevronRight, FolderPlus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn, relativeTime } from "@/lib/utils";
import type { ProjectGroup } from "@/lib/types";

interface DNode {
	name: string;
	path: string;
	children: DNode[];
	isProject: boolean;
	sessions: ProjectGroup["sessions"];
	lastActive: number;
}

/** 折叠态持久化 key：UI 偏好走 localStorage（cchive- 前缀，同侧栏宽度／发送
 * 模式），collapsed 本身就是 path 集合，按 path 存数组即跨重启记住 */
const COLLAPSED_KEY = "cchive-dirtree-collapsed";

/** 目录树（订阅弹窗首页）：cwd 建 trie、单链压缩、按最近活动排序；
 * 搜索时过滤子树。多选模式下项目行点击变勾选（批量删除用），单删走
 * hover 垃圾桶的就地确认。 */
export default function DirTree({
	projects,
	q,
	multi,
	picked,
	onPick,
	onEnter,
	delTarget,
	onDelTarget,
	deleting,
	deleteFiles,
}: {
	projects: ProjectGroup[];
	q: string;
	/** 批量删除选择模式：项目行点击切换勾选而非进入 */
	multi: boolean;
	picked: Set<string>;
	onPick: (path: string) => void;
	onEnter: (path: string) => void;
	/** 树里待删项目（就地确认态） */
	delTarget: string | null;
	onDelTarget: (p: string | null) => void;
	deleting: boolean;
	deleteFiles: (files: string[], after?: () => void) => void;
}) {
	// 惰性初值读 localStorage（脏数据兜底空集），变更即落盘（挂载空跑一次无害）
	const [collapsed, setCollapsed] = useState<Set<string>>(() => {
		try {
			const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
			return new Set(Array.isArray(v) ? v : []);
		} catch {
			return new Set();
		}
	});
	useEffect(() => {
		localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
	}, [collapsed]);

	const tree = useMemo(() => {
		const root: DNode = {
			name: "",
			path: "",
			children: [],
			isProject: false,
			sessions: [],
			lastActive: 0,
		};
		for (const p of projects) {
			const parts = p.cwd.split("/").filter(Boolean);
			let node = root;
			for (const part of parts) {
				let c = node.children.find((x) => x.name === part);
				if (!c) {
					c = {
						name: part,
						path: node.path ? `${node.path}/${part}` : `/${part}`,
						children: [],
						isProject: false,
						sessions: [],
						lastActive: 0,
					};
					node.children.push(c);
				}
				node = c;
			}
			node.isProject = true;
			node.sessions = p.sessions;
			node.lastActive = p.last_active;
		}
		const propagate = (n: DNode): number => {
			let v = n.isProject ? n.lastActive : 0;
			for (const c of n.children) v = Math.max(v, propagate(c));
			n.lastActive = v;
			n.children.sort((a, b) => b.lastActive - a.lastActive);
			return v;
		};
		propagate(root);

		const k = q.trim().toLowerCase();
		const matches = (n: DNode): boolean => {
			if (!k) return true;
			if (
				n.isProject &&
				(n.path.toLowerCase().includes(k) ||
					n.sessions.some((s) => s.title.toLowerCase().includes(k)))
			)
				return true;
			return n.children.some(matches);
		};
		// 单链压缩：非项目且只有一个 child → 名字合并
		const collapse = (n: DNode): DNode => {
			let cur = n;
			while (!cur.isProject && cur.children.length === 1) {
				const child = cur.children[0];
				cur = { ...child, name: `${cur.name}/${child.name}` };
			}
			cur.children = cur.children.map(collapse).filter(matches);
			return cur;
		};
		return root.children.map(collapse).filter(matches);
	}, [projects, q]);

	const renderNode = (n: DNode, depth: number): React.ReactNode => {
		const open = q.trim() ? true : !collapsed.has(n.path);
		const display = n.name.replace(/^Users\/[^/]+/, "~");
		const pad = { paddingLeft: 8 + depth * 14 };
		if (n.isProject) {
			const on = picked.has(n.path);
			return (
				<div
					key={n.path}
					className={cn(
						"group/pj relative flex items-center gap-1 rounded-xl hover:bg-muted/70",
						multi && on && "bg-primary/8",
					)}
					style={pad}
				>
					<button
						type="button"
						onClick={() => (multi ? onPick(n.path) : onEnter(n.path))}
						className="flex min-w-0 flex-1 items-center gap-2.5 py-2 text-left"
					>
						{multi ? (
							<span
								className={cn(
									"flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors",
									on
										? "border-primary bg-primary text-primary-foreground"
										: "border-border bg-background",
								)}
							>
								{on && <Check className="size-3" strokeWidth={3} />}
							</span>
						) : (
							<FolderPlus className="size-4 shrink-0 text-muted-foreground" />
						)}
						<span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium">
							{display}
						</span>
						{/* WKWebView 的 opacity 淡出随机不生效而右侧按钮是 display 显隐 → 重叠；visibility 稳定 */}
						<span
							className={cn(
								"shrink-0 pr-1.5 text-[11px] text-muted-foreground tabular-nums",
								!multi && "group-hover/pj:invisible",
							)}
						>
							{n.sessions.length} · {relativeTime(n.lastActive * 1000)}
						</span>
					</button>
					{!multi &&
						(delTarget === n.path ? (
							<span className="absolute right-2 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 rounded-lg bg-card px-1.5 py-0.5 text-[11px] shadow-sm ring-1 ring-border/60">
								<button
									type="button"
									disabled={deleting}
									className="font-medium text-destructive underline underline-offset-2"
									onClick={() =>
										deleteFiles(
											n.sessions.map((s) => s.file),
											() => onDelTarget(null),
										)
									}
								>
									{deleting ? "删除中…" : `确认删 ${n.sessions.length} 个`}
								</button>
								<button
									type="button"
									className="text-muted-foreground underline underline-offset-2"
									onClick={() => onDelTarget(null)}
								>
									取消
								</button>
							</span>
						) : (
							<button
								type="button"
								title="删除该目录全部会话"
								onClick={() => onDelTarget(n.path)}
								className="absolute top-1/2 right-2.5 hidden -translate-y-1/2 rounded-md p-1 text-muted-foreground group-hover/pj:block hover:bg-muted hover:text-destructive"
							>
								<Trash2 className="size-3.5" />
							</button>
						))}
				</div>
			);
		}
		return (
			<div key={n.path}>
				<button
					type="button"
					onClick={() =>
						setCollapsed((s) => {
							const nx = new Set(s);
							if (nx.has(n.path)) nx.delete(n.path);
							else nx.add(n.path);
							return nx;
						})
					}
					className="flex w-full items-center gap-1.5 rounded-xl px-2 py-1.5 text-left hover:bg-muted/70"
					style={pad}
					title={n.path.replace(/^\/Users\/[^/]+/, "~")}
				>
					{open ? (
						<ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
					) : (
						<ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
					)}
					<FolderPlus className="size-4 shrink-0 text-muted-foreground/70" />
					<span className="truncate font-mono text-[12px] text-muted-foreground">
						{display}
					</span>
				</button>
				{open && n.children.map((c) => renderNode(c, depth + 1))}
			</div>
		);
	};

	return <>{tree.map((n) => renderNode(n, 0))}</>;
}
