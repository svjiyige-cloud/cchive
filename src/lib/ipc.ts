/**
 * IPC 适配层：桌面＝Tauri invoke/listen，手机＝远程 HTTP op＋SSE 事件桥。
 * 业务代码只 import { call, sub, ipcMode }，不感知后端差异——远程模式下
 * op 语义与桌面 command 一一对应（映射表在下方），事件名与桌面完全同构
 * （Mac 侧 http_remote.rs 的 SSE 桥原样转发 Tauri 事件）。
 */
import { invoke as tInvoke } from "@tauri-apps/api/core";
import { listen as tListen } from "@tauri-apps/api/event";
import { tCurrent } from "@/i18n";
import { cacheKey, readCached, writeCached } from "@/lib/remote-cache";
import { consumePairFlag, installPairHook } from "@/lib/pair";

export type IpcMode = "local" | "remote";

/** 远程连接配置（localStorage；host 为 Mac 局域网 IP） */
export interface RemoteConn {
	host: string;
	port: number;
	/** SSE 事件桥独立端口（POST 端口＋１；conn_info op 告知） */
	ssePort: number;
	token: string;
}

const LS_KEY = "cchive-remote";
/** 上次配置（resetRemotePairing 挪进来的旧值）：配对屏预填用，重配不必重抄 token */
const LS_LAST_KEY = "cchive-remote-last";

function parseConn(raw: string | null): RemoteConn | null {
	try {
		const v = JSON.parse(raw ?? "null");
		if (v && typeof v.host === "string" && typeof v.token === "string" && v.token) {
			return {
				host: v.host,
				port: Number(v.port) || 0,
				ssePort: Number(v.ssePort) || 0,
				token: v.token,
			};
		}
	} catch {
		/* 脏数据忽略 */
	}
	return null;
}

export function readRemoteConn(): RemoteConn | null {
	return parseConn(localStorage.getItem(LS_KEY));
}

export function readLastRemoteConn(): RemoteConn | null {
	return parseConn(localStorage.getItem(LS_LAST_KEY));
}

export function saveRemoteConn(c: RemoteConn | null) {
	if (c) localStorage.setItem(LS_KEY, JSON.stringify(c));
	else localStorage.removeItem(LS_KEY);
	// 双写 Rust 侧 cache 文件（同步落盘）：WebView localStorage 的落盘有延迟，
	// saveRemoteConn → 400ms 后 location.reload() 曾把未落盘的配置直接丢掉
	// （2026-10-14 配对实测：配对成功→reload→回到配对屏）。initIpc 从这里兜底恢复
	tInvoke("write_cache_flag", {
		name: "remote-conn.json",
		content: c ? JSON.stringify(c) : "",
	}).catch(() => {});
}

// ---------------- 模式 ----------------

let mode: IpcMode = "local";
let remote: RemoteConn | null = null;
/** 运行时形态：desktop＝本地数据源；mobile＝手机（已配对则 remote 模式）；browser＝纯前端 dev */
let runtime: "desktop" | "mobile" | "browser" = "browser";
/** 连接健康（仅远程模式有意义）：down 时 UI 显示断连横幅 */
/** 连接健康（仅远程模式有意义）：down 时 UI 显示断连横幅 */
type ConnListener = (ok: boolean) => void;
const connListeners = new Set<ConnListener>();
let connOk = true;

/** 模式变化订阅（local↔remote）：resetRemotePairing 等改 mode 的路径广播。
 *  UI 侧配合 useSyncExternalStore——mode 是 render 时直读的裸值，没有这个
 *  订阅时「清配置回配对屏」要等下一个无关 render 才生效（点击无反应、
 *  过一会儿才跳的实测症状，2026-10-14） */
const modeListeners = new Set<() => void>();
export function onModeChange(cb: () => void): () => void {
	modeListeners.add(cb);
	return () => modeListeners.delete(cb);
}

export const ipcMode = (): IpcMode => mode;
export const ipcRuntime = (): typeof runtime => runtime;
/** Tauri 窗口拖拽区属性（仅桌面端）。官方行为：data-tauri-drag-region 只对
 *  直接挂属性的元素生效（文档原文「will only work on the element to which
 *  it is directly applied」），不继承子树——非交互子元素须逐个铺，button 等
 *  可点元素天然不挂；svg 图标内部的 path 才是点击目标、svg 挂属性够不着，
 *  图标配 pointer-events-none 让命中穿透到挂了属性的父元素。属性值任意
 *  （判定只看存在性），这里用空串；非桌面端返回空对象，展开后不渲染任何
 *  属性。用法：{...dragRegionProps()} */
