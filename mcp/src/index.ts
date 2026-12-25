#!/usr/bin/env node
/**
 * cchive-mcp 稳定层（对齐 unified-collector 的热加载 + 自更新架构）。
 *
 * 两层边界：
 *   稳定层（本文件，动它需新会话）：server 创建 / stdio / ctx / reload 本体 /
 *     自更新指针启动加载
 *   活跃层（src/loader.ts 及其整棵依赖树 = 全部业务代码）：reload 整体热替换
 *
 * **本文件不得静态 import 任何业务模块**（http/tools/updater）——静态依赖会
 * 把业务模块以 dist/ 路径载入 cache，热图刷新就失效了。稳定层类型引用走
 * import type（编译后擦除，无运行时边）。
 *
 * 通道：CCHive 应用内置 localhost HTTP（端口写在 ~/.cache/cchive/port；
 * tauri dev 实例写 port-dev，两实例并存互不劫持）。
 *
 * 自更新（2026-11-02）：发布侧推 CF Worker manifest + COS 自包含 tarball；
 * 活跃层 updater 检查到新版 → 下载解压 → 写 ~/.cache/cchive/mcp-update.json
 * → ctx.applyUpdate 整图热替换。下次冷启动本文件优先加载指针指向的新版
 * 版本目录。
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolCtx } from "./types.js"; // type-only：编译后擦除

const DIST = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(DIST);
const SRC = path.join(ROOT, "src");
const HOT_ROOT = path.join(DIST, "hot");
const TSC = path.join(ROOT, "node_modules", ".bin", "tsc");
const LOCAL_LOADER = path.join(DIST, "loader.js");

/** 本包版本（自更新比较基线；npm 包与仓库形态 ROOT 下都有 package.json）。 */
const PKG_VERSION = (() => {
	try {
		return (
			(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
				version?: string;
			}).version ?? "0.0.0"
		);
	} catch {
		return "0.0.0";
	}
})();

const server = new McpServer({ name: "cchive", version: PKG_VERSION });

// ─── ctx：活跃层拿到的注册器（句柄追踪，reload 才能先卸旧集再挂新集）───

const registeredTools = new Map<string, { remove(): void }>();

const ctx: ToolCtx = {
	tool: (name, desc, schema, cb) => {
		const t = server.tool(name, desc, schema as never, cb as never);
		registeredTools.set(name, t);
		return t;
	},
	pkg: { root: ROOT, version: PKG_VERSION },
	applyUpdate: async (dir) =>
		loadTools(pathToFileURL(path.join(dir, "dist", "loader.js")).href + bust()),
};

// ─── 热加载本体 ───

