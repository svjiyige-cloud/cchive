/**
 * 活跃层入口（tools 编排）：工具按域拆到 tools/{sessions,devices,misc}.ts，
 * 共享 helper 在 core.ts。loader.ts 只调这里。
 */
import type { ToolCtx } from "./types.js";
import { createCore } from "./core.js";
import { register as registerSessions } from "./tools/sessions.js";
import { register as registerDevices } from "./tools/devices.js";
import { register as registerMisc } from "./tools/misc.js";

export function register(_server: unknown, ctx: ToolCtx): void {
	const core = createCore(ctx);
	registerSessions(core);
	registerDevices(core);
	registerMisc(core);
}
