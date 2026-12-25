/**
 * Mac 自动发现（从 ipc.ts 拆出，2026-10-14）：重连零输入的三级路径——
 * ① 已存 host 直试（IP 未变的最快路径）→ ② 云端发现端点（Mac 60s 心跳，
 * 换 IP 场景）→ ③ 已存网段 /24 扫描（无外网时的局域网兜底）。
 * token 错（401）向上抛明确提示，其余失败降级继续下一级。
 */
import { invoke as tInvoke } from "@tauri-apps/api/core";
import { relayUrl } from "@/lib/relay";
import { tCurrent } from "@/i18n";
import {
	DISCOVER_BASE,
	ipcRuntime,
	readLastRemoteConn,
	readRemoteConn,
	tokenKey,
} from "@/lib/ipc";

/** 端口发现：扫远程端口段（http_remote.rs 17883..17899），返回 POST 与 SSE 端口。
 *  移动端整段下沉 Rust pair_probe（2026-10-15：WebView fetch 访问局域网明文
 *  http 被 PNA/mixed-content 拦——三级发现全灭的根因）；浏览器面板走 JS 版 */
export async function discoverRemotePort(
	host: string,
	token: string,
): Promise<{ port: number; ssePort: number } | null> {
	if (ipcRuntime() === "mobile") {
		return tInvoke<{ port: number; ssePort: number } | null>("pair_probe", { host, token });
	}
	// 扫描端口段本身：host 若已带端口（用户照设置页抄「IP:端口」）须剥离，
	// 否则 URL 拼成「IP:17883:17883」整条非法——fetch 全 TypeError 被当
	// 「连不上」，实际网络根本没问题（2026-10-14 配对实测排查半天的真凶）
	const bare = host.trim().replace(/:\d+$/, "");
	const ports: number[] = [];
	for (let p = 17883; p <= 17892; p++) ports.push(p);
	const results = await Promise.all(
		ports.map(async (p) => {
			try {
				const ctrl = new AbortController();
				const t = setTimeout(() => ctrl.abort(), 1500);
				const r = await fetch(`http://${bare}:${p}/`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
					body: JSON.stringify({ op: "archived_get", args: {} }),
					signal: ctrl.signal,
				});
				clearTimeout(t);
				// 服务在但 token 不对：哨兵 -1——混进「连不上」会让 token 输错
				// 表现为「点了没反应」（2026-10-14 配对实测：翻倍 token 的 401
				// 被当网络问题排查半天，错误可见性是准确性的一部分）
				if (r.status === 401) return -1;
				return r.ok ? p : 0;
			} catch {
				return 0;
			}
		}),
	);
	if (results.includes(-1)) {
		throw new Error(tCurrent("lib.badTokenHint"));
	}
	const port = results.find((p) => p > 0) ?? 0;
	if (!port) return null;
	// SSE 事件桥是独立 listener（tiny_http 的响应写出有缓冲滞留，扛不住长连接）：
	// conn_info 拿实际端口，老版桌面端退回 POST＋１ 约定
	let ssePort = port + 1;
	try {
		const r = await fetch(`http://${bare}:${port}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify({ op: "conn_info", args: {} }),
		});
		const j = (await r.json()) as { ok: boolean; data?: { sse_port?: number } };
		if (j.ok && j.data?.sse_port) ssePort = j.data.sse_port;
	} catch {
		/* 无此 op 的旧桌面端：按约定 */
	}
	return { port, ssePort };
}

/** 单点探测：1＝命中（是 CCHive 且 token 对）；-1＝401（服务在但 token 错）；0＝不通 */
async function probeHost(ip: string, port: number, token: string): Promise<number> {
	const ctrl = new AbortController();
	const t = setTimeout(() => ctrl.abort(), 1500);
	try {
		const r = await fetch(`http://${ip}:${port}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ op: "conn_info", args: {} }),
			signal: ctrl.signal,
		});
		if (r.status === 401) return -1;
		return r.ok ? 1 : 0;
	} catch {
		return 0;
	} finally {
		clearTimeout(t);
	}
}

/** 网段扫描：sampleIp 所在 /24 全部 IP × 候选端口，分波并发（96/波），
 *  命中即返 IP。跨 host 并发不受同 host 6 连接限制，最坏 ~10s 收完 */
async function scanSubnet(token: string, sampleIp: string, ports: number[]): Promise<string | null> {
	const m = sampleIp.match(/^(\d+\.\d+\.\d+)\.\d+$/);
	if (!m) return null;
	const jobs: Array<[string, number]> = [];
	for (let i = 1; i <= 254; i++) for (const p of ports) jobs.push([`${m[1]}.${i}`, p]);
	const WAVE = 96;
	for (let i = 0; i < jobs.length; i += WAVE) {
		const rs = await Promise.all(
			jobs.slice(i, i + WAVE).map(([ip, p]) => probeHost(ip, p, token)),
		);
		const hit = rs.indexOf(1);
		if (hit >= 0) return jobs[i + hit][0];
	}
	return null;
}

export async function autoDiscoverRemote(
	token: string,
): Promise<{ host: string; port: number; ssePort: number } | null> {
	// 移动端三级发现整段下沉 Rust auto_pair（2026-10-15：WebView fetch 访问
	// 局域网明文 http 被 PNA/mixed-content 拦，直试/云端/扫描全灭的根因；
	// Rust 侧 reqwest 无浏览器墙，/24 并发扫描还更快）。浏览器面板走 JS 版
	if (ipcRuntime() === "mobile") {
		return tInvoke<{ host: string; port: number; ssePort: number } | null>("auto_pair", {
			token,
		});
	}
	const saved = readRemoteConn() ?? readLastRemoteConn();
	const tryHost = async (h: string) => {
		try {
			return await discoverRemotePort(h, token);
		} catch (e) {
			if (String(e).includes("token")) throw e; // 401：别当网络失败吞掉
			return null;
		}
	};
	if (saved) {
		const r = await tryHost(saved.host);
		if (r) return { host: saved.host, ...r };
	}
	try {
		const key = await tokenKey(token);
		const d = await (ipcRuntime() === "browser"
			? fetch(relayUrl(`${DISCOVER_BASE}/discover/${key}`), { cache: "no-store" }).then(
					(r) => r.json() as Promise<{ host: string; port: number; ssePort: number; at: number }>,
				)
			: tInvoke<{ host: string; port: number; ssePort: number; at: number }>("http_json", {
					method: "GET",
					url: relayUrl(`${DISCOVER_BASE}/discover/${key}`),
				}));
		if (d?.host && Date.now() - d.at < 10 * 60_000) {
			const r = await tryHost(d.host);
			if (r) return { host: d.host, ...r };
		}
	} catch {
		/* 无外网/端点不可达：继续局域网扫描 */
	}
	if (saved) {
		const ports = [...new Set([17883, saved.port || 17883])];
		const ip = await scanSubnet(token, saved.host, ports);
		if (ip) {
			const r = await tryHost(ip);
			if (r) return { host: ip, ...r };
		}
	}
	return null;
}