function bust(): string {
	return `?t=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 编译 src → outDir（tsc 退出码非 0 即失败，半成品目录清掉防堆积）。 */
function compile(outDir: string): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(
			TSC,
			["-p", path.join(ROOT, "tsconfig.json"), "--outDir", outDir],
			{ cwd: ROOT, timeout: 120_000 },
			(e, out, stderr) => {
				if (e) {
					void rm(outDir, { recursive: true, force: true }).catch(() => {});
					const diag = `${out}${stderr}`.trim().slice(0, 2500);
					reject(new Error(`tsc 编译失败:\n${diag || e.message}`));
				} else resolve();
			},
		);
	});
}

/** 当前活跃层入口（reload 无 tsc 时回落到它）。 */
let activeLoader = LOCAL_LOADER;

/**
 * 加载活跃层：先 import + 形状校验（失败不碰现有工具集），再原子替换 +
 * 广播 tools/list_changed。
 */
async function loadTools(entryUrl: string): Promise<number> {
	const mod = (await import(entryUrl)) as { register?: unknown };
	if (typeof mod.register !== "function")
		throw new Error("loader 缺 register(server, ctx) 导出——约定见 src/loader.ts 文件头");
	for (const t of registeredTools.values()) {
		try {
			t.remove();
		} catch {
			/* 未注册过则忽略 */
		}
	}
	registeredTools.clear();
	(mod.register as (s: unknown, c: ToolCtx) => void)(server, ctx);
	server.sendToolListChanged();
	// 记裸路径（URL 带 cache-bust query，fileURLToPath 不接受 query）
	activeLoader = entryUrl.startsWith("file:") ? fileURLToPath(entryUrl.split("?")[0]) : entryUrl;
	return registeredTools.size;
}

/** reload 主路径：编译到时间戳目录（全新 URL 前缀 = 整图新实例）并加载。 */
async function hotReload(): Promise<number> {
	const dir = path.join(HOT_ROOT, String(Date.now()));
	await compile(dir);
	const n = await loadTools(pathToFileURL(path.join(dir, "loader.js")).href + bust());
	void readdir(HOT_ROOT)
		.then((ds) =>
			Promise.allSettled(
				ds
					.filter((d) => path.join(HOT_ROOT, d) !== dir)
					.map((d) => rm(path.join(HOT_ROOT, d), { recursive: true, force: true })),
			),
		)
		.catch(() => {});
	return n;
}

/** src 最新 mtime（冷启动 stale 检测：改了代码没 build，自动编译不跑旧产物）。 */
async function newestMtime(dir: string): Promise<number> {
	let newest = 0;
	for (const e of await readdir(dir, { withFileTypes: true })) {
		const m = e.isDirectory()
			? await newestMtime(path.join(dir, e.name))
			: (await stat(path.join(dir, e.name))).mtimeMs;
		if (m > newest) newest = m;
	}
	return newest;
}

/**
 * 自更新指针：读 ~/.cache/cchive/mcp-update.json，版本严格大于本包且
 * dist/loader.js 存在 → 返回该 loader 路径（启动优先加载新版活跃层）。
 * 稳定层不能 import 活跃层的 newerVersion——内联简化比较，与 src/updater.ts
 * 同口径。
 */
function selfUpdateLoader(pkgVersion: string): string | null {
	let st: { version?: string; dir?: string };
	try {
		st = JSON.parse(
			readFileSync(
				path.join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".cache", "cchive", "mcp-update.json"),
				"utf8",
			),
		) as { version?: string; dir?: string };
	} catch {
		return null;
	}
	if (typeof st.version !== "string" || typeof st.dir !== "string") return null;
	const gt = (a: string, b: string): boolean | null => {
		const pa = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(a.trim());
		const pb = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(b.trim());
		if (!pa || !pb) return null;
		for (let i = 1; i <= 3; i++) {
			if (+pa[i] !== +pb[i]) return +pa[i] > +pb[i];
		}
		if (pa[4] === undefined && pb[4] === undefined) return false;
		if (pa[4] === undefined) return true; // 正式版 > 同号 prerelease
		if (pb[4] === undefined) return false;
		return pa[4] > pb[4]; // pre 字典序近似（同家族内足够）
	};
	if (!gt(st.version, pkgVersion)) return null;
	const loader = path.join(st.dir, "dist", "loader.js");
	return existsSync(loader) ? loader : null;
}

// ─── reload 本体（常驻稳定层，永不被热替换掉）───

server.tool(
	"reload",
	"热加载 cchive MCP——用户自研，源码在仓库 mcp/src：使用中发现工具不顺手/缺能力，直接改源码再调本工具，**同会话立即生效**（无需重启会话/MCP）。活跃层 = src/loader.ts 入口的整棵依赖树（tools/http/updater），约定：loader.ts 导出 register(server, ctx)，工具一律经 ctx.tool 注册（句柄追踪，热替换先卸旧集）。仓库形态（有 tsc）会编译到 dist/hot/<时间戳>/ 整图热替换；npm 包/自更新形态无 tsc 时回落 dist 产物重载。加载失败保留旧工具集并返回错误详情。稳定层 = src/index.ts（server/stdio/reload/自更新指针），动它需新会话",
	{},
	async () => {
		try {
			if (existsSync(TSC)) {
				const n = await hotReload();
				return {
					content: [{ type: "text", text: `已重载：${n} 个工具（整图热替换，工具面已更新）` }],
				};
			}
			// npm 包/自更新形态：没有 tsc，重载当前活跃层产物（cache-bust）
			const n = await loadTools(pathToFileURL(activeLoader).href + bust());
			return {
				content: [
					{
						type: "text",
						text: `已重载：${n} 个工具（当前为包安装形态，无 tsc，重载的是 dist 产物；改 src 需在仓库 npm run build 后发版）`,
					},
				],
			};
		} catch (e) {
			return {
				content: [
					{
						type: "text",
						text: `重载失败（旧工具集保留）: ${e instanceof Error ? e.message : e}\n修复源码后再次 reload`,
					},
				],
				isError: true,
			};
		}
	},
);

// ─── 启动 ───

try {
	// 自更新指针优先：updater 装好的新版版本目录 dist 预编译——npm 包稳定层
	// 还旧着时，活跃层先吃新版（semver 严格更大才用，防降级/坏指针）。
	const updLoader = selfUpdateLoader(PKG_VERSION);
	if (updLoader) {
		await loadTools(pathToFileURL(updLoader).href + bust());
		process.stderr.write(`cchive-mcp 自更新生效：加载 ${updLoader}\n`);
	} else {
		// 仓库形态（有 tsc 且有 src）：src 比 dist 新则自动编译，消除「忘了 build」
		let srcMtime = 0;
		try {
			srcMtime = existsSync(TSC) ? await newestMtime(SRC) : 0;
		} catch {
			srcMtime = 0;
		}
		const distFresh =
			existsSync(LOCAL_LOADER) && (srcMtime === 0 || (await stat(LOCAL_LOADER)).mtimeMs + 1_000 >= srcMtime);
		if (distFresh) {
			await loadTools(pathToFileURL(LOCAL_LOADER).href + bust());
		} else if (existsSync(TSC)) {
			await hotReload();
		} else {
			throw new Error("dist/loader.js 不存在（包产物缺失；仓库形态请先 npm run build）");
		}
	}
	process.stderr.write(`cchive-mcp ready（${registeredTools.size} 工具，v${PKG_VERSION}）\n`);
} catch (e) {
	process.stderr.write(
		`cchive-mcp 工具加载失败（仅 reload 可用）: ${e instanceof Error ? e.message : e}\n`,
	);
}

const transport = new StdioServerTransport();
await server.connect(transport);

// ─── 会话结束 ───
// 当前无持有资源；活跃层未来注册 shutdown 钩子时在此调用。stdio 关闭即退。
let exiting = false;
const gracefulExit = () => {
	if (exiting) return;
	exiting = true;
	const exit = () => process.exit(0);
	const hard = setTimeout(exit, 5_000);
	Promise.resolve(ctx.shutdown?.())
		.catch(() => {})
		.finally(() => {
			clearTimeout(hard);
			exit();
		});
};
process.stdin.on("end", gracefulExit);
process.stdin.on("close", gracefulExit);
process.on("SIGTERM", gracefulExit);
process.on("SIGINT", gracefulExit);
