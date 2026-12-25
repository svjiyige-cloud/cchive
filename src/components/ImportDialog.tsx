import { useEffect, useState } from "react";
import { Shell } from "@/components/Shell";
import { Button } from "@/components/ui/button";
import { extractSessionIds } from "@/lib/subscribe";

/** 导入会话 ID：粘贴任意文本，Rust 端提取 uuid 并定位 jsonl */
export function ImportDialog({
	open,
	onClose,
	onImport,
}: {
	open: boolean;
	onClose: () => void;
	onImport: (text: string) => Promise<{ ok: number; fail: string[] }>;
}) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<{ ok: number; fail: string[] } | null>(null);

	useEffect(() => {
		if (open) {
			setText("");
			setResult(null);
		}
	}, [open]);

	if (!open) return null;
	const ids = extractSessionIds(text);

	return (
		<Shell
			title="导入会话 ID"
			desc="粘贴会话 ID（每行一个，或任意包含 ID 的文本，自动提取）"
			onClose={onClose}
		>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">
				<textarea
					autoFocus
					value={text}
					onChange={(e) => setText(e.target.value)}
					autoComplete="off"
					autoCorrect="off"
					autoCapitalize="off"
					spellCheck={false}
					placeholder={"13b78918-e9fd-4c68-afbe-128815889929\n7b7839a9-29a6-49e1-ba05-1de7bce63c4c\n…"}
					className="h-44 w-full resize-none rounded-2xl bg-muted/60 px-3.5 py-3 font-mono text-[12px] leading-relaxed outline-none placeholder:text-muted-foreground/60"
				/>
				{result && (
					<div className="mt-2 text-[12px]">
						{result.ok > 0 && (
							<span className="text-emerald-600 dark:text-emerald-400">
								已导入 {result.ok} 个会话
							</span>
						)}
						{result.fail.length > 0 && (
							<div className="mt-1 text-destructive">
								未找到 {result.fail.length} 个：
								<span className="font-mono text-[11px]">
									{result.fail.slice(0, 3).join("、")}
									{result.fail.length > 3 && " 等"}
								</span>
							</div>
						)}
					</div>
				)}
			</div>
			<div className="flex items-center justify-between border-t border-border/60 px-5 py-3">
				<span className="text-[12px] text-muted-foreground">
					{text.trim() ? `识别到 ${ids.length} 个 ID` : "等待粘贴…"}
				</span>
				<div className="flex gap-2">
					<Button variant="ghost" size="sm" onClick={onClose}>
						关闭
					</Button>
					<Button
						size="sm"
						disabled={ids.length === 0 || busy}
						onClick={async () => {
							setBusy(true);
							const r = await onImport(text);
							setBusy(false);
							// 全部成功 → 直接关闭；有失败 → 留在弹窗里展示失败明细
							if (r.ok > 0 && r.fail.length === 0) onClose();
							else setResult(r);
						}}
					>
						{busy ? "导入中…" : "导入"}
					</Button>
				</div>
			</div>
		</Shell>
	);
}
