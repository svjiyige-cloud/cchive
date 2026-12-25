/**
 * Android 应用内更新（2026-10-13 自 unified-collector web/src/lib/updater.ts
 * 移植的移动端链路）：官方 updater 插件不支持 android，自制三段——
 * ① Rust http_json 拉同一 manifest（顶层 android.url 键；不能放
 *   platforms.android：tauri updater 对 platforms 严格反序列化，条目缺
 *   signature 会让全部桌面端检查即炸，serde 只容忍未知顶层字段）
 * ② 与 __APP_VERSION__（vite define，tauri.conf.json 单一来源）semver 比对
 * ③ 下载 APK：Rust download_to_cache 流式直写 cacheDir（不经 WebView 内存，
 *   Channel 进度）→ write_cache_flag 写 install-apk.flag → Kotlin 1s 轮询
 *   FileProvider + ACTION_VIEW 唤系统安装器（用户确认一下即完成升级）。
 * 检出即后台预下载（点「立即更新」秒开安装器），下载 promise 单飞
 * （并发点击/预下载共享同一次传输），换版本作废重来。移动端请求全过
 * 国内中转（lib/relay.ts——CF 可达性差，免梯刚需）。
 */
import { relayUrl } from "@/lib/relay";
import { tCurrent } from "@/i18n";

const MANIFEST_URL = "https://cchive.instantdb.pro/updates/latest.json";

export interface MobileUpdate {
	version: string;
	notes?: string;
	apkUrl: string;
}

let upd: MobileUpdate | null = null;
let apkPromise: Promise<string> | null = null;
/** 当前版本的包是否已落地（「已就绪」感知——预下载完成点更新即秒开安装器） */
let apkReady = false;

export const mobileUpdateInfo = () => upd;
export const mobileUpdateReady = () => apkReady;

/** 「有无新版」状态订阅：checkMobileUpdate 结论变化时广播（首页自动弹窗、
 *  设置红点/横幅的数据源——collector 同款两级提醒的本地版） */
type UpdListener = (u: MobileUpdate | null) => void;
const updListeners = new Set<UpdListener>();
export function onMobileUpdate(cb: UpdListener): () => void {
	updListeners.add(cb);
	cb(upd); // 订阅即回放当前值
	return () => updListeners.delete(cb);
}
function publishUpd() {
	for (const cb of [...updListeners]) cb(upd);
}

/** 进度订阅（loaded/total 字节；total 未知时 0）。订阅即回放最近值；
 * 下载完成/未开始回放 null */
export interface ApkProgressState {
	loaded: number;
	total: number;
}
let lastProgress: ApkProgressState | null = null;
const listeners = new Set<(p: ApkProgressState | null) => void>();
export function onApkProgress(cb: (p: ApkProgressState | null) => void): () => void {
	listeners.add(cb);
	cb(lastProgress);
	return () => listeners.delete(cb);
}
function publish(p: ApkProgressState | null) {
	lastProgress = p;
	for (const cb of [...listeners]) cb(p);
}

/** semver 简单比较（0.1.x 量级足够） */
function newerThan(a: string, b: string): boolean {
	const [a1, a2, a3] = a.split(".").map(Number);
	const [b1, b2, b3] = b.split(".").map(Number);
	return a1 > b1 || (a1 === b1 && a2 > b2) || (a1 === b1 && a2 === b2 && a3 > b3);
}

/** 检查更新：发现新版即后台预下载。返回是否有新版（错误上抛）。 */
export async function checkMobileUpdate(): Promise<boolean> {
	// 时间戳 query 打散任何按 URL 键的缓存层；请求走 Rust http_json——
	// WebView 的 JS fetch 受 CORS（跨域无 ACAO 即拒）与后台冻结双重限制
	const { invoke } = await import("@tauri-apps/api/core");
	const m = await invoke<{
		version: string;
		notes?: string;
		android?: { url?: string };
	}>("http_json", {
		method: "GET",
		url: relayUrl(`${MANIFEST_URL}?t=${Date.now()}`),
	});
	const apkUrl = m.android?.url;
	if (!apkUrl) throw new Error(tCurrent("lib.noAndroidAsset"));
	const next = newerThan(m.version, __APP_VERSION__)
		? { version: m.version, notes: m.notes, apkUrl }
		: null;
	// 换版本才废弃在飞/已就绪的旧包下载；同版本重复检查不动（文件级幂等
	// 由 download_to_cache 保证）
	if (next?.version !== upd?.version) {
		upd = next;
		apkPromise = null;
		apkReady = false;
	} else upd = next;
	publishUpd();
	if (upd)
		void ensureApkOnce().catch(() => {
			/* 预下载失败不阻塞——点更新时会再试 */
		});
	return upd !== null;
}

function ensureApkOnce(): Promise<string> {
	if (!apkPromise) {
		apkReady = false;
		apkPromise = downloadApk()
			.then((apk) => {
				apkReady = true;
				// 下载完成清进度（按钮卡死根因：停在最后一帧进度时 UI 的
				// downloading 判定永真，「已就绪」与「下载中…」同屏并存，
				// 按钮永禁——2026-10-14 真机反馈）
				publish(null);
				return apk;
			})
			.catch((e) => {
				apkPromise = null; // 失败清引用允许重试
				apkReady = false;
				publish(null);
				throw e;
			});
	}
	return apkPromise;
}

async function downloadApk(): Promise<string> {
	if (!upd) throw new Error(tCurrent("lib.noUpdate"));
	const { invoke, Channel } = await import("@tauri-apps/api/core");
	const onProgress = new Channel<{ loaded: number; total: number }>();
	onProgress.onmessage = (p) => publish(p);
	return invoke<string>("download_to_cache", {
		url: relayUrl(upd.apkUrl),
		filename: `cchive-update-${upd.version}.apk`,
		onProgress,
	});
}

/** 立即更新：下载（单飞复用预下载）→ 写 flag 唤系统安装器。
 * resolve 语义 = 「已请求安装器」：Android 不自动重启，安装确认在系统层
 * （未授权「安装未知应用」时 Kotlin 侧跳设置引导，回来重点更新） */
export async function installMobileUpdate(): Promise<void> {
	const apk = await ensureApkOnce();
	publish(null);
	const { invoke } = await import("@tauri-apps/api/core");
	await invoke("write_cache_flag", { name: "install-apk.flag", content: apk });
}
