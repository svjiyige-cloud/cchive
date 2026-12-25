/**
 * 扫码配对（主渠道，2026-10-15）：Mac 设置→远程访问展示二维码，内容
 * cchive://pair?h=..&p=..&s=..&t=..——手机系统相机扫码唤起 app，MainActivity
 * 解析后写 pair-params.json（冷启动兜底：页面 JS 未就绪）并
 * evaluateJavascript 推 __pairDeepLink（热启动即时）。本模块是前端消费侧。
 */

import { invoke as tInvoke } from "@tauri-apps/api/core";
import { saveRemoteConn } from "@/lib/ipc";

export interface PairParams {
	h?: string;
	p?: number;
	s?: number;
	t?: string;
}

/** 采用一份配对参数：落配置（双写 Rust cache）→ 清消费标记 → reload 进主界面。
 *  覆盖旧配置不做确认——重新扫码＝重新配对（token 可能重置过） */
export function consumePair(v: PairParams): boolean {
	if (!v?.h || !v?.t) return false;
	saveRemoteConn({ host: v.h, port: Number(v.p) || 17883, ssePort: Number(v.s) || 0, token: v.t });
	// 消费即清（防 reload 循环重配对）
	tInvoke("write_cache_flag", { name: "pair-params.json", content: "" }).catch(() => {});
	setTimeout(() => location.reload(), 300);
	return true;
}

/** 冷启动兜底：读未消费的 pair-params.json（Kotlin deep link 写入）。
 *  有则采用并 reload，返回 true（调用方按「reload 在途」短路启动流程） */
export async function consumePairFlag(): Promise<boolean> {
	try {
		const raw = await tInvoke<string>("read_cache_flag", { name: "pair-params.json" });
		if (raw) return consumePair(JSON.parse(raw) as PairParams);
	} catch {
		/* flag 读取失败按无扫码处理 */
	}
	return false;
}

/** 热启动推送钩子：MainActivity evaluateJavascript 直调（app 已在跑时扫的码） */
export function installPairHook() {
	(window as unknown as { __pairDeepLink?: (v: PairParams) => void }).__pairDeepLink = (v) => {
		void consumePair(v);
	};
}

/** Android 原生扫码桥（MainActivity 注入的 CCHiveNative，仅移动端 WebView
 *  存在；桌面 WKWebView 上 undefined → 按钮自动隐藏） */
interface NativeBridge {
	scanQR(): void;
}

export function hasNativeScan(): boolean {
	return (
		typeof window !== "undefined" &&
		!!(window as unknown as { CCHiveNative?: NativeBridge }).CCHiveNative?.scanQR
	);
}

/** 唤起应用内扫码：配对码经 __pairDeepLink 自动配对，其余内容推 __qrScanResult */
export function nativeScan(): void {
	(window as unknown as { CCHiveNative?: NativeBridge }).CCHiveNative?.scanQR?.();
}
