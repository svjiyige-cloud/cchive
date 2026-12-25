/**
 * CCHive 应用内置 localhost HTTP 通道（活跃层）。
 *
 * 端口写在 ~/.cache/cchive/port（生产实例）／port-dev（tauri dev 实例）——
 * 两实例并存互不劫持。UI 与 MCP 共用同一套 Rust 逻辑与进程状态：MCP 发
 * 消息，UI 实时同步。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 读端口文件；CCHIVE_PORT_FILE=port-dev 时连 dev 实例。 */
export function port(name = process.env.CCHIVE_PORT_FILE || "port"): number {
	const f = join(homedir(), ".cache", "cchive", name);
	if (!existsSync(f))
		throw new Error(
			`CCHive 未运行（找不到 ~/.cache/cchive/${name}）。先打开 CCHive 应用`,
		);
	return Number(readFileSync(f, "utf8").trim());
}

/** 调 CCHive 后端 op；后端返回 {ok, data|error}。 */
export async function api(
	op: string,
	args: Record<string, unknown> = {},
): Promise<any> {
	return callPort(port(), op, args, 0);
}

/** 直连 tauri dev 实例（port-dev）；语义与 api 一致。 */
export async function apiDev(
	op: string,
	args: Record<string, unknown> = {},
): Promise<any> {
	return callPort(port("port-dev"), op, args, 10_000);
}

async function callPort(
	p: number,
	op: string,
	args: Record<string, unknown>,
	timeoutMs: number,
): Promise<any> {
	const r = await fetch(`http://127.0.0.1:${p}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op, args }),
		signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
	});
	if (!r.ok) throw new Error(`CCHive HTTP ${r.status}（实例起着吗？）`);
	const j = (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as {
		ok?: boolean;
		data?: unknown;
		error?: string;
	};
	if (!j.ok) throw new Error(j.error || `op ${op} failed`);
	return j.data;
}
