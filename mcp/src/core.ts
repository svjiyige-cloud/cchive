/**
 * cchive-mcp 工具共享内核（活跃层）：渲染 helper + 会话派发/轮询 helper。
 * 各工具域（tools/*.ts）通过 createCore(ctx) 拿到统一的 tool/api 与这些
 * helper——热替换换图后全新实例，模块级状态自然重置。
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ToolCtx } from "./types.js";

/** 会话消息渲染成可读文本（尾部 N 条） */
function renderMessages(msgs, tail = 30) {
	if (!msgs?.length) return "（无消息）";
	const slice = msgs.slice(-tail);
	const skipped = msgs.length - slice.length;
	const lines = slice.map((m) => {
		const parts = m.blocks
			.map((b) => {
				if (b.type === "text") return b.text;
				if (b.type === "tool_use") return `⚙ ${b.name}(${(b.input || "").split("\n").join(" ").slice(0, 80)})`;
				if (b.type === "tool_result") return `↩ ${b.is_error ? "出错" : "输出"}: ${(b.text || "").slice(0, 120)}`;
				if (b.type === "thinking") return "💭 …";
				return "";
			})
			.filter(Boolean);
		return `[${m.role}] ${parts.join(" | ").slice(0, 400)}`;
	});
	return (skipped > 0 ? `…（前面还有 ${skipped} 条，已省略）\n` : "") + lines.join("\n");
}

/** 会话概览行 */
function sessionLine(s, activeIds?) {
	const dot = activeIds?.has(s.id) ? " 🟢" : "";
	return `${s.title}${dot}\n    id=${s.id}  cwd=${s.cwd.replace(/^\/Users\/[^/]+/, "~")}  ${s.is_empty ? "空会话" : `${s.msg_count || "?"} 条`}`;
}

/** 完成感知哨兵指引（2026-11-03 上线；2026-11-04 完工感知丢失事故后改口径）：
 * 子会话轮次收尾/退出时 cchive 写 ~/.cchive/completion-events/，主线挂一个
 * 常驻 Monitor 盯目录即全量感知。⚠️ Monitor 硬上限 30 分钟且到期通知无指令
 * 性——re-arm 不能靠主线自觉（事故实录：哨兵静默死、39 条完工事件跨 6 小时
 * 无人送达）。现在双保险：脚本自管 29 分钟窗口，将尽时主动 emit 🔁 re-arm
 * 指令行；哨兵若已死，派出类工具调用时 drainPendingEvents 自动补送积压 */
const SENTINEL_HINT = `📡 完成感知（常驻哨兵，挂一次管全部派出会话）：
Monitor({ description: "cchive 派出会话完成", timeout_ms: 1800000,
  command: "python3 ~/.p/projects/cchive/scripts/completion-watch.py" })
（事件：✅ turn=轮次干完，🏁 exit=进程退出。脚本自管 29 分钟窗口，将尽时
主动报 🔁 re-arm 指令行——照抄续挂即可；哨兵若死，下次派发自动补送积压
完成事件。timeout_ms 必须保持 1800000（Monitor 上限），别落到默认 5 分钟）`;

/** 完成事件目录（生产实例；与 src-tauri/src/completion.rs 同口径） */
const EVENT_DIR = path.join(homedir(), ".cchive", "completion-events");

/** 完成事件积压补送（2026-11-04 完工感知丢失事故的兜底层）：派出类工具
 * （dispatch_task／create_session／blindtest）调用时检查事件目录——最老
 * 未消费事件 >120s（活哨兵 3s 轮询，2 分钟仍积压＝哨兵已死）→ 按 sid 聚合
 * 成摘要附进返回文本，并把积压文件挪 seen/（送达即消费：同一批积压只报
 * 一次，不重复骚扰）。读取失败一律静默返回空串，绝不阻塞派出主流程；与
 * 活哨兵的竞态最坏双报一次，无丢失。dir 参数仅测试注入用。 */
export async function drainPendingEvents(dir: string = EVENT_DIR): Promise<string> {
	try {
		const names = ((await fsp.readdir(dir).catch(() => [])) as string[]).filter((n) =>
			n.endsWith(".json"),
		);
		if (!names.length) return "";
		const now = Date.now();
		let oldest = Infinity;
		for (const n of names) {
			const st = await fsp.stat(path.join(dir, n)).catch(() => null);
			if (st && st.mtimeMs < oldest) oldest = st.mtimeMs;
		}
		if (now - oldest < 120_000) return ""; // 活哨兵还在消费，不抢
		// 按 sid 聚合：同 sid 多轮 turn 只留最新任务摘要，exit 标终结
		const bySid = new Map<string, { exited: boolean; device: string; task: string }>();
		const files: { name: string; ev: any }[] = [];
		for (const n of [...names].sort()) {
			let ev: any = null;
			try {
				ev = JSON.parse(await fsp.readFile(path.join(dir, n), "utf8"));
			} catch {}
			files.push({ name: n, ev });
			if (!ev) continue; // 坏文件也一并挪走，不留在目录里卡哨兵
			const sid = String(ev.sid || "?");
			const task = String(ev.task || ev.last || "")
				.replace(/\s+/g, " ")
				.slice(0, 80);
			const prev = bySid.get(sid);
			bySid.set(sid, {
				exited: Boolean(prev?.exited || ev.kind === "exit"),
				device: String(ev.device || prev?.device || "?"),
				task: ev.kind === "turn" ? task : prev?.task || task,
			});
		}
		const seenDir = path.join(dir, "seen");
		await fsp.mkdir(seenDir, { recursive: true });
		for (const { name } of files)
			await fsp.rename(path.join(dir, name), path.join(seenDir, name)).catch(() => {});
		const rows = [...bySid.entries()].map(
			([sid, v]) => `${v.exited ? "🏁" : "✅"} ${sid.slice(0, 8)} [${v.device}] ${v.task}`,
		);
		const head = rows.slice(0, 12).join("\n");
		const rest =
			rows.length > 12
				? `\n…（其余 ${rows.length - 12} 个会话已并入 seen/，list_sessions / read_session 查）`
				: "";
		return `\n⚠️ 完成事件积压 ${files.length} 条（${bySid.size} 个会话）未被哨兵送达——哨兵已死，已在此补送（挪入 seen/ 不再重报）：\n${head}${rest}\n${SENTINEL_HINT}\n`;
	} catch {
		return "";
	}
}


