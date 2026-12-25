/** 侧栏会话的设备归属判定（从 SideGroupItem 抽出共用）：
 * - munge／deviceName 是 Rust 侧 munge_cwd／device_label 的前端镜像，仅平铺／
 *   子目录态行首图标判定用；分组与设备段判定以 Rust 输出为准，不在此重造
 * - deviceMapOf 给无组上下文的会话列表（最近活跃伴生区）用：id → 设备名，
 *   优先吃 Rust 设备段（权威），缺省回落 munge 启发式 */
import type { SideGroup } from "@/components/Sidebar";

/** 非 ASCII 字母数字一律转 '-'（与 Rust munge_cwd 同规则） */
export const munge = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");

/** 路由判定会话目录（Rust store::ROUTE_JUDGE_CWD 的前端镜像）：collector-router
 *  每批判定跑 claude -p 的 cwd，会话经 session-sync 从 hosta 拉回 */
export const ROUTE_JUDGE_CWD = "/home/user/collector-router";

/** cwd 是否本机（Rust grouping::cwd_is_local 的前端镜像）：Mac 上本机路径
 *  一律在 /Users/<user> 下；/home/user/… 等是 session-sync 拉回的异机会话，
 *  在任何组里都不能显示成 mac 图标（隐式判定目录的组 cwd 本身就在云端） */
export const isLocalCwd = (cwd: string) => cwd.startsWith("/Users/");

/** 异机 cwd → 可读设备名（/home|/Users 取用户段，其余取首段） */
export const deviceName = (cwd: string) => {
	const [a, b] = cwd.replace(/^\//, "").split("/");
	if ((a === "home" || a === "Users") && b) return b;
	if (a) return a;
	return "异机";
};

/** 会话 id → 设备归属（"local"＝本机，其余＝异机设备名；缺条目＝未知，调用方按本机渲染） */
export const deviceMapOf = (groups: SideGroup[]) => {
	const m = new Map<string, string>();
	for (const g of groups) {
		// Rust split_devices 输出优先（设备段判定权威）
		for (const d of g.devices ?? [])
			for (const s of d.sessions) m.set(s.id, d.local ? "local" : d.device);
		// 未入设备段的平铺会话：munge 比对组 cwd 启发式判本机/异机
		for (const s of g.sessions)
			if (!m.has(s.id))
				m.set(s.id, isLocalCwd(s.cwd) ? "local" : deviceName(s.cwd));
	}
	return m;
};
