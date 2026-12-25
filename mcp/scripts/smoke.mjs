// 冒烟：起 server 子进程，走一遍 MCP 协议（initialize → tools/list → reload）
// 用法：node scripts/smoke.mjs（先 npm run build）
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dirname, "..", "dist", "index.js");
if (!existsSync(entry)) {
	console.error("缺 dist/index.js——先 npm run build");
	process.exit(1);
}

const p = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const pending = new Map();
let nextId = 1;
p.stdout.on("data", (d) => {
	buf += d;
	let i;
	while ((i = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, i);
		buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			continue;
		}
		if (msg.id && pending.has(msg.id)) {
			pending.get(msg.id)(msg);
			pending.delete(msg.id);
		}
	}
});
const logs = [];
p.stderr.on("data", (d) => {
	logs.push(String(d));
	process.stderr.write(`[mcp] ${d}`);
});

const send = (method, params) =>
	new Promise((resolve, reject) => {
		const id = nextId++;
		pending.set(id, resolve);
		p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		setTimeout(() => {
			if (pending.delete(id)) reject(new Error(`${method} 超时`));
		}, 20_000).unref?.();
	});

const init = await send("initialize", {
	protocolVersion: "2024-11-05",
	capabilities: {},
	clientInfo: { name: "smoke", version: "0" },
});
p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
console.log("server:", init.result.serverInfo.name, init.result.serverInfo.version);

const tools = await send("tools/list", {});
const names = tools.result.tools.map((t) => t.name);
console.log(`tools(${names.length}):`, names.join(", "));
if (!names.includes("reload")) throw new Error("缺 reload 工具");
if (!names.includes("list_sessions")) throw new Error("缺 list_sessions 工具");

// reload 工具面契约：返回文本且不抛 isError
const r = await send("tools/call", { name: "reload", arguments: {} });
const text = r.result?.content?.[0]?.text ?? "";
console.log("reload:", text);
if (r.result?.isError) throw new Error(`reload 失败：${text}`);

// 有运行中的 CCHive 实例才做一次业务调用（无实例时跳过，协议层已验完）
const portFile = join(homedir(), ".cache", "cchive", "port");
if (existsSync(portFile)) {
	const call = await send("tools/call", { name: "list_sessions", arguments: {} });
	const out = call.result?.content?.[0]?.text ?? "";
	console.log("--- list_sessions 输出前 400 字 ---");
	console.log(out.slice(0, 400));
} else {
	console.log("（无运行中的 CCHive 实例，跳过 list_sessions 业务调用）");
}

console.log("SMOKE OK");
p.kill();
process.exit(0);
