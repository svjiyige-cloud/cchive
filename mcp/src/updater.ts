/**
 * MCP 自更新（发版通道：CF Worker manifest + COS 自包含 tarball）。
 *
 * 发布侧（mcp/scripts/publish-release.mjs，随 publish.sh 自动跑）：
 *   1. npm pack 形态打自包含 tarball（esbuild 依赖内嵌，解压即用）
 *   2. 上传 COS：cchive/mcp/<version>.tgz（公开读）
 *   3. PUT https://cchive.instantdb.pro/mcp/latest.json
 *      { version, url, sha256, size, at }（Bearer UPDATE_TOKEN）
 *
 * 客户端（本模块，活跃层）启动 15s 后首查 + 每 30min 复查：
 *   发现新版 → 下载 tarball → 系统 tar 解压到
 *   ~/.local/share/cchive/mcp/<version>/（package/ 形态）
 *   → 写指针 ~/.cache/cchive/mcp-update.json（稳定层下次启动优先加载）
 *   → 换 current 符号链接（桌面「安装 MCP」固定入口）
 *   → ctx.applyUpdate 当前进程整图热替换（正在跑的会话秒级吃到新版）
 *
 * 自激励闸：热替换后新图的 ctx.pkg 仍是稳定层旧版本号，不记已应用版本会
 * 每 15s/30min 把同一版反复装一遍——globalThis 记 __cchiveMcpUpdateApplied。
 *
 * best-effort：任何失败静默冷却 5min，绝不干扰会话。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ToolCtx } from "./types.js";

const execFileP = promisify(execFile);

/** 更新指针（稳定层启动也读它优先加载新 loader）。 */
export const STATE = path.join(homedir(), ".cache", "cchive", "mcp-update.json");
/** 版本包根目录（桌面「安装 MCP」的安装源也是这里，两侧共享）。 */
export const MCP_DIR =
	process.platform === "win32"
		? path.join(homedir(), "AppData", "Local", "cchive", "mcp")
		: path.join(homedir(), ".local", "share", "cchive", "mcp");
/** 当前版本固定入口（符号链接 → <MCP_DIR>/<version>）。 */
const CURRENT = path.join(MCP_DIR, "current");

/** 默认 manifest 端点；本地验证可用 CCHIVE_MCP_MANIFEST 覆盖。 */
const MANIFEST_URL =
	process.env.CCHIVE_MCP_MANIFEST || "https://cchive.instantdb.pro/mcp/latest.json";
/** 启动首查延迟 / 复查间隔（默认 15s / 30min；测试可用 env 缩短）。 */
const CHECK_DELAY_MS = Number(process.env.CCHIVE_MCP_CHECK_DELAY_MS ?? 15_000);
const CHECK_INTERVAL_MS = Number(
	process.env.CCHIVE_MCP_CHECK_INTERVAL_MS ?? 30 * 60_000,
);
const FAIL_COOLDOWN_MS = 5 * 60_000;

/** 出网请求统一带真实浏览器 UA（用户全局规矩：裸 curl/默认 UA 是自曝身份）。 */
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

// 跨热图存活（reload 换新图后旧图的定时器要能被清——挂 globalThis）
const G = globalThis as {
	__cchiveMcpUpdateTimer?: ReturnType<typeof setInterval>;
	__cchiveMcpUpdateLastFail?: number;
	/** 本进程已热替换到的版本（自激励闸）。 */
	__cchiveMcpUpdateApplied?: string;
};

// ─── semver（major.minor.patch[-pre]，pre 分段数值/字典序）───

function parseSem(v: string): { nums: number[]; pre: string | null } | null {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(v.trim());
	if (!m) return null;
	return { nums: [+m[1], +m[2], +m[3]], pre: m[4] ?? null };
}

function preGt(a: string, b: string): boolean {
	const sa = a.split(".");
	const sb = b.split(".");
	for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
		const x = sa[i];
		const y = sb[i];
		if (x === undefined) return false; // 短 = 小
		if (y === undefined) return true;
		const nx = /^\d+$/.test(x);
		const ny = /^\d+$/.test(y);
		if (nx && ny) {
			if (+x !== +y) return +x > +y;
		} else if (nx !== ny) return ny; // 数值段 < 字母段（semver 语义）
		else if (x !== y) return x > y;
	}
	return false;
}

/** a > b？（严格更大才更新——防降级） */
export function newerVersion(a: string, b: string): boolean {
	const pa = parseSem(a);
	const pb = parseSem(b);
	if (!pa || !pb) return false;
	for (let i = 0; i < 3; i++) {
		if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i];
	}
	if (pa.pre == null && pb.pre == null) return false;
	if (pa.pre == null) return true; // 正式版 > 同号 prerelease
	if (pb.pre == null) return false;
	return preGt(pa.pre, pb.pre);
}

// ─── 指针与安装 ───

interface UpdateState {
	version: string;
	dir: string;
}

function readState(): UpdateState | null {
	try {
		const j = JSON.parse(readFileSync(STATE, "utf8")) as UpdateState;
		return typeof j.version === "string" && typeof j.dir === "string" ? j : null;
	} catch {
		return null;
	}
}

