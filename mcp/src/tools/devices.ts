/**
 * cchive MCP 工具域注册（活跃层）。约定：register(core) 内一律经 core.tool
 * 注册——稳定层记录句柄，reload 先卸旧集再挂新集。
 */
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ToolCore } from "../core.js";

export function register(core: ToolCore): void {
	const { tool, api, apiDev, spawnSession, pollLocalDispatchSid, pollRemoteDispatchSid, renderMessages, sessionLine, sentinelHint, drainPendingEvents } = core;

	tool(
		"list_devices",
		"列出多设备指派的注册设备表（含在线探活、agent 版本）。本机 Mac 永远可用不占表；远端设备需跑 agent/cchive-agent.mjs",
		{},
		async () => {
			const r = await api("device_list");
			const lines = (r.devices || []).map(
				(d) => `${d.online ? "🟢" : "⚫"} ${d.name}（${d.host}:${d.port}）${d.online ? "" : ` 离线: ${d.info?.error || ""}`}`,
			);
			return {
				content: [{ type: "text", text: lines.length ? lines.join("\n") : "（没有注册设备，只有本机 Mac）" }],
			};
		},
	);

	tool(
		"dispatch_task",
		"多设备任务指派：把任务书投给设备跑。**device 缺省 = 本机 Mac**（2026-10-28 用户定案移除 auto 模式——旧「活跃设备优先」自动推荐曾把任务吸到远端裸树）；派远端显式传设备 id（list_devices 查），远端 cwd 由设备 pathMap 前缀映射换算。派远端前自动同步项目代码（v5）：远端缺目录或本地有更新且远端未被动过 → 推 tar 全量（含 .git）；远端被 agent 改过则不覆盖（响应 code_sync 段有原因）。返回落点与 session_id（init 前窗口会自动轮询补齐）。notify=true（默认）在任务书尾部自动附加派发条款：子会话收尾时把完整报告作为最后一条消息输出 + 写 DISPATCH-REPORT.md + 尽力 PushNotification——两种跟进能力齐备：等子会话主动汇报，或拿 session_id 主动去拿（本机 session_status/read_session，远端 device_session_tail）。🚨 持续性任务（2026-10-27 用户定规矩）：凡是长跑/守护/轮询/定时/爬取采集/监控类任务**必须显式 device=远端设备（如 hosta）**——本地网络不稳、Mac 会睡眠断链，持续任务一律云端跑；只有交互式/短任务才适合本机",
		{
			cwd: z.string().describe("项目绝对路径（Mac 视角；远端设备经 pathMap 映射）"),
			text: z.string().describe("任务书（首条消息）"),
			agent: z.enum(["claude", "codex"]).optional().describe("执行 Agent，远端只支持 Claude Code，Codex 仅限本机 Mac"),
			model: z.string().min(1).max(128).optional().describe("CLI 模型 ID，省略使用执行端默认值"),
			effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]).optional().describe("推理强度，需模型支持"),
			device: z.string().default("").describe("缺省/local/mac/本机 = 本机 Mac（create_session 同路径）；远端传设备 id（list_devices 查）。持续/长跑任务必须传远端 id（如 hosta）。auto 已移除（报错）"),
			resume: z.string().optional().describe("续跑已有会话（session_id，须在该设备上存在；本机派发不支持 resume——用 send_message）"),
			notify: z.boolean().default(true).describe("附加派发条款（收尾报告三件套）；false=裸任务书"),
		},
		async ({ cwd, text, agent, model, effort, device, resume, notify }) => {
			const execution = agent || model || effort ? { agent: agent ?? "claude", model, effort } : undefined;
			const dir = cwd.replace(/^~(?=\/|$)/, homedir());
			// 派出时刻顺带补送完成事件积压（哨兵死后兜底，先于新任务提示）
			const backlog = await drainPendingEvents();
			// 主动汇报能力（2026-10-26 用户要求）：条款随任务书走，本地/远端同样
			// 生效；报告写「当前工作目录」而非 Mac 视角绝对路径（远端 cwd 已被映射）。
			const taskText =
				notify === false
					? text
					: `${text}

【派发条款（系统自动附加）】任务收尾时必须：1) 把完整报告作为你的最后一条消息完整输出；2) 在当前工作目录写 DISPATCH-REPORT.md（含结论与全部细节）。中断或失败同样照做并注明原因。`;
			// 2026-10-28 用户定案「移除 auto 模式」「优先本机」：缺省 = 本机
			// （spawnSession，create_session 同路径，不经 Rust 的 auto 分支——
			// 那个「活跃设备优先」会被远端刚停会话的 15 分钟窗口吸走）；
			// "auto" 显式传入一律报错防旧习惯静默漂移
			const dev = String(device ?? "").trim().toLowerCase();
			if (dev === "auto")
				throw new Error(
					'device="auto" 已移除（2026-10-28）：缺省即本机 Mac，派远端显式传设备 id（list_devices 查）'
				);
			if (dev === "" || ["local", "mac", "本机"].includes(dev)) {
				if (resume)
					throw new Error("本机派发不支持 resume——本机续跑用 send_message（session_id）");
				const { sid, key } = await spawnSession(dir, taskText, { execution });
				return {
					content: [{ type: "text", text: `${backlog}已投递到 本机 (Mac)\n决策: 缺省/显式本机（auto 已移除，2026-10-28）\nkey=${key}\nsession_id=${sid ?? "（未在窗口内出现：用 statuses 查）"}\n${sentinelHint}\n跟进：session_status / read_session（用上面的 session_id）；报告读 DISPATCH-REPORT.md` }],
				};
			}
			if (agent === "codex") throw new Error("Codex 仅在本机 Mac 上运行");
			const r = await api(execution ? "dispatch_task_configured" : "dispatch_task", { execution, cwd: dir, text: taskText, device: dev, resume, from: process.env.CCHIVE_SID || undefined });
			const d = r.device;
			// 去拿的能力：补齐 session_id——resume 已知；live_sid 有则直用；否则按
			// 落点轮询（本地 statuses 按 key 精确匹配；远端 device_sessions 看新增）。
			let sid = r.live_sid || resume || null;
			if (!sid) {
				sid = d.local
					? await pollLocalDispatchSid(r.key, dir)
					: await pollRemoteDispatchSid(d.id, dir);
			}
			// resume 降级显性化（2026-11-06）：远端 start 降级开全新会话时透传
			// 警示，派活方知道原会话上下文已丢
			const dropWarn = r.resumeDropped
				? `\n⚠️ resume 降级：${r.resumeDroppedReason || "原会话记录不存在"}——已开全新会话，原上下文丢失`
				: "";
			const where = d.local ? "本机 (Mac)" : `${d.name}（${d.host}）`;
			const follow = d.local
				? "跟进：session_status / read_session（用上面的 session_id）；报告读 DISPATCH-REPORT.md"
				: `跟进：device_session_tail / device_send（设备 ${d.id}）；报告在其远端 cwd 的 DISPATCH-REPORT.md`;
			return {
				content: [{ type: "text", text: `${backlog}已投递到 ${where}\n决策: ${r.reason}${dropWarn}\nkey=${r.key}${sid ? `\nsession_id=${sid}` : "\n（session_id 未在窗口内出现：用 statuses / device_sessions 按 key 或项目查）"}\n${sentinelHint}\n${follow}` }],
			};
		},
	);

	tool(
		"device_manage",
		"管理多设备注册表：save=新增/更新设备（id/name/host/port/token/pathMap/mcpExclude/skillExclude），remove=删除。pathMap 是 Mac→远端的路径前缀映射（如 [{from:'/Users/user/.p/projects/',to:'/home/user/dev/'}]）；mcpExclude/skillExclude 是环境同步排除清单（前缀匹配，如排除 beui 也命中 beui-x）",
		{
			action: z.enum(["save", "remove"]).describe("save=保存（按 id upsert），remove=删除"),
			device: z
				.object({
					id: z.string(),
					name: z.string(),
					host: z.string(),
					port: z.number().default(17883),
					token: z.string(),
					pathMap: z.array(z.object({ from: z.string(), to: z.string() })).default([]),
					mcpExclude: z.array(z.string()).default([]).describe("环境同步排除的 MCP 名（如 ['beui']）"),
					skillExclude: z.array(z.string()).default([]).describe("环境同步排除的 skill 目录名"),
				})
				.optional()
				.describe("save 时的完整设备记录"),
			id: z.string().optional().describe("remove 时的设备 id"),
		},
		async ({ action, device, id }) => {
			if (action === "save") {
				if (!device) return { content: [{ type: "text", text: "save 需要 device 记录" }], isError: true };
				await api("device_save", device);
				return { content: [{ type: "text", text: `已保存设备: ${device.name}（${device.id}）` }] };
			}
			await api("device_remove", { id: id || "" });
			return { content: [{ type: "text", text: `已删除设备: ${id}` }] };
		},
	);

	tool(
		"delegate_session",
		"把本机进行中的 claude 会话即时委托给服务器 agent 继续跑（出门场景：Mac 可睡）。本机 jsonl 冻结并标记已委托（本机 resume/留言会被拒，防分叉）；传输 jsonl+memory 到远端并 resume 续跑。二次委托幂等（远端已有则不覆盖，直接续跑）",
		{
			session_id: z.string().describe("本机会话 ID"),
			device: z.string().describe("目标设备 id（list_devices 查）"),
			message: z.string().optional().describe("委托说明消息（缺省用内置文案：请继续当前任务）"),
		},
		async ({ session_id, device, message }) => {
			try {
				const r = await api("delegate_session", {
					sid: session_id,
					device,
					message: message ?? null,
				});
				return {
					content: [
						{
							type: "text",
							text: `已委托到 ${r.device.name}${r.skipped_import ? "（远端已有历史，未覆盖直接续跑）" : ""}${r.interrupted_local ? "\n本机进行中轮次已中断（保状态）" : ""}\n跟进用 device_session_tail / device_send；拉回用 recall_session`,
						},
					],
				};
			} catch (e) {
				return { content: [{ type: "text", text: `委托失败：${String(e)}` }], isError: true };
			}
		},
	);

	tool(
		"sync_project",
		"完全同步（Mac→服务器）：项目代码＋全部会话 jsonl＋memory 推送到设备。代码段 tar 全量（含 .git、排除 node_modules/target/build/dist 等产物目录），双端内容指纹门控——一致时零传输；远端被 agent 改动过时报 conflict 不覆盖（force 可强制）。会话段增量判定与委托同款（identical/delta/skipped/full）。用户 @ 云端 Agent 前缺项目上下文就用这个；出门前把整个项目带走也是它",
		{
			cwd: z.string().describe("项目路径（Mac 视角，远端经 pathMap 映射）"),
			device: z.string().describe("设备 id"),
			code: z.boolean().default(true).describe("是否同步项目代码（默认 true；false 只同步会话）"),
			force: z.boolean().default(false).describe("跳过指纹门控强制推送代码（覆盖远端改动）"),
		},
		async ({ cwd, device, code, force }) => {
			try {
				const r = await api("sync_project", { cwd, device, code, force });
				const lines: string[] = [];
				if (r.code) {
					const c = r.code;
					lines.push(
						c.action === "pushed"
							? `代码已推送（${Math.round((c.tar_bytes || 0) / 1024)}KB tar，${c.files} 个文件${c.head ? `，HEAD ${String(c.head).slice(0, 8)}` : ""}）`
							: `代码未推送：${c.action}——${c.reason || ""}`,
					);
				}
				const s = r.sessions || {};
				const f = s.fail || [];
				lines.push(
					`会话 ${s.sessions ?? 0} 个：新增/覆盖 ${s.full ?? 0}，增量 ${s.delta ?? 0}，已一致 ${s.identical ?? 0}，远端超前 ${s.skipped ?? 0}${f.length ? `；失败 ${f.length} 个` : ""}`,
				);
				return { content: [{ type: "text", text: lines.join("\n") }] };
			} catch (e) {
				return { content: [{ type: "text", text: `项目同步失败：${String(e)}` }], isError: true };
			}
		},
	);

	tool(
		"recall_session",
		"从云端设备拉回委托的会话：远端导出覆盖本机（快照语义）＋memory 合并＋默认停远端进程防分叉＋清委托标记。拉回后本机搜索/速览/总结全链路可用",
		{
			session_id: z.string().describe("会话 ID"),
			device: z.string().optional().describe("设备 id（缺省读委托标记）"),
			stop_remote: z.boolean().default(true).describe("顺带停远端进程（默认 true）"),
			cwd: z.string().optional().describe("本机无此会话时（云端直建）的落位项目路径（Mac 视角）"),
		},
		async ({ session_id, device, stop_remote, cwd }) => {
			try {
				const r = await api("recall_session", {
					sid: session_id,
					device: device ?? null,
					stopRemote: stop_remote,
					cwd: cwd ?? null,
				});
				return {
					content: [
						{
							type: "text",
							text: `已拉回 ${session_id.slice(0, 8)}…（${Math.round((r.bytes || 0) / 1024)}KB，memory 合并 ${r.memory_merged ?? 0} 项${r.remote_stopped ? "，远端已停" : ""}）`,
						},
					],
				};
			} catch (e) {
				return { content: [{ type: "text", text: `回拉失败：${String(e)}` }], isError: true };
			}
		},
	);

	tool(
		"device_sessions",
		"列出某远端设备上的会话清单（按项目分组，含运行态与 Mac 视角路径）。跟进/回拉前先看这个",
		{
			device: z.string().describe("设备 id"),
			cwd: z.string().optional().describe("只看该项目（Mac 视角）；缺省=全部"),
		},
		async ({ device, cwd }) => {
			const r = await api("device_sessions", { device, cwd: cwd ?? null });
			const lines = (r.projects || []).map(
				(p) =>
					`${p.cwd || p.remote_cwd}（${(p.sessions || []).length} 会话）\n` +
					(p.sessions || [])
						.map(
							(s) =>
								// 完整 sid：agent 需拿它直接 device_send/device_session_tail 跟进
								`  ${s.running ? "🟢" : "⚪"} ${s.sid} ${(s.size / 1024).toFixed(0)}KB`,
						)
						.join("\n"),
			);
			return {
				content: [{ type: "text", text: lines.length ? lines.join("\n") : "（远端没有会话）" }],
			};
		},
	);

	tool(
		"device_session_tail",
		"读远端会话尾部消息（跟进委托出去的会话进展）",
		{
			device: z.string().describe("设备 id"),
			cwd: z.string().describe("项目路径（Mac 视角，经 pathMap 映射）"),
			session_id: z.string().describe("会话 ID"),
			n: z.number().default(20).describe("尾部队列条数"),
		},
		async ({ device, cwd, session_id, n }) => {
			const r = await api("device_session_tail", { device, cwd, sid: session_id, n });
			const lines = (r || []).map((m) => `${m.role}: ${String(m.text).slice(0, 300)}`);
			return { content: [{ type: "text", text: lines.length ? lines.join("\n") : "（无内容）" }] };
		},
	);

	tool(
		"device_send",
		"向远端运行中的会话发送消息（委托跟进遥控）。会话未运行会报错",
		{
			device: z.string().describe("设备 id"),
			session_id: z.string().describe("会话 ID"),
			text: z.string().describe("消息内容"),
		},
		async ({ device, session_id, text }) => {
			try {
				await api("device_send", { device, sid: session_id, text });
				return { content: [{ type: "text", text: `已发送到远端会话 ${session_id.slice(0, 8)}…` }] };
			} catch (e) {
				return { content: [{ type: "text", text: `发送失败：${String(e)}` }], isError: true };
			}
		},
	);

	tool(
		"env_push",
		"把本机 ~/.claude 全目录（CLAUDE.md/rules/skills/agents/commands 及用户自拆的任意配置目录）增量推送到远端——env_stat 比对只传新增/变化的文件；运行时数据（projects/plugins/缓存/凭据/settings.json/hooks）内置排除；skills 按设备 skillExclude、MCP 按设备 mcpExclude 过滤（beui 已配 remotedev 排除）；url 型 MCP 直搬、stdio 型进 manual 清单",
		{
			device: z.string().describe("设备 id"),
			force: z.boolean().default(false).describe("true=忽略远端清单全量重传（默认增量）"),
		},
		async ({ device, force }) => {
			try {
				const r = await api("env_push", { device, force });
				return {
					content: [
						{
							type: "text",
							text: `环境已推送：${r.files_sent} 个文件${r.files_unchanged ? `（${r.files_unchanged} 个未变跳过，${Math.round((r.bytes_sent || 0) / 1024)}KB）` : ""}；MCP manual=${r.manual_mcp} 个${(r.excluded_mcp || []).length ? `，排除 ${r.excluded_mcp.join("、")}` : ""}`,
						},
					],
				};
			} catch (e) {
				return { content: [{ type: "text", text: `环境推送失败：${String(e)}` }], isError: true };
			}
		},
	);
}
