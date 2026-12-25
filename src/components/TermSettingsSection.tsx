/**
 * 设置弹窗的「终端」区块：全局快捷键录制＋默认目录。
 * 数据源全在 Rust（~/.claude/cchive-term.json），这里只读快照、提交变更；
 * 快捷键组合串与 global-shortcut 约定一致（Modifier+Code，e.code 与
 * keyboard-types 的 Code 名一一对应）。
 */
import { useEffect, useState } from "react";
import { call } from "@/lib/ipc";
import { isWindows } from "@/lib/platform";
import { Row, Section } from "@/components/SettingsDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd, KbdGroup } from "@/components/ui/kbd";

interface TermSettings {
	shortcut: string;
	dir: string;
	effectiveDir: string;
}

/** 修饰键符号（显示用；组合串仍用全名）。Windows 显示全名（Ctrl/Alt/Shift/Win） */
const MOD_SYMBOL: Record<string, string> = isWindows
	? { Control: "Ctrl", Option: "Alt", Shift: "Shift", Super: "Win" }
	: {
			Control: "⌃",
			Option: "⌥",
			Shift: "⇧",
			Super: "⌘",
		};

/** e.code → 可读键名（KeyT→T、Digit1→1、Backquote→`，其余原样） */
function codeLabel(code: string): string {
	if (code.startsWith("Key")) return code.slice(3);
	if (code.startsWith("Digit")) return code.slice(5);
	const special: Record<string, string> = {
		Backquote: "`",
		Space: "空格",
		Minus: "-",
		Equal: "=",
		BracketLeft: "[",
		BracketRight: "]",
		Backslash: "\\",
		Semicolon: ";",
		Quote: "'",
		Comma: ",",
		Period: ".",
		Slash: "/",
		Tab: "Tab",
		CapsLock: "Caps",
		Enter: "↩",
		ArrowUp: "↑",
		ArrowDown: "↓",
		ArrowLeft: "←",
		ArrowRight: "→",
	};
	return special[code] ?? code;
}

/** keydown → 组合串；纯修饰键（还没按主键）返回 null 继续等 */
function comboFrom(e: KeyboardEvent): string | null {
	if (/^(Control|Shift|Alt|Meta)(Left|Right)?$/.test(e.code)) return null;
	const mods: string[] = [];
	// 顺序＝macOS 显示惯例 ⌃⌥⇧⌘
	if (e.ctrlKey) mods.push("Control");
	if (e.altKey) mods.push("Option");
	if (e.shiftKey) mods.push("Shift");
	if (e.metaKey) mods.push("Super");
	return [...mods, e.code].join("+");
}

export function TermSettingsSection({ onToast }: { onToast: (t: string) => void }) {
	const [shortcut, setShortcut] = useState("");
	const [dir, setDir] = useState("");
	const [effDir, setEffDir] = useState("");
	const [dirDraft, setDirDraft] = useState("");
	const [recording, setRecording] = useState(false);

	const apply = (s: TermSettings) => {
		setShortcut(s.shortcut);
		setDir(s.dir);
		setEffDir(s.effectiveDir);
		setDirDraft(s.dir);
	};
	useEffect(() => {
		call<TermSettings>("term_get_settings").then(apply).catch(() => {});
	}, []);

	// 录制态：capture 拦截一切按键；Esc 取消；组合成立即提交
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
			const hasMod = e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;
			if (!hasMod && !/^F\d{1,2}$/.test(e.code)) {
				onToast("快捷键需包含 Ctrl／⌘／⌥／⇧ 之一");
				return;
			}
			setRecording(false);
			call<TermSettings>("term_set_settings", { shortcut: combo })
				.then(apply)
				.catch((err) => onToast(`快捷键设置失败：${String(err)}`));
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [recording]);

	const submitDir = () => {
		const d = dirDraft.trim();
		if (d === dir) return;
		call<TermSettings>("term_set_settings", { dir: d })
			.then(apply)
			.catch((err) => {
				onToast(`目录设置失败：${String(err)}`);
				setDirDraft(dir);
			});
	};

	return (
		<Section label="终端">
			<Row
				title="全局唤起快捷键"
				desc={`唤起独立终端窗口${effDir ? `（起始目录 ${effDir.replace(/^\/Users\/[^/]+/, "~")}）` : ""}`}
			>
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
			<Row title="默认目录" desc="留空＝~/dev（不存在时用家目录）">
				<Input
					value={dirDraft}
					placeholder="~/dev"
					className="w-52 font-mono text-[12px]"
					onChange={(e) => setDirDraft(e.target.value)}
					onBlur={submitDir}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							(e.target as HTMLInputElement).blur();
						}
					}}
				/>
			</Row>
		</Section>
	);
}
