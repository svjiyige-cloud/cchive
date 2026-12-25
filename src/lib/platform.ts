/**
 * 平台判定（2026-11-02 Windows 端适配，配方照搬 unified-collector 的
 * web/src/lib/platform.ts）：
 * - isWindows：Windows 桌面（WebView2 的 UA 含 "Windows"；Windows 浏览器
 *   访问远程态同样命中——文案用途无碍，正好显示 Ctrl+）
 * - isMacDesktop：macOS 专属 UI（Dock 设置、⌘/⌥ 符号）的 gate。**正向
 *   匹配** mac UA——不能用 !isWindows（Linux 桌面会误判成 mac）
 * - modPrefix：文案里 ⌘N / Ctrl+N 的前缀。i18n 值统一写 {mod} 占位，
 *   调用点传本常量，勿再硬编码 ⌘
 */
export const isAndroid = /android/i.test(navigator.userAgent);

export const isWindows = /windows/i.test(navigator.userAgent);

export const isMacDesktop =
	!isAndroid && /macintosh|mac os x/i.test(navigator.userAgent);

export const modPrefix = isWindows ? "Ctrl+" : "⌘";
