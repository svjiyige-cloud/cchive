/**
 * 国内中转（2026-10-13，自 unified-collector web/src/lib/relay.ts 精简）：
 * 阿里云上海 ECS 以 IP 反代 Cloudflare——移动端网络对 CF 域可达性差，
 * 出网点（更新 manifest/APK 下载/announce 发现）统一改写走中转免梯。
 *
 * cchive 口径（比 collector 简）：移动端恒走中转（移动场景＝免梯恒优，
 * collector 浮层同款定调）、桌面恒直连（家庭/办公网可达 CF）——无设置
 * 开关、无自动切换（「设置即端点」的极简版：运行形态即端点）。
 * 中转形态：443 路径分流（/cchive/ → cchive.instantdb.pro，独立 upstream
 * 池 + proxy_ssl_name，与 api 池的 keepalive 连接不交叉无 421）。
 *
 * UA 自判移动端（不 import ipc——relayUrl 的消费方含 ipc.ts，会循环依赖；
 * Android WebView UA 必含 "Android"，桌面 WKWebView 不含，判定可靠）。
 */
const MOBILE =
	typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);

const RELAY_BASE = "https://cchive-relay.example.invalid/cchive";
const DIRECT_ORIGIN = "https://cchive.instantdb.pro";

/** CF 域 URL → 中转 URL（非本域/桌面端原样返回） */
export function relayUrl(url: string): string {
	if (!MOBILE) return url;
	if (url.startsWith(DIRECT_ORIGIN + "/"))
		return RELAY_BASE + url.slice(DIRECT_ORIGIN.length);
	return url;
}