function writeState(s: UpdateState): void {
	try {
		mkdirSync(path.dirname(STATE), { recursive: true });
		const tmp = `${STATE}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ ...s, at: Date.now() }));
		renameSync(tmp, STATE);
	} catch {
		/* 盘不可写：内存仍可用，稳定层启动分支拿不到（下次再装） */
	}
}

/** 下载并安装一个版本到版本目录（幂等；多进程竞态靠 rename 兜底）。 */
async function installVersion(version: string, url: string, sha256?: string): Promise<string> {
	if (!/^[0-9A-Za-z._-]+$/.test(version)) throw new Error("版本号形状非法");
	if (!/^https?:\/\//.test(url)) throw new Error("下载地址非法");
	const dir = path.join(MCP_DIR, version);
	if (existsSync(path.join(dir, "dist", "loader.js"))) return dir;
	const res = await fetch(url, {
		headers: { "User-Agent": UA, Accept: "application/gzip,*/*" },
		signal: AbortSignal.timeout(120_000),
	});
	if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());
	// 发布 manifest 带 sha256 时校验完整性（供应链闸；缺省仍兼容旧 manifest）
	if (sha256) {
		const got = createHash("sha256").update(buf).digest("hex");
		if (got !== sha256) throw new Error(`tarball 校验失败（sha256 ${got} ≠ ${sha256}）`);
	}
	mkdirSync(MCP_DIR, { recursive: true });
	const tmp = path.join(MCP_DIR, `.tmp-${process.pid}-${Date.now()}`);
	mkdirSync(tmp, { recursive: true });
	const tgz = `${tmp}.tgz`;
	writeFileSync(tgz, buf);
	try {
		await execFileP("tar", ["-xzf", tgz, "-C", tmp], { timeout: 60_000 });
		const pkgDir = path.join(tmp, "package");
		if (!existsSync(path.join(pkgDir, "dist", "loader.js")))
			throw new Error("包形状不对（无 dist/loader.js）");
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		renameSync(pkgDir, dir); // 同卷原子
	} finally {
		rmSync(tmp, { recursive: true, force: true });
		rmSync(tgz, { force: true });
	}
	return dir;
}

/** 换 current 符号链接（桌面快速安装形态的固定入口）。 */
function pointCurrent(version: string): void {
	try {
		// 已存在（链接或上次残留的目录形态）先清；不存在时 lstat 会抛，吞掉
		try {
			lstatSync(CURRENT);
			rmSync(CURRENT, { recursive: true, force: true });
		} catch {
			/* 不存在 */
		}
		symlinkSync(path.join(MCP_DIR, version), CURRENT, "dir");
	} catch {
		/* 符号链接失败不影响 npm 形态自更新 */
	}
}

// ─── 检查主流程 ───

interface ReleaseManifest {
	version?: string;
	url?: string;
	sha256?: string;
}

async function fetchManifest(): Promise<ReleaseManifest | null> {
	const res = await fetch(MANIFEST_URL, {
		headers: { "User-Agent": UA, Accept: "application/json" },
		signal: AbortSignal.timeout(20_000),
	});
	if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
	return (await res.json()) as ReleaseManifest;
}

async function checkOnce(ctx: ToolCtx): Promise<void> {
	const local = ctx.pkg?.version;
	if (!local) return;
	const rel = await fetchManifest();
	const remote = typeof rel?.version === "string" ? rel.version : null;
	if (!remote || typeof rel?.url !== "string") return;
	// 本进程已热替换到该版本：新图（旧版本号）再查不重复装（自激励闸）——
	// 先于版本比较（热替换后的图 remote>local 恒真，靠这条短路）
	if (G.__cchiveMcpUpdateApplied === remote) return;
	if (!newerVersion(remote, local)) return;
	// 指针已指向该版本且文件在：跳过下载（别的进程装过）
	const st = readState();
	const dir =
		st && st.version === remote && existsSync(path.join(st.dir, "dist", "loader.js"))
			? st.dir
			: await installVersion(remote, rel.url, rel.sha256);
	writeState({ version: remote, dir });
	pointCurrent(remote);
	if (ctx.applyUpdate) {
		const n = await ctx.applyUpdate(dir);
		// 热替换后新图的 ensureSelfUpdate 已重挂计时器（旧计时器已被它清掉），
		// 这里不要再 clear——否则会把新计时器清掉，本进程不再复查。
		G.__cchiveMcpUpdateApplied = remote;
		process.stderr.write(
			`cchive-mcp 自更新：${local} → ${remote}（已热替换，${n} 工具；新会话同样生效）\n`,
		);
	} else {
		G.__cchiveMcpUpdateApplied = remote;
		process.stderr.write(
			`cchive-mcp 自更新：${local} → ${remote} 已安装（当前稳定层不识别热替换，新会话生效）\n`,
		);
	}
}

/** 启动自更新循环（loader register 时调用；reload 换图自动重挂）。 */
export function ensureSelfUpdate(ctx: ToolCtx): void {
	if (G.__cchiveMcpUpdateTimer) clearInterval(G.__cchiveMcpUpdateTimer);
	const run = () => {
		void checkOnce(ctx).catch((e) => {
			G.__cchiveMcpUpdateLastFail = Date.now();
			process.stderr.write(
				`cchive-mcp 自更新检查失败（静默冷却 5min）：${e instanceof Error ? e.message : e}\n`,
			);
		});
	};
	const t1 = setTimeout(run, CHECK_DELAY_MS);
	t1.unref?.();
	const timer = setInterval(() => {
		if (
			G.__cchiveMcpUpdateLastFail &&
			Date.now() - G.__cchiveMcpUpdateLastFail < FAIL_COOLDOWN_MS
		)
			return;
		run();
	}, CHECK_INTERVAL_MS);
	timer.unref?.();
	G.__cchiveMcpUpdateTimer = timer;
}
