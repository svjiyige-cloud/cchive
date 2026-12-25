/**
 * 快捷键组合录制工具：keydown → global-shortcut 组合串（Modifier+Code，
 * e.code 与 keyboard-types 的 Code 名一一对应）。TermSettingsSection 与
 * NewProjSettingsSection 共用
 */
import { tCurrent } from "@/i18n";
import { isWindows } from "@/lib/platform";

/** 修饰键符号（显示用；组合串仍用全名）。macOS 用符号惯例，Windows 用
 *  全名（Ctrl/Alt/Shift/Win）——符号在 Windows 键盘用户面前是黑话 */
export const MOD_SYMBOL: Record<string, string> = isWindows
	? { Control: "Ctrl", Option: "Alt", Shift: "Shift", Super: "Win" }
	: {
			Control: "⌃",
			Option: "⌥",
			Shift: "⇧",
			Super: "⌘",
		};

/** e.code → 可读键名（KeyT→T、Digit1→1、Backquote→`，其余原样） */
export function codeLabel(code: string): string {
	if (code.startsWith("Key")) return code.slice(3);
	if (code.startsWith("Digit")) return code.slice(5);
	const special: Record<string, string> = {
		Backquote: "`",
		Space: tCurrent("lib.space"),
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
export function comboFrom(e: KeyboardEvent): string | null {
	if (/^(Control|Shift|Alt|Meta)(Left|Right)?$/.test(e.code)) return null;
	const mods: string[] = [];
	// 顺序＝macOS 显示惯例 ⌃⌥⇧⌘
	if (e.ctrlKey) mods.push("Control");
	if (e.altKey) mods.push("Option");
	if (e.shiftKey) mods.push("Shift");
	if (e.metaKey) mods.push("Super");
	return [...mods, e.code].join("+");
}

/** 组合是否可用：至少一个修饰键（或 F1-F12 功能键可裸用） */
export function comboValid(e: KeyboardEvent): boolean {
	const hasMod = e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;
	return hasMod || /^F\d{1,2}$/.test(e.code);
}
