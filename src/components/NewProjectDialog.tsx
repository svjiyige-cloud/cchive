import { useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { call } from "@/lib/ipc";

/**
 * 按描述新建项目（p new 的 GUI 版）：
 * 描述/初始 prompt → claude 生成 kebab-case 候选名 → 选择（可换一批/自填）
 * → 建目录＋订阅 → 在新目录开会话并把描述作为首条消息发出
 */
export function NewProjectDialog({
	open,
	onClose,
	onCreated,
	onToast,
}: {
	open: boolean;
	onClose: () => void;
	/** 创建完成：在 path 开新会话并自动发送 prompt（App 层统筹） */
	onCreated: (path: string, prompt: string) => void;
	onToast: (t: string) => void;
}) {
	const [desc, setDesc] = useState("");
	const [parent, setParent] = useState("~/dev");
	const [names, setNames] = useState<string[]>([]);
	// 「换一批」要排除的全部历史候选（含当前批），传给 Rust 让模型避开
	const [triedRef, setTried] = useState<string[]>([]);
	const [picked, setPicked] = useState<string>("");
	const [custom, setCustom] = useState("");
	const [busy, setBusy] = useState(false);
	const [creating, setCreating] = useState(false);
	const descRef = useRef(desc);
	descRef.current = desc;

	// 每次打开重置（上次的中途态不留）
	useEffect(() => {
		if (open) {
			setDesc("");
			setParent("~/dev");
			setNames([]);
			setTried([]);
			setPicked("");
			setCustom("");
			setBusy(false);
			setCreating(false);
		}
	}, [open]);

	const suggest = async (exclude: string[]) => {
		const d = descRef.current.trim();
		if (!d) return onToast("先描述一下要做什么项目");
		setBusy(true);
		try {
			const ns = await call<string[]>("newproj_suggest", {
				description: d,
				exclude: exclude.length ? exclude : null,
			});
			setNames(ns);
			setTried((t) => [...t, ...ns]);
			setPicked(ns[0] ?? "");
			setCustom("");
		} catch (e) {
			onToast(`命名失败: ${String(e)}`);
		} finally {
			setBusy(false);
		}
	};

	const finalName = (custom.trim() || picked).trim();

	const create = async () => {
		if (!finalName) return onToast("先选择或输入项目名");
		if (!descRef.current.trim()) return onToast("描述为空，新会话没有首条指令");
		setCreating(true);
		try {
			const r = await call<{ path: string }>("newproj_create", {
				name: finalName,
				parent,
			});
			onClose();
			onCreated(r.path, descRef.current.trim());
		} catch (e) {
			onToast(String(e));
		} finally {
			setCreating(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={(o) => !o && onClose()}>
			<DialogContent title="新建项目">
				<div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pb-5">
					<div className="flex flex-col gap-1.5">
						<span className="text-[13px] font-medium">项目描述 / 初始 prompt</span>
						<Textarea
							rows={3}
							value={desc}
							onChange={(e) => setDesc(e.target.value)}
							placeholder="例如：给博客做一个 RSS 订阅聚合器，支持关键词过滤"
							className="text-[13px]"
						/>
						<span className="text-[11px] text-muted-foreground">
							创建后这段描述会作为首条消息发给新会话里的 Claude
						</span>
					</div>

					<div className="flex items-end gap-2">
						<div className="flex min-w-0 flex-1 flex-col gap-1.5">
							<span className="text-[12px] text-muted-foreground">父目录</span>
							<Input
								value={parent}
								onChange={(e) => setParent(e.target.value)}
								placeholder="~/dev"
								className="font-mono text-[12px]"
							/>
						</div>
						<Button
							size="sm"
							variant="outline"
							disabled={busy || creating || !desc.trim()}
							onClick={() => void suggest([])}
						>
							{busy ? (
								<Loader2 className="size-3.5 animate-spin" />
							) : (
								<Sparkles className="size-3.5" />
							)}
							{names.length ? "重新生成" : "生成项目名"}
						</Button>
					</div>

					{!!names.length && (
						<div className="flex flex-col gap-2">
							<div className="flex items-center justify-between">
								<span className="text-[13px] font-medium">选择项目名</span>
								<button
									type="button"
									disabled={busy}
									onClick={() => void suggest(triedRef)}
									className="flex items-center gap-1 text-[11.5px] text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
								>
									<RefreshCw className="size-3" />
									换一批
								</button>
							</div>
							<div className="flex flex-wrap gap-1.5">
								{names.map((n) => (
									<button
										key={n}
										type="button"
										onClick={() => {
											setPicked(n);
											setCustom("");
										}}
										className={cn(
											"rounded-lg border px-2.5 py-1 font-mono text-[12.5px] transition-colors",
											picked === n && !custom.trim()
												? "border-primary/60 bg-primary/10 text-primary"
												: "border-border/70 hover:bg-muted/60",
										)}
									>
										{n}
									</button>
								))}
							</div>
							<Input
								value={custom}
								onChange={(e) => setCustom(e.target.value)}
								placeholder={`或自定义（kebab-case，默认 ${names[0]}）`}
								className="font-mono text-[12px]"
							/>
						</div>
					)}

					<div className="flex justify-end gap-2">
						<Button variant="outline" size="sm" onClick={onClose}>
							取消
						</Button>
						<Button
							size="sm"
							disabled={creating || !finalName || busy || !desc.trim()}
							onClick={() => void create()}
						>
							{creating ? <Loader2 className="size-3.5 animate-spin" /> : null}
							创建并开始
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
