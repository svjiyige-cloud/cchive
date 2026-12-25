/**
 * 活跃层与稳定层之间的类型契约（纯类型，编译后擦除——稳定层 import type
 * 不产生运行时依赖，符合「稳定层不静态 import 业务模块」的边界）。
 */
export interface ToolCtx {
	/** 注册一个工具：稳定层记录句柄，reload 先卸旧集再挂新集。 */
	tool: (
		name: string,
		desc: string,
		schema: unknown,
		handler: (...args: any[]) => any,
	) => any;
	/** 生产实例通道（~/.cache/cchive/port）；活跃层 loader 注入。 */
	api?: (op: string, args?: Record<string, unknown>) => Promise<any>;
	/** tauri dev 实例通道（~/.cache/cchive/port-dev）；活跃层 loader 注入。 */
	apiDev?: (op: string, args?: Record<string, unknown>) => Promise<any>;
	/** 本包信息（自更新比较基线；稳定层注入，热图里拿到的仍是稳定层版本号）。 */
	pkg?: { root: string; version: string };
	/** 自更新热替换：装好版本目录后由稳定层加载其 dist/loader.js。 */
	applyUpdate?: (dir: string) => Promise<number>;
	/** 会话结束释放钩子（当前无持有资源，留作扩展）。 */
	shutdown?: () => Promise<void>;
}