export const dragRegionProps = (): { "data-tauri-drag-region"?: string } =>
	ipcRuntime() === "desktop" ? { "data-tauri-drag-region": "" } : {};
export const remoteConn = (): RemoteConn | null => remote;
export const isConnOk = (): boolean => connOk;
export function onConnChange(cb: ConnListener): () => void {
	connListeners.add(cb);
	return () => connListeners.delete(cb);
}
function setConn(ok: boolean) {
	if (connOk === ok) return;
	connOk = ok;
	connListeners.forEach((cb) => cb(ok));
}

/** 断连横幅的兜底出口：清配置回配对屏（自愈泵 5 分钟内没救回来时的
 *  人工通道）。广播复用 connListeners 触发 App 重渲——render 时 ipcMode
 *  已是 local，条件分支落到配对屏 */
export function resetRemotePairing() {
	// 旧配置挪到 last：配对屏预填靠它，重配对不该逼用户重抄 token/host
	const cur = readRemoteConn();
	if (cur) localStorage.setItem(LS_LAST_KEY, JSON.stringify(cur));
	localStorage.removeItem("cchive-remote");
	remote = null;
	mode = "local";
	es?.close();
	es = null;
	// 移动端 Rust 通道一并断开（SSE 桥停）
	if (runtime === "mobile") tInvoke("remote_clear").catch(() => {});
	// 同步清掉原生看护的连接参数（空内容＝读回 null＝看护空转不响铃）
	tInvoke("write_cache_flag", { name: "link-params.json", content: "" }).catch(() => {});
	connListeners.forEach((cb) => cb(false));
	modeListeners.forEach((cb) => cb());
}

/**
 * 启动初始化（main.tsx 挂 App 前调用）：
 * 平台探针（Rust app_runtime）判定 desktop/mobile；mobile 且已存连接配置
 * → remote 模式并建立 SSE；未配置 → 保持 local（App 显示连接引导屏）。
 */
export async function initIpc(): Promise<IpcMode> {
	try {
		const rt = await tInvoke<string>("app_runtime");
		runtime = rt === "mobile" ? "mobile" : "desktop";
	} catch {
		runtime = "browser"; // 浏览器 dev（无 Tauri）：本地模式照旧
	}
	if (runtime !== "mobile") return (mode = "local");
	// 扫码配对（主渠道）：冷启动先消费 deep link 参数，热启动钩子随时接收
	// （consumePairFlag 命中即 reload，此处按未配对短路）——实现拆在 pair.ts
	if (await consumePairFlag()) return (mode = "local");
	installPairHook();
	let c = readRemoteConn();
	if (!c) {
		// localStorage 落盘丢配置的兜底：Rust cache 文件恢复（配对双写的那份）
		try {
			const raw = await tInvoke<string>("read_cache_flag", { name: "remote-conn.json" });
			const v = raw ? JSON.parse(raw) : null;
			if (v && typeof v.host === "string" && typeof v.token === "string" && v.token) {
				c = {
					host: v.host,
					port: Number(v.port) || 0,
					ssePort: Number(v.ssePort) || 0,
					token: v.token,
				};
				localStorage.setItem(LS_KEY, JSON.stringify(c)); // 回写，下次直读
			}
		} catch {
			/* 兜底失败按未配对处理 */
		}
	}
	if (!c) return (mode = "local"); // 手机未配对：App 显示连接引导屏
	remote = c;
	mode = "remote";
	writeLinkParams(c);
	openSse();
	probeRemote();
	return mode;
}

/**
 * 启动探活：SSE 与首个 op 请求在 Mac 不可达时要挂到各自超时才报断连
 * （EventSource 无超时可控，fetch 8s）——3s 快速判定先把断连横幅立起来，
 * 界面不再「无声空白」。可达即置 ok（401 也是可达，token 错由具体操作报）
 */
