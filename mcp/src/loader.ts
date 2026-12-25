/**
 * 活跃层入口（与 unified-collector 同构）。
 *
 * **这个文件及其整棵依赖树是给 Agent 即时重构用的**：工具不好用 / 缺能力 /
 * 数据层要优化，直接改 src 下任何文件，然后调 `reload` 工具热加载（同会话
 * 生效，广播 tools/list_changed）。src/index.ts 是稳定层（server / stdio /
 * reload 本体 / 自更新加载），动它需新会话。
 *
 * 约定：
 *   1. 导出 register(server, ctx)；工具一律经 ctx.tool 注册——ctx.tool 记录
 *      工具句柄，reload 才能先卸旧集再挂新集（SDK 同名重注册会抛错）。
 *   2. 模块级状态随热替换重置；跨 reload 要存活的状态挂稳定层 ctx 或
 *      globalThis。
 *   3. HTTP 通道（http.ts）与自更新（updater.ts）都在活跃层，整图热替换
 *      一并换新。
 */
import { api, apiDev } from "./http.js";
import { register as registerTools } from "./tools.js";
import type { ToolCtx } from "./types.js";
import { ensureSelfUpdate } from "./updater.js";

export function register(server: unknown, ctx: ToolCtx): void {
	// 统一异常兜底：handler 抛异常时带栈返回（此前裸抛只透出 message，
	// 服务异常期工具崩过，栈全丢无法定位）。
	const safeCtx: ToolCtx = {
		...ctx,
		api,
		apiDev,
		tool: (name, desc, schema, cb) =>
			ctx.tool(name, desc, schema, (async (...args: any[]) => {
				try {
					return await cb(...args);
				} catch (e) {
					const st = e instanceof Error ? (e.stack ?? e.message) : String(e);
					return {
						content: [
							{ type: "text" as const, text: `Error: 工具内部错误（${name}）：\n${st}` },
						],
						isError: true,
					};
				}
			}) as (...args: any[]) => any),
	};
	registerTools(server, safeCtx);
	// 自更新循环：启动 15s 后首查 + 30min 复查，失败静默冷却。reload 换图
	// 自动重挂（globalThis 计时器先清旧的）。
	ensureSelfUpdate(safeCtx);
}