export interface ToolCore {
	tool: (name: string, desc: string, schema: unknown, handler: (...args: any[]) => any) => any;
	api: (op: string, args?: Record<string, unknown>) => Promise<any>;
	apiDev: (op: string, args?: Record<string, unknown>) => Promise<any>;
	spawnSession: (...args: any[]) => Promise<{ sid: string | null; key: string }>;
	pollLocalDispatchSid: (...args: any[]) => Promise<string | null>;
	pollRemoteDispatchSid: (...args: any[]) => Promise<string | null>;
	renderMessages: (msgs: any, tail?: number) => string;
	sessionLine: (s: any, activeIds?: Set<any>) => string;
	sentinelHint: string;
	/** 完成事件积压补送（哨兵死后兜底）：有积压返回警告文本（含摘要），无则空串 */
	drainPendingEvents: () => Promise<string>;
}

/** 每次 register 构建一份工具上下文（热替换换图后全新实例）。 */
export function createCore(ctx: ToolCtx): ToolCore {
// api = 生产实例通道；apiDev = tauri dev 实例通道（port-dev）——均由
// 活跃层 loader 注入（见 src/loader.ts），工具只依赖 ctx 不直连端口文件
const { tool, api, apiDev } = ctx;


/** 起独立 cc 会话并投递首条消息（等 init 拿真 session_id；超时返回临时 key）。 */
const spawnSession = async (dir, text, { waitSid = true, autoArchive = false, execution = undefined } = {}) => {
	const key = randomUUID();
	await api(execution ? "start_configured" : "start", {
		execution,
		key,
		cwd: dir,
		resume: null,
		permissionMode: "bypassPermissions",
		autoArchive: autoArchive || undefined,
		// 分发来源：cc 进程的 CCHIVE_SID（app 注入；新会话是 spawn 键，
		// app 侧反查 live_sid）——子会话据此关联主会话、可跳转回去
		from: process.env.CCHIVE_SID || undefined,
	});
	await api("send", { key, text });
	if (!waitSid) return { sid: null, key };
	// sid 补齐走 pollLocalDispatchSid：init 到达时 Procs 条目从 spawn 键
	// 重键为真 sid（ccproc「key 统一」），按派发 key 恒匹配不上——此前
	// 30×500ms 按 key 轮询对新会话永远落空（r3 盲测「init 中」即此因）
	const sid = await pollLocalDispatchSid(key, dir, 80);
	return { sid, key };
};

/** dispatch_task 的 sid 补齐（本地）。init 到达时 Procs 条目会从 spawn 键
 *  重键为真 session_id（ccproc.rs「key 统一」），所以按派发 key 只在 init
 *  前窗口有效（resume 场景 live_sid 预填恒可用）；主通道按 cwd 快照对比：
 *  首轮快照区分「派发前已在跑的同项目会话」与之后新出现的会话，绝不把
 *  老会话错认成本次派发。 */
const pollLocalDispatchSid = async (key, dir, tries = 60) => {
	let baseline;
	for (let i = 0; i < tries; i++) {
		if (i > 0) await new Promise((res) => setTimeout(res, 500));
		const st = await api("statuses").catch(() => []);
		const list = st || [];
		const byKey = list.find((x) => x.key === key && x.live_sid);
		if (byKey) return byKey.live_sid;
		const hits = list.filter((x) => x.cwd === dir && x.live_sid);
		if (baseline === undefined) baseline = new Set(hits.map((x) => x.key));
		if (baseline.size === 0) {
			const any = hits.find((x) => x.live_sid);
			if (any) return any.live_sid;
		} else {
			const fresh = hits.find((x) => !baseline.has(x.key));
			if (fresh) return fresh.live_sid;
		}
	}
	return null;
};

/** dispatch_task 的 sid 补齐（远端）：派发后立即拍会话快照（抢在子进程 init
 *  前），再等新 sid 出现。首轮已含会话且始终无新增时无法精确指认（该项目
 *  原有会话），返回 null 让调用方 device_sessions 人工确认。 */
const pollRemoteDispatchSid = async (deviceId, macCwd, tries = 30) => {
	let seen = null;
	for (let i = 0; i < tries; i++) {
		if (i > 0) await new Promise((res) => setTimeout(res, 800));
		const r = await api("device_sessions", { device: deviceId, cwd: macCwd }).catch(() => null);
		const sids = (r?.projects || []).flatMap((p) => p.sessions || []).map((s) => s.sid);
		if (!sids.length) continue;
		if (seen === null) seen = new Set(sids);
		else {
			const fresh = sids.find((sid) => !seen.has(sid));
			if (fresh) return fresh;
		}
	}
	return null;
};
	return { tool, api, apiDev, spawnSession, pollLocalDispatchSid, pollRemoteDispatchSid, renderMessages, sessionLine, sentinelHint: SENTINEL_HINT, drainPendingEvents };
}
