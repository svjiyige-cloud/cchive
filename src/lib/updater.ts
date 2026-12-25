/**
 * 应用更新前端薄层：状态单一来源在 Rust（src-tauri/src/updater.rs 的状态机），
 * 这里只做两件事——启动时拉一次快照（updater_status／远程 app_info op）、
 * 订阅 updater_changed 广播（桌面 listen／远程 SSE 桥同构转发），向组件回放。
 * 检查／下载／安装全部在 Rust 侧完成：前端零轮询、零本地进度状态。
 */
import { call, sub } from "@/lib/ipc";

/** Rust UpdateState 的序列化镜像（camelCase，契约由 Rust 单测钉死） */
export interface UpdateState {
	current: string;
	status: string;
	latest: string | null;
	notes: string | null;
	downloaded: number;
	total: number;
	error: string | null;
	checkedAt: number;
}

let last: UpdateState | null = null;
let started = false;
const listeners = new Set<(s: UpdateState | null) => void>();

async function start() {
	if (started) return;
	started = true;
	try {
		last = await call<UpdateState>("updater_status");
	} catch {
		/* 旧桌面端无此 op／浏览器 dev：保持 null，组件按未检查态展示 */
	}
	for (const cb of [...listeners]) cb(last);
	try {
		await sub<UpdateState>("updater_changed", (s) => {
			last = s;
			for (const cb of [...listeners]) cb(s);
		});
	} catch {
		/* 订阅失败静默（同上） */
	}
}

/** 订阅更新状态（立即回放当前快照；null＝尚无信息） */
export function onUpdate(cb: (s: UpdateState | null) => void): () => void {
	listeners.add(cb);
	void start();
	cb(last);
	return () => listeners.delete(cb);
}

/** 是否存在待处理的新版本（设置图标红点等提示判定） */
export function hasNewVersion(s: UpdateState | null): boolean {
	return !!s && ["available", "downloading", "ready", "installing"].includes(s.status);
}
