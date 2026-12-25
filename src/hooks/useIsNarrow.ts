import { useEffect, useState } from "react";

/**
 * 窄屏探测（≤768px）：移动端单栏导航的依据。
 * 桌面浏览器窗口缩到阈值内同样生效（响应式而非仅按平台）。
 */
export function useIsNarrow(): boolean {
	const [narrow, setNarrow] = useState(
		() => typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches,
	);
	useEffect(() => {
		const mq = window.matchMedia("(max-width: 768px)");
		const on = () => setNarrow(mq.matches);
		mq.addEventListener("change", on);
		return () => mq.removeEventListener("change", on);
	}, []);
	return narrow;
}
