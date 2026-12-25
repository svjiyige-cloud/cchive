/**
 * 下载落地页基础设施（2026-11-02，#/download）。
 *
 * 落地页 = 站内 hash 路由 `#/download`（无需登录的公开页，features/download/
 * DownloadLanding.tsx；入口分流在 main.tsx，刻意不初始化 IPC／远程连接）。
 * 下载源双 CDN：国内走腾讯云 COS（南京直连快），国外走自建 realtime 文件桶
 *（R2，api.realtimedb.pro/files）——地理判定由 update-worker 的 `/api/geo`
 *（CF request.cf.country）给出，拉不到按浏览器语言兜底（zh 系 → 国内源）。
 *
 * 产物 key 约定（与 scripts/release-update.mjs 同源，改名要两处同步）：
 *   稳定入口：<cdn>/cchive/downloads/latest/<文件名>（每次发版覆盖，永不清）
 *   版本化：  <cdn>/cchive/updates/<版本>/<文件名>（manifest 回落用）
 */

/** 站点公开 URL（update-worker 静态资源 + manifest 路由同域） */
export const SITE_URL = "https://cchive.instantdb.pro";
/** 分享落地页（hash 路由，与桌面主窗 #/term 同款分流） */
export const LANDING_URL = `${SITE_URL}/#/download`;

/** 国内源：腾讯云南京 COS（与 update-worker / release-update.mjs 同桶） */
const COS_BASE = "https://image-bed-1315938829.cos.ap-nanjing.myqcloud.com/cchive";
/** 国际源：自建 realtime 文件桶（服务端按 appId 自动加前缀） */
const R2_BASE = "https://api.realtimedb.pro/files/cchive";

/** 下载源（落地页可手动切换） */
export type DlSource = "cn" | "global";

const BASE: Record<DlSource, string> = { cn: COS_BASE, global: R2_BASE };

/** 稳定入口产物名（与 release-update.mjs 的 stable 上传路径对应） */
export const STABLE_DMG = "CCHive.dmg";
/** macOS updater 产物（DMG 缺失时的回落，也是应用内更新用的包） */
export const STABLE_DARWIN_TGZ = "CCHive.app.tar.gz";
export const STABLE_ANDROID = "CCHive-android.apk";
export const STABLE_WIN = "CCHive-setup.exe";

/** 旧版 Android 固定入口（CLAUDE.md 记录的 COS 直链，保留兼容；只在国内源） */
export const LEGACY_ANDROID_URL = `${COS_BASE}/apk/CCHive-android-latest.apk`;

/** MCP Server 分发入口占位（MCP 分发体系另一会话落地后替换成正式 URL） */
export const MCP_URL = "mcp/";
/** MCP 安装说明占位行（正式命令随分发体系更新） */
export const MCP_INSTALL_HINT = "npx cchive-mcp";

/** 双源稳定下载 URL（cn = 腾讯云 COS，global = R2） */
export function stableUrl(file: string, src: DlSource): string {
	return `${BASE[src]}/downloads/latest/${file}`;
}

/** 版本化产物直链（manifest 同版本回落用，双源同 key 约定） */
export function versionedUrl(file: string, version: string, src: DlSource): string {
	return `${BASE[src]}/updates/${version}/${file}`;
}

/** 探活结果（HEAD）：ok = 有产物；missing = 404；unknown = 请求没成
 *（CORS 不通/离线时 reject——当作可用，点了才知道） */
export type ProbeState = "ok" | "missing" | "unknown";

/** 任意下载 URL 探活（HEAD，失败不抛） */
export async function probeUrl(url: string): Promise<ProbeState> {
	try {
		const r = await fetch(url, { method: "HEAD", cache: "no-store" });
		return r.ok ? "ok" : "missing";
	} catch {
		return "unknown";
	}
}

/** 稳定入口探活（HEAD）：只有 APK 没出 DMG 的版本稳定 dmg 会 404，
 *  落地页据此回落版本化目录／manifest 的 darwin 产物。 */
export async function probeStable(file: string, src: DlSource): Promise<ProbeState> {
	return probeUrl(stableUrl(file, src));
}

/** 地理判定（下载源自动选择）：`/api/geo` 由 update-worker 按 CF
 *  request.cf.country === "CN" 应答；拉不到（dev 无路由／中转路径）按浏览器
 *  语言兜底。 */
export async function detectCn(): Promise<boolean> {
	try {
		const r = await fetch("/api/geo", { cache: "no-store" });
		if (r.ok) return Boolean((await r.json())?.cn);
	} catch {
		// dev 或网关未部署该路由
	}
	return /^zh\b/i.test(navigator.language);
}

/** manifest 形状（同域 /updates/latest.json，与 updater 同源公开可读） */
export type UpdateManifest = {
	version?: string;
	notes?: string;
	notes_en?: string;
	pub_date?: string;
	platforms?: Record<string, { url?: string } | undefined>;
	/** Android 应用内更新条目（release-update.mjs 顶层自定义键） */
	android?: { url?: string };
};

/** 拉最新 manifest（失败静默 null——落地页版本信息是增强不是依赖） */
export async function fetchManifest(): Promise<UpdateManifest | null> {
	try {
		const r = await fetch("/updates/latest.json", { cache: "no-store" });
		if (!r.ok) return null;
		return (await r.json()) as UpdateManifest;
	} catch {
		return null;
	}
}

/** 设备自适应的「重心」：决定主下载卡给谁（2026-11-02 部署矩阵 =
 *  macOS／Windows／Android／Web；iOS 不部署分发，主卡给网页版入口） */
export function detectDevice(): "android" | "ios" | "macos" | "windows" | "other" {
	const ua = navigator.userAgent;
	if (/android/i.test(ua)) return "android";
	// iPad 桌面 UA（Macintosh + 触点）也算 iOS
	if (/iphone|ipod|ipad/i.test(ua)) return "ios";
	if (/macintosh|mac os x/i.test(ua) && navigator.maxTouchPoints < 2) return "macos";
	if (/windows/i.test(ua)) return "windows";
	return "other";
}
