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
		"list_sessions",
		"列出 CCHive 侧栏订阅的全部会话（含活跃状态绿点标记）。Agent 操作会话前先看这个",
		{},
		async () => {
			const [side, active] = await Promise.all([api("side_groups"), api("active", { files: [] })]);
			// 354789b 起载荷为 {groups, archived}；兼容旧数组形态
			const groups = Array.isArray(side) ? side : side.groups;
			// active 只对传入文件判定；这里拿全部订阅文件再问一次
			const files = groups.flatMap((g) => g.sessions.map((s) => s.file));
			const act = files.length ? await api("active", { files }) : { ids: [] };
			const activeIds = new Set(act.ids);
			const text = groups
				.map(
					(g) =>
						`## ${g.cwd.replace(/^\/Users\/[^/]+/, "~")}（${g.kind === "import" ? "导入" : "订阅"}）\n` +
						g.sessions.map((s) => sessionLine(s, activeIds)).join("\n"),
				)
				.join("\n\n");
			return { content: [{ type: "text", text: text || "（没有订阅任何会话）" }] };
		},
	);

	tool(
		"search_sessions",
		"全局搜索会话（不限订阅范围，扫 ~/.claude/projects 全部项目）：按标题或目录过滤",
		{ query: z.string().describe("关键词（匹配会话标题/摘要或项目路径）") },
		async ({ query }) => {
			const groups = await api("projects");
			const k = query.toLowerCase();
			const hits = [];
			for (const g of groups) {
				for (const s of g.sessions) {
					if (s.title.toLowerCase().includes(k) || g.cwd.toLowerCase().includes(k) || s.id.includes(k)) {
						hits.push(sessionLine(s));
					}
				}
			}
			return {
				content: [{ type: "text", text: hits.length ? hits.slice(0, 30).join("\n") : `没有匹配「${query}」的会话` }],
			};
		},
	);

	tool(
		"read_session",
		"读取会话聊天记录（当前活跃分支，含 markdown/工具调用/工具输出摘要）",
		{
			session_id: z.string().describe("会话 ID（uuid）"),
			tail: z.number().default(30).describe("只看最后 N 条消息（默认 30）"),
		},
		async ({ session_id, tail }) => {
			const meta = await api("find_session", { id: session_id });
			if (!meta || !meta.id) {
				return { content: [{ type: "text", text: `未找到会话 ${session_id}` }], isError: true };
			}
			const msgs = await api("read_session", { file: meta.file });
			return {
				content: [
					{
						type: "text",
						text: `# ${meta.title}\ncwd: ${meta.cwd}\n共 ${msgs.length} 条消息\n\n${renderMessages(msgs, tail)}`,
					},
				],
			};
		},
	);

	tool(
		"send_message",
		"向会话发送消息：若进程未运行会自动唤醒（claude --resume），5 分钟无活动自动休眠。返回后消息已投递，用 session_status 轮询结果/读 read_session 看回复",
		{
			session_id: z.string().describe("目标会话 ID"),
			text: z.string().describe("消息内容"),
		},
		async ({ session_id, text }) => {
			const meta = await api("find_session", { id: session_id });
			if (!meta || !meta.id) {
				return { content: [{ type: "text", text: `未找到会话 ${session_id}` }], isError: true };
			}
			const st = await api("start", {
				key: session_id,
				cwd: meta.cwd,
				resume: session_id,
				permissionMode: "bypassPermissions",
			});
			// 复用活进程时真 key 可能≠session_id（UI／create_session 新建的会话），
			// 发送必须走返回的 key，否则「进程找不到」或双开
			const key = st?.key ?? session_id;
			await api("send", { key, text });
			// resume 降级显性化（2026-11-06）：jsonl 不存在时 start 已降级开全新
			// 会话——调用方（collector 待阅继续等）必须知道原上下文已丢
			const dropWarn = st?.resumeDropped
				? `；⚠️ 原会话 ${session_id} 记录已不存在，本次已降级为全新会话——原上下文丢失，注意甄别回复是否延续原任务`
				: "";
			return {
				content: [{ type: "text", text: `已发送到「${meta.title}」${dropWarn}；CCHive UI 与此同步，稍后 read_session 查看回复` }],
			};
		},
	);

	tool(
		"create_session",
		"在指定项目目录新建 cc 会话并投递首条消息（任务书）：进程由 CCHive 管理（与 UI 手动点＋新建完全同路径，状态／唤醒／乐观回显全套可用）。等 cc init 后返回 session_id，后续用 send_message 跟进",
		{
			cwd: z.string().describe("项目绝对路径（支持 ~ 开头）"),
			text: z.string().describe("首条消息（任务书）"),
			agent: z.enum(["claude", "codex"]).optional().describe("执行 Agent，默认 Claude Code"),
			model: z.string().min(1).max(128).optional().describe("CLI 模型 ID，省略使用执行端默认值"),
			effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]).optional().describe("推理强度，需模型支持"),
			wait_sid: z.boolean().default(true).describe("等待 init 拿真 session_id（几秒）；false 则立即返回临时 key"),
			auto_archive: z.boolean().default(false).describe("任务完成后自动归档。⚠️ 用户规矩(2026-10-14)：仅当用户显式要求时才可传 true，其余一律不传（保持默认 false）；归不归档由用户自己决定，自动归档会让完成的会话从侧栏消失。效果：进程闲置回收(约 5 分钟无活动)即驱动 UI 归档"),
		},
		async ({ cwd, text, agent, model, effort, wait_sid, auto_archive }) => {
			const execution = agent || model || effort ? { agent: agent ?? "claude", model, effort } : undefined;
			const dir = cwd.replace(/^~(?=\/|$)/, homedir());
			// 派出时刻顺带补送完成事件积压（哨兵死后兜底，先于新任务提示）
			const backlog = await drainPendingEvents();
			const { sid, key } = await spawnSession(dir, text, {
				execution, waitSid: wait_sid,
				autoArchive: auto_archive,
			});
			return {
				content: [
					{
						type: "text",
						text: `${backlog}会话已创建：${sid ? `session_id=${sid}` : `临时 key=${key}（cc init 中，稍后 list_sessions 查真 sid）`}\nCCHive UI 侧栏与活跃筛选同步可见，后续用 send_message 跟进\n${sentinelHint}`,
					},
				],
			};
		},
	);

	tool(
		"archive_session",
		"归档/恢复会话（协议 API 直达 Rust 单一数据源，UI 经 archived_changed 事件即时同步：侧栏隐藏、记录保留）",
		{
			session_id: z.string().describe("会话 ID"),
			archived: z.boolean().default(true).describe("true=归档，false=恢复到侧栏"),
		},
		async ({ session_id, archived }) => {
			await api("archive_set", { ids: [session_id], archived });
			return { content: [{ type: "text", text: `已${archived ? "归档" : "恢复到侧栏"}: ${session_id}` }] };
		},
	);

	tool(
		"session_status",
		"查会话进程状态（CCHive 拉起的进程：运行中/休眠倒计时/待权限）与活跃度（jsonl 15s 内有写入或 hook beacon 90s 内有打点=活跃，外部终端跑的 cc 也算）",
		{ session_id: z.string().describe("会话 ID") },
		async ({ session_id }) => {
			const meta = await api("find_session", { id: session_id });
			if (!meta || !meta.id) {
				return { content: [{ type: "text", text: `未找到会话 ${session_id}` }], isError: true };
			}
			const [statuses, active] = await Promise.all([
				api("statuses"),
				api("active", { files: [meta.file] }),
			]);
			// 进程注册表的 key 可能≠session_id（UI／create_session 新建的会话），二级回退按 live_sid 匹配
			const st =
				statuses.find((x) => x.key === session_id) ??
				statuses.find((x) => x.live_sid === session_id);
			const isActive = active.ids?.includes(session_id);
			const text = [
				`会话: ${meta.title}`,
				`活跃: ${isActive ? "🟢 是（写入/打点窗口内）" : "否"}`,
				st
					? `CCHive 进程: ${st.running ? `运行中（${st.kill_in_secs >= 0 ? `${Math.floor(st.kill_in_secs / 60)} 分后休眠` : st.pending_perms > 0 ? "等待权限" : "生成中"}）` : "未运行"}`
					: "CCHive 进程: 未运行",
			].join("\n");
			return { content: [{ type: "text", text }] };
		},
	);

	tool(
		"interrupt_session",
		"中断会话当前生成（优雅中断，进程保留可继续）",
		{ session_id: z.string().describe("会话 ID") },
		async ({ session_id }) => {
			await api("interrupt", { key: session_id });
			return { content: [{ type: "text", text: "已发送中断" }] };
		},
	);

	tool(
		"import_sessions",
		"按会话 ID 导入到 CCHive 侧栏（粘贴任意含 ID 的文本自动提取；已导入的跳过）",
		{ text: z.string().describe("含一个或多个会话 ID 的任意文本") },
		async ({ text }) => {
			const r = await api("import", { text });
			return {
				content: [{ type: "text", text: `导入成功 ${r.ok} 个${r.fail.length ? `；未找到 ${r.fail.length} 个: ${r.fail.join("、")}` : ""}` }],
			};
		},
	);

	tool(
		"subscribe_dir",
		"订阅项目目录：把指定 cwd 下的全部会话加入 CCHive 侧栏",
		{ cwd: z.string().describe("项目绝对路径（支持 ~ 开头）") },
		async ({ cwd }) => {
			const dir = cwd.replace(/^~(?=\/|$)/, homedir());
			const groups = await api("projects");
			const g = groups.find((x) => x.cwd === dir);
			if (!g) {
				return { content: [{ type: "text", text: `没有该目录的会话记录: ${dir}` }], isError: true };
			}
			await api("save_dir", { cwd: dir, sessionIds: g.sessions.filter((s) => !s.is_empty).map((s) => s.id) });
			return { content: [{ type: "text", text: `已订阅 ${dir}（${g.sessions.length} 个会话，空会话已排除）` }] };
		},
	);

	tool(
		"resync_subscriptions",
		"订阅白名单全量对账（断供修复）：把已订阅目录下磁盘存在、但侧栏漏登记的会话补回来。用于「会话 jsonl 在写、侧栏/list_sessions 看不到」——异机同步落地、应用停机期间新建、事件漏收都在这条修复范围内（显式取消过的会话也会重新出现）",
		{},
		async () => {
			const r = await api("resync_subscriptions");
			return {
				content: [{ type: "text", text: `对账完成：补进 ${r?.added ?? 0} 个会话（侧栏已刷新）` }],
			};
		},
	);

	tool(
		"trash_session",
		"删除会话到回收站（~/.Trash/cchive，7 天内可手动恢复，逾期自动彻底删除）",
		{ session_id: z.string().describe("会话 ID") },
		async ({ session_id }) => {
			const meta = await api("find_session", { id: session_id });
			if (!meta || !meta.file) {
				return { content: [{ type: "text", text: `未找到会话 ${session_id}` }], isError: true };
			}
			const n = await api("trash", { files: [meta.file] });
			return { content: [{ type: "text", text: n ? `已移入回收站: ${meta.title}` : "删除失败" }] };
		},
	);
}
