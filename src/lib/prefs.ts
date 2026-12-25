/**
 * 纯前端本地偏好（localStorage 真值 + window 事件广播变更）：
 * 与 Rust 侧开关无关的 UI 偏好走这里，改完即时生效，不用重开窗口。
 */

const EVT = "cchive-prefs-changed";

/** 折叠摘要里列出非 Bash 工具明细（默认开：显式存 "0" 才关） */
export const prefToolSummary = () => localStorage.getItem("cchive-tool-summary") !== "0";

export function setPrefToolSummary(on: boolean) {
	localStorage.setItem("cchive-tool-summary", on ? "1" : "0");
	window.dispatchEvent(new Event(EVT));
}

/** 订阅偏好变化（组件 useEffect 里挂，返回清理函数） */
export function onPrefsChanged(cb: () => void) {
	window.addEventListener(EVT, cb);
	return () => window.removeEventListener(EVT, cb);
}
