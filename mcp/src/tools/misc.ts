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
		"blindtest",
		"盲测编排（2026-10-20）：统一盲测根目录 ~/.p/blindtest/，每盲测一个项目/一项就一个子目录（name 与项目和盲测项相关，如 realtimedb-sdk）；子目录 PROMPT.md 留档初始任务书，盲测 agent 在其中产出 REPORT.md。根目录 INDEX.md 是元数据表：| 名称 | 日期 | 状态 | 初始 prompt（首行） | 发现的问题 |。action=start（建目录+记表+起独立 cc 会话投任务书）/ record（会话结束后回填：自动从 REPORT.md 摘 🔴/❌ 行，或 problems 手动给要点）/ list（看表）",
		{
			action: z.enum(["start", "record", "list"]).describe("start=开盲测（新子目录+会话）；record=回填结果；list=看元数据表"),
			name: z.string().optional().describe("子目录名（与项目名和盲测项相关，如 realtimedb-sdk、accounts-cards-mcp）"),
			prompt: z.string().optional().describe("action=start 必填：初始任务书（全文留档 PROMPT.md，首行进表）"),
			problems: z.array(z.string()).optional().describe("action=record 手动给问题要点（不给则自动摘 REPORT.md 的 🔴/❌ 行）"),
			wait_sid: z.boolean().default(true),
		},
		async ({ action, name, prompt, problems, wait_sid }) => {
			const ROOT = path.join(homedir(), ".p", "blindtest");
			const indexPath = path.join(ROOT, "INDEX.md");
			const today = new Date().toISOString().slice(0, 10);
			const readIndex = async () => {
				try { return await fsp.readFile(indexPath, "utf8"); } catch { return null; }
			};
			const writeIndex = (t) => fsp.writeFile(indexPath, t, "utf8");
			const ensureIndex = async () => {
				if (!(await readIndex()))
					await writeIndex("# 盲测元数据表\n\n概览（详情与任务书全文见下方条目区）：\n\n| 名称 | 日期 | 状态 | 问题数 |\n|---|---|---|---|\n\n---\n");
			};
			if (action === "list") {
				const idx = await readIndex();
				return { content: [{ type: "text", text: idx ?? "（表还没建——先 start 第一个盲测）" }] };
			}
			if (!name) return { content: [{ type: "text", text: "❌ name 必填（子目录名）" }], isError: true };
			const dir = path.join(ROOT, name);
			if (action === "start") {
				if (!prompt) return { content: [{ type: "text", text: "❌ prompt 必填（初始任务书）" }], isError: true };
				await fsp.mkdir(dir, { recursive: true });
				await ensureIndex();
				const idx = await readIndex();
				if (idx.includes(`\n## ${name}\n`)) {
					return { content: [{ type: "text", text: `❌ 表里已有「${name}」——换名或用 record 回填` }], isError: true };
				}
				// 概览行 + 条目区（任务书全文——唯一事实源，子目录不存副本）
				const entry = `\n## ${name}\n\n- 日期：${today}　状态：🟡 进行中　问题：—\n\n### 初始任务书\n\n${prompt}\n\n### 发现的问题\n\n（进行中）\n`;
				const next = `${idx.trimEnd()}\n| ${name} | ${today} | 🟡 进行中 | — |\n${entry}`;
				await writeIndex(next);
				// 盲测纪律注入（2026-10-20 三轮循环沉淀）：任务书没显式包含时自动补——
				// r1/r2 各有两个高危误判（测试脚本 JSON 嵌套错、历史数据残留的预期行为被当 bug），
				// 这些纪律显著降低误判率，内置为标配
				const DISCIPLINE = `\n\n---\n【盲测纪律（工具内置——三轮循环教训）】\n1. 最小复现：报告任何 bug 前，改一个变量重跑一次确认稳定复现且非测试脚本自身问题（JSON 嵌套层级/数据类型/编码是高发错因）\n2. 数据残留：库里可能有历史测试数据（大行/特殊行），先看 stats 与行内容再下结论——预期行为被误报为 bug 是上轮最高频误判\n3. 文档对质是核心产出：引用文档原句 vs 实测行为，别只写「不符合」\n4. 凭据打码；测试数据留库不清理
5. 压测分阶段：功能轮（找 bug）并发 ≤20 不压测——隔离功能问题与性能问题；收敛轮（任务书注明"含压测"时）做各量级性能验证（并发递增 20→50→100→200、持续写入 30s+、大库查询延迟、长连接稳定性）——性能异常也是缺陷，记录 p50/p95 与资源观察`;
				// 收尾条款(2026-10-26 r3 教训:跑完无人知晓,循环停摆一夜)——
				// 报告落盘 + 末消息结论。⚠️ 2026-12-03 用户定案「盲测报告不要写通知」:
				// 不再要求/允许会话发 PushNotification。
				const NOTIFY_CLAUSE = `\n\n---\n【收尾条款（系统自动附加）】完成时：1) 报告写入 REPORT.md 后，把结论摘要（一句话总评 + 问题条数）作为你的最后一条消息输出（主线完成事件据此感知）；2) **不要发任何通知**——PushNotification / 手机通知 / notify_phone / Collector 通知（add_items notice）一律不发，盲测报告不写通知（2026-12-03 用户定案）。中断或失败同样照做并注明原因。`;
				const finalPrompt =
					(prompt.includes("盲测纪律") ? prompt : prompt + DISCIPLINE) +
					NOTIFY_CLAUSE;
				// 起独立 cc 会话（spawnSession 与 create_session 共用）；派出时刻
				// 顺带补送完成事件积压（哨兵死后兜底，先于新任务提示）
				const backlog = await drainPendingEvents();
				const { sid, key } = await spawnSession(dir, finalPrompt, { waitSid: wait_sid });
				return { content: [{ type: "text", text: `${backlog}盲测已启动: ${name}\n目录: ${dir}\n会话: ${sid ? "session_id=" + sid : "临时 key=" + key + "（init 中）"}\n表已记 🟡；跑完调 blindtest(action=record, name=${name}) 回填\n${sentinelHint}` }] };
			}
			// record
			await ensureIndex();
			const idx = await readIndex();
			const lines = idx.split("\n");
			let li = lines.findIndex((l) => l.startsWith(`| ${name} |`));
			if (li === -1) {
				// 迁移补录：会话在工具诞生前已跑过——自动建行（prompt 取子目录 PROMPT.md 首行，无则 —）
				let firstLine = "—";
				try {
					const pr = await fsp.readFile(path.join(dir, "PROMPT.md"), "utf8");
					firstLine = pr.trim().split("\n").find((l) => l && !l.startsWith("#"))?.slice(0, 80).replace(/\|/g, "/") ?? "—";
				} catch {}
				while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
				lines.push(`| ${name} | ${today} | 🟡 进行中 | ${firstLine} | — |`);
				li = lines.length - 1;
			}
			let found = problems;
			if (!found) {
				try {
					const rep = await fsp.readFile(path.join(dir, "REPORT.md"), "utf8");
					found = rep.split("\n").filter((l) => /🔴|❌/.test(l)).map((l) => l.replace(/^[-\s|]*/, "").slice(0, 120)).slice(0, 15);
				} catch {
					found = [];
				}
			}
			const cell = found.length ? found.map((x) => x.replace(/\|/g, "/")).join("<br>") : "（无 🔴/❌ 级问题）";
			const parts = lines[li].split("|");
			parts[3] = ` ✅ ${today} `;
			parts[5] = ` ${cell} `;
			lines[li] = parts.join("|");
			await writeIndex(lines.join("\n"));
			return { content: [{ type: "text", text: `已回填「${name}」：${found.length} 条问题进表` }] };
		},
	);

	tool(
		"activity_hook",
		"安装/卸载/查询「外部活跃实时打点」的 cc hooks（往 ~/.claude/settings.json 合并 cchive 条目，只动自己的，用户已有 hooks 保留）。装上后外部终端 cc 的绿点实时：长工具执行/等权限期间不误灭，会话退出立即熄灭。action: get | install | remove",
		{ action: z.enum(["get", "install", "remove"]).default("get").describe("get=查询当前状态") },
		async ({ action }) => {
			if (action === "get") {
				const r = await api("hook_status");
				return {
					content: [{ type: "text", text: r.installed ? "已安装（cc hooks 事件实时打点中）" : "未安装" }],
				};
			}
			await api(action === "install" ? "hook_install" : "hook_remove");
			return {
				content: [
					{
						type: "text",
						text:
							action === "install"
								? "已安装：cc hook 事件（UserPromptSubmit/PreToolUse/PostToolUse/Notification/Stop/SessionStart/SessionEnd）将实时打点到 ~/.cache/cchive/beacons/。新开的 cc 会话立即生效；已在跑的会话未生效则重启该会话"
								: "已卸载：settings.json 中的 cchive hook 条目已移除（用户自己的 hooks 保留）",
					},
				],
			};
		},
	);

	tool(
		"ui_eval",
		"【仅调试用】在 CCHive 窗口的 webview 里执行任意 JS 并返回结果（querySelector/读 React 状态/DOM 度量/验证渲染效果）。业务操作禁止走这里——必须用协议 API 工具直接控制。返回值必须可 JSON 序列化。target:'dev' 连 tauri dev 实例（读 port-dev，调试新代码用），默认连生产实例",
		{
			code: z.string().describe("要执行的 JS 表达式或 IIFE（async 可用，8s 超时）"),
			target: z.enum(["dev"]).optional().describe("缺省连生产实例；传 'dev' 连 tauri dev 实例（port-dev）"),
		},
		async ({ code, target }) => {
			const r =
				target === "dev"
					? await apiDev("ui_call", { code })
					: await api("ui_call", { code });
			if (r?.error) {
				return { content: [{ type: "text", text: `JS 错误:\n${r.error}` }], isError: true };
			}
			// result 可能是 undefined（表达式无返回值）：显式标出来，不与 null 混同
			const text = r && "result" in r ? JSON.stringify(r.result ?? null, null, 1) : "（webview 未回传结果）";
			return { content: [{ type: "text", text }] };
		},
	);

	tool(
		"notify_phone",
		"发通知到用户手机：响铃＋系统通知栏（Android 常驻看护轮询取件，10s 内到达）。长任务跑完、需要用户人工确认/输入时用",
		{
			title: z.string().describe("通知标题（如「构建完成」「需要确认」）"),
			body: z.string().optional().describe("正文补充说明，可省"),
		},
		async ({ title, body }) => {
			try {
				await api("phone_notify", { title, body: body ?? "" });
				return { content: [{ type: "text", text: `已投递通知：${title}` }] };
			} catch (e) {
				return { content: [{ type: "text", text: `通知投递失败：${String(e)}` }], isError: true };
			}
		},
	);
}
