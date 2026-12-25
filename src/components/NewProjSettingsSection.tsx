/**
 * 设置弹窗的「新建项目」区块：全局唤起快捷键录制。
 * 数据源在 Rust（~/.claude/cchive-newproj.json），触发后 Rust 把主窗口
 * 置前并广播 cchive://newproj（App 打开 NewProjectDialog）
 */
import { useEffect, useState } from "react";
import { call } from "@/lib/ipc";
import { Row, Section } from "@/components/SettingsDialog";
import { Button } from "@/components/ui/button";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { MOD_SYMBOL, codeLabel, comboFrom, comboValid } from "@/lib/shortcut";

export function NewProjSettingsSection({ onToast }: { onToast: (t: string) => void }) {
	const [shortcut, setShortcut] = useState("");
	const [recording, setRecording] = useState(false);

	useEffect(() => {
		call<{ shortcut: string }>("newproj_get_settings")
			.then((s) => setShortcut(s.shortcut))
			.catch(() => {});
	}, []);

	useEffect(() => {
		if (!recording) return;
		const onKey = (e: KeyboardEvent) => {
			e.preventDefault();
			e.stopPropagation();
			if (e.key === "Escape") {
				setRecording(false);
				return;
			}
			const combo = comboFrom(e);
			if (!combo) return;
			if (!comboValid(e)) {
				onToast("快捷键需包含 Ctrl／⌘／⌥／⇧ 之一");
				return;
			}
			setRecording(false);
			call<{ shortcut: string }>("newproj_set_settings", { shortcut: combo })
				.then((s) => setShortcut(s.shortcut))
				.catch((err) => onToast(`快捷键设置失败：${String(err)}`));
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [recording]);

	return (
		<Section label="新建项目">
			<Row title="全局唤起快捷键" desc="任意应用中唤起 CCHive 并打开新建项目弹窗">
				<Button
					variant={recording ? "default" : "outline"}
					size="sm"
					className="min-w-16"
					onClick={() => setRecording((v) => !v)}
				>
					{recording ? (
						"按下新组合…"
					) : shortcut ? (
						<KbdGroup>
							{shortcut.split("+").map((p, i) => (
								<Kbd key={i}>{MOD_SYMBOL[p] ?? codeLabel(p)}</Kbd>
							))}
						</KbdGroup>
					) : (
						"未设置"
					)}
				</Button>
			</Row>
		</Section>
	);
}
