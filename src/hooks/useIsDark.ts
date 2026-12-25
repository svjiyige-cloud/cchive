import { useSyncExternalStore } from "react";

/** 当前是否深色主题（documentElement.dark class）：订阅 class 变化，
 * App 层 setTheme 切换即时生效。代码块配色等需要 React 侧跟随主题的
 * 场景用；非 React 场景（xterm 选项等）自行读 classList */
export function useIsDark(): boolean {
	const subscribe = (onStoreChange: () => void) => {
		const obs = new MutationObserver(onStoreChange);
		obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
		return () => obs.disconnect();
	};
	return useSyncExternalStore(
		subscribe,
		() => document.documentElement.classList.contains("dark"),
		() => false,
	);
}
