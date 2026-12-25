/**
 * Android 应用内更新的首页自动检查（自 collector use-update-check 移植，
 * 2026-10-14 用户需求「进入首页空闲时检查，有新版直接弹窗」）：
 * 启动 5s 静默检查 + 30min 低频轮询 + 回前台/聚焦/网络恢复复查；
 * 检出新版自动弹一次（按版本 localStorage 去重——「稍后」/关闭不追着弹，
 * 拒绝后设置图标红点常驻提醒）。检查自带 5min 记账限流，事件叠加不打爆。
 * 桌面/远程端 no-op（桌面走 Rust updater，远程面板只读）。
 */
import { useEffect, useState } from "react";
import { ipcRuntime } from "@/lib/ipc";
import { checkMobileUpdate, onMobileUpdate } from "@/lib/updaterMobile";

const NOTIFY_KEY = "cchive-upd-notified";
const THROTTLE_MS = 5 * 60_000;

export function useMobileUpdateCheck(): {
	updOpen: boolean;
	setUpdOpen: (v: boolean) => void;
} {
	const [updOpen, setUpdOpen] = useState(false);

	useEffect(() => {
		if (ipcRuntime() !== "mobile") return;
		// 检查结论广播 → 首次见到该版本即弹一次（去重键按版本，「稍后」
		// 之后不追着弹；此后设置图标红点接管提醒）
		const un = onMobileUpdate((u) => {
			if (u && localStorage.getItem(`${NOTIFY_KEY}:${u.version}`) !== "1") {
				localStorage.setItem(`${NOTIFY_KEY}:${u.version}`, "1");
				setUpdOpen(true);
			}
		});
		let lastCheck = 0;
		const check = (force = false) => {
			if (!force && Date.now() - lastCheck < THROTTLE_MS) return;
			lastCheck = Date.now();
			void checkMobileUpdate().catch(() => {
				/* 静默失败——设置里手动检查会展示错误 */
			});
		};
		const t = setTimeout(() => check(true), 5000); // 启动 5s 静默检查
		const poll = setInterval(() => check(), 30 * 60_000);
		const onVisible = () => {
			if (document.visibilityState === "visible") check();
		};
		const onFocus = () => check();
		const onOnline = () => check();
		document.addEventListener("visibilitychange", onVisible);
		window.addEventListener("focus", onFocus);
		window.addEventListener("online", onOnline);
		return () => {
			un();
			clearTimeout(t);
			clearInterval(poll);
			document.removeEventListener("visibilitychange", onVisible);
			window.removeEventListener("focus", onFocus);
			window.removeEventListener("online", onOnline);
		};
	}, []);

	return { updOpen, setUpdOpen };
}