function probeRemote() {
	if (runtime === "mobile") {
		// Rust 通道（同 post 的下沉口径），timeout_ms 快速判定
		tInvoke("remote_call", { op: "conn_info", args: {}, timeoutMs: 3000 })
			.then(
				() => setConn(true),
				() => setConn(false),
			);
		return;
	}
	const ctrl = new AbortController();
	const t = setTimeout(() => ctrl.abort(), 3000);
	fetch(`${remoteBase()}/`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${remote!.token}`,
		},
		body: JSON.stringify({ op: "conn_info", args: {} }),
		signal: ctrl.signal,
	})
		.then(
			() => setConn(true),
			() => setConn(false),
		)
		.finally(() => clearTimeout(t));
}

/**
 * 连接参数同步给 Kotlin 断连铃声看护（link-params.json 文件 IPC）。
 * WebView 后台时 JS 冻结，断连铃声必须落原生层：onStop 后 MainActivity
 * 起看护线程按这份参数直接 POST 探活，「连着→断」跳变播系统通知音
 * （WebView 版重做，2026-10-13——原生 Compose 版删档时的实现留档落地）。
 * 直走 tInvoke（本地 Tauri command，不经过远程 op 映射——updaterMobile 同款）。
 */
function writeLinkParams(c: { host: string; port: number; token: string }) {
	tInvoke("write_cache_flag", {
		name: "link-params.json",
		content: JSON.stringify({ host: c.host, port: c.port, token: c.token }),
	}).catch(() => {
		/* 非移动端（desktop/browser）无此 command——静默，看护本就只在 Android 跑 */
	});
	// 提示音选择一并同步（看护断连时按它选内置音源；off＝静音）
	const sound = localStorage.getItem("cchive-link-sound") ?? "soft";
	tInvoke("write_cache_flag", { name: "link-sound.flag", content: sound }).catch(() => {});
}

/** 断连提示音选择（soft/alert/chime/low/off）——存 localStorage 并同步给
 *  Kotlin 看护（设置 UI 调用；看护断连时按 flag 选内置音源） */
export function setLinkSound(name: string) {
	localStorage.setItem("cchive-link-sound", name);
	tInvoke("write_cache_flag", { name: "link-sound.flag", content: name }).catch(() => {});
}

// ---------------- 远程 HTTP ----------------

// 断连本地优先缓存在 remote-cache.ts（标题列表整表替换 + 会话内容 LRU）；
// post 的降级读与成功写都在那边收口

function remoteBase(): string {
	return `http://${remote!.host}${remote!.port ? `:${remote!.port}` : ""}`;
}

async function post<T>(op: string, args: Record<string, unknown>): Promise<T> {
	// 移动端：op 请求全走 Rust remote_call（2026-10-15 下沉——WebView fetch
	// 从 secure context 访问局域网明文 http 被 PNA/mixed-content 拦，真机
	// 实锤「同网络 TCP 通但 fetch 永远失败」）。浏览器远程面板才走 JS fetch
	if (runtime === "mobile") {
		try {
			const data = await tInvoke<T>("remote_call", { op, args });
			setConn(true);
			const ck = cacheKey(op, args);
			if (ck && data !== undefined && data !== null) writeCached(ck, data);
			return data;
		} catch (e) {
			setConn(false);
			// 断连降级：有缓存就吃缓存（断连横幅已在提示真实状态），没有才报错
			const ck = cacheKey(op, args);
			if (ck) {
				const c = readCached<T>(ck);
				if (c !== null) return c;
			}
			throw new Error(tCurrent("lib.connFail", { host: remote!.host, err: String(e) }));
		}
	}
	let r: Response;
	// fetch 超时：Mac 不可达（休眠／断网）但手机 WiFi 还连着时 TCP SYN 无
	// 响应，fetch 要挂到系统超时（数分钟）才 reject——断连横幅与缓存降级
	// 全被拖住（2026-10-14 断网重启空白数分钟实录）。局域网正常 <100ms，
	// 8s 只拦「挂死」不伤慢请求
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 8000);
	try {
		r = await fetch(`${remoteBase()}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${remote!.token}`,
			},
			body: JSON.stringify({ op, args }),
			signal: ctrl.signal,
		});
	} catch (e) {
		setConn(false);
		// 断连降级：有缓存就吃缓存（断连横幅已在提示真实状态），没有才报错
		const ck = cacheKey(op, args);
		if (ck) {
			const c = readCached<T>(ck);
			if (c !== null) return c;
		}
		throw new Error(
			tCurrent("lib.connFail", {
				host: remote!.host,
				err:
					e instanceof DOMException && e.name === "AbortError"
						? tCurrent("lib.reqTimeout")
						: String(e),
			}),
		);
	} finally {
		clearTimeout(timer);
	}
	if (r.status === 401) throw new Error(tCurrent("lib.badToken"));
	const j = (await r.json()) as { ok: boolean; data?: T; error?: string };
	if (!j.ok) throw new Error(j.error ?? "unknown");
	setConn(true);
	const ck = cacheKey(op, args);
	if (ck && j.data !== undefined) writeCached(ck, j.data);
	return j.data as T;
}

/** 端口发现（拆至 remote-discover.ts，2026-10-15——ipc.ts 行数守卫）：
 *  移动端 Rust pair_probe / 浏览器 JS 扫描，调用方从 remote-discover 导入 */

// op 映射表拆至 ipc-ops.ts（本文件聚焦 IPC 通道/调用逻辑）
import { OPS } from "@/lib/ipc-ops";

// 局域网/云端自动发现（autoDiscoverRemote）在 remote-discover.ts——
// 「点重连零输入」的扫描逻辑，依赖下方的 DISCOVER_BASE/tokenKey（导出）



// ---------------- call ----------------

/**
 * 统一调用入口（替代 @tauri-apps/api 的 invoke）。
 * 桌面零开销直通；远程按映射表走 HTTP。未映射的 command 视为桌面专属，
 * 远程下抛错（调用方大多已 catch＋toast）。
 */
export async function call<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
	if (mode === "local") return tInvoke<T>(cmd, args);
	const spec = OPS[cmd];
	if (!spec || spec.op === null) {
		if (spec?.silent) return undefined as T;
		if (spec?.ret) return spec.ret(null) as T;
		throw new Error(tCurrent("lib.unsupported", { cmd }));
	}
	const a = spec.args ? spec.args(args ?? {}) : (args ?? {});
	const op = a.execution && (spec.op === "start" || spec.op === "dispatch_task") ? spec.op + "_configured" : spec.op;
	const d = await post<T>(op, a);
	return (spec.ret ? spec.ret(d) : d) as T;
}

// ---------------- SSE 事件桥 ----------------

let es: EventSource | null = null;
// 移动端 SSE 经 Rust 桥转发：remote-sse {name,data} 按事件名分发到 sub 的 handler
const sseHandlers = new Map<string, Set<(payload: unknown) => void>>();
let sseBridgeOn = false;

function openSse() {
	if (!remote) return;
	if (runtime === "mobile") {
		// SSE 下沉 Rust remote_set（长连接/重连/帧解析全在 Rust 侧）：
		// 事件经 emit("remote-sse") 转发，连接状态 emit("remote-conn-state")
		if (es) es = null;
		if (!sseBridgeOn) {
			sseBridgeOn = true;
			tListen<{ name: string; data: unknown }>("remote-sse", (e) => {
				const set = sseHandlers.get(e.payload.name);
				if (set) for (const h of set) h(e.payload.data);
			});
			tListen<{ ok: boolean }>("remote-conn-state", (e) => {
				if (e.payload.ok) {
					setConn(true);
					return;
				}
				setConn(false);
				// Rust 侧只按旧地址重连——Mac 换网络 IP 变了要自愈泵换地址
				scheduleRecover();
			});
		}
		tInvoke("remote_set", {
			host: remote.host,
			port: remote.port,
			ssePort: remote.ssePort || remote.port + 1,
			token: remote.token,
		}).catch(() => {});
		return;
	}
	if (es) return;
	// 事件桥独立端口：POST 通道（tiny_http）的写出被缓冲，长连接走专用 listener
	const sse = `http://${remote.host}:${remote.ssePort || remote.port + 1}`;
	es = new EventSource(`${sse}/events?token=${encodeURIComponent(remote.token)}`);
	es.onopen = () => setConn(true);
	es.onerror = () => {
		setConn(false);
		// EventSource 内建重连只认旧地址——Mac 换网络 IP 变了永远连不上。
		// 启动自愈泵：稍等（给内建重试留窗口）→ 查云端发现端点拿新地址
		scheduleRecover();
	};
}

// ---------------- 断连自愈（云端发现） ----------------
// Mac 端 announce 心跳（startAnnounceLoop）把最新地址写到发现端点；
// 手机断连时按 token 哈希查询，地址变了就换配置重建 SSE——换网/DHCP
// 重分配自愈，不用手动重新配对
export const DISCOVER_BASE = "https://cchive.instantdb.pro";
// 移动端发现端点走国内中转（CF 可达性差；announce 是桌面端直连——relayUrl
// 对非移动端原样返回，统一过它）
import { relayUrl } from "@/lib/relay";
export async function tokenKey(token: string): Promise<string> {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
let recoverTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRecover() {
	if (recoverTimer !== null) return;
	recoverTimer = setTimeout(async () => {
		recoverTimer = null;
		if (connOk || !remote) return; // 已恢复
		try {
			const key = await tokenKey(remote.token);
			// Tauri 形态（desktop/mobile）出网走 Rust http_json——JS fetch 受
			// CORS（跨域无 ACAO 即拒）与后台冻结双重限制；纯浏览器 dev/远程
			// 面板才用 JS fetch（Worker 已补 CORS 头兜底）
			const d = await (
				runtime === "browser"
					? fetch(relayUrl(`${DISCOVER_BASE}/discover/${key}`), { cache: "no-store" }).then(
							(r) => r.json() as Promise<{ host: string; port: number; ssePort: number; at: number }>,
						)
					: tInvoke<{ host: string; port: number; ssePort: number; at: number }>("http_json", {
							method: "GET",
							url: relayUrl(`${DISCOVER_BASE}/discover/${key}`),
						})
			);
			// 过期防护（TTL 600s 内但超 5 分钟没心跳的保守跳过）与
			// 「地址没变」（桌面没开/服务没起）都继续等下一拍
			if (Date.now() - d.at < 5 * 60_000 && (d.host !== remote!.host || d.port !== remote!.port)) {
				remote = { ...remote!, host: d.host, port: d.port, ssePort: d.ssePort };
				localStorage.setItem("cchive-remote", JSON.stringify(remote));
				writeLinkParams(remote);
				es?.close();
				es = null;
				openSse();
				return;
			}
	} catch {
		/* 无外网/端点不可达——继续等（EventSource 内建重试仍在跑） */
	}
	scheduleRecover();
}, 6000);
}

/** Mac 桌面端：announce 心跳（60s）把当前局域网地址写到发现端点。
 *  remote 访问关闭/未配置时静默空转。放 ipc 层供 main.tsx 启动时调 */
export function startAnnounceLoop() {
	if (runtime !== "desktop") return;
	const tick = async () => {
		try {
			// 隐藏窗不发心跳（远程未开时本来就白 invoke，开着也没手机盯着
			// 后台；恢复可见 ≤60s 内补上，发现端点 TTL 600s 足够接住）
			if (document.hidden) return;
			const st = await tInvoke<{ enabled: boolean; token: string; port: number; lanIp: string }>(
				"remote_access_status",
			);
			if (!st?.enabled || !st.token || !st.lanIp) return;
			const key = await tokenKey(st.token);
			// 走 Rust http_json：WKWebView 的 JS fetch PUT+JSON 触发 CORS
			// preflight，Worker 无 OPTIONS 处理——announce 曾因此从未上报成功
			await tInvoke("http_json", {
				method: "PUT",
				url: `${DISCOVER_BASE}/announce/${key}`,
				body: JSON.stringify({ host: st.lanIp, port: st.port }),
			});
		} catch {
			/* 上报失败静默——下一拍再试 */
		}
	};
	void tick();
	setInterval(tick, 60_000);
}

/**
 * 统一事件订阅（替代 @tauri-apps/api 的 listen）。
 * 远程模式·移动端：Rust SSE 桥（openSse mobile 分支）转发的 remote-sse 按
 * 名分发；·浏览器面板：共享 EventSource addEventListener。data 即 Mac 侧
 * emit 的 payload JSON，解析后与桌面同构。
 */
export async function sub<T = unknown>(
	name: string,
	handler: (payload: T) => void,
): Promise<() => void> {
	if (mode === "local") {
		const un = await tListen<T>(name, (e) => handler(e.payload));
		return un;
	}
	if (runtime === "mobile") {
		let set = sseHandlers.get(name);
		if (!set) {
			set = new Set();
			sseHandlers.set(name, set);
		}
		set.add(handler as (payload: unknown) => void);
		return () => {
			set!.delete(handler as (payload: unknown) => void);
		};
	}
	const wrapped = (ev: MessageEvent) => {
		try {
			handler(JSON.parse(ev.data as string) as T);
		} catch {
			/* 坏帧丢弃 */
		}
	};
	// SSE 建立前注册（es 为 null）的场景由 onopen 后重放兜不住——openSse 在
	// initIpc 已先于一切 sub 调用，此处 es 必已存在
	es?.addEventListener(name, wrapped as EventListener);
	return () => es?.removeEventListener(name, wrapped as EventListener);
}
