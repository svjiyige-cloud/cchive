/**
 * 断连本地优先缓存（remote 模式，2026-10-14 用户诉求）：全量标题列表
 * （side_groups*，整表替换——权威源删除的会话下次拉到新表自然消失，不留
 * 僵尸）+ 打开过的会话内容（read_session 按 file 键，LRU 限 8 条防撑爆
 * localStorage）。断连时 post 失败降级读缓存——电脑没开也能看标题与打开
 * 过的会话；与 Agent 对话仍需网络，不在缓存范围。
 */

const CACHE_PREFIX = "cchive-rc:";
const SESSION_CACHE_MAX = 8;

export function cacheKey(op: string, args: Record<string, unknown>): string | null {
	if (op === "side_groups" || op === "side_groups_fast") return "side";
	if (op === "read_session" && typeof args.file === "string") return `session:${args.file}`;
	return null;
}

interface CacheEntry<T> {
	t: number;
	d: T;
}

export function readCached<T>(key: string): T | null {
	try {
		const raw = localStorage.getItem(CACHE_PREFIX + key);
		if (!raw) return null;
		return (JSON.parse(raw) as CacheEntry<T>).d;
	} catch {
		return null;
	}
}

/** 写缓存：QuotaExceeded 时淘汰最旧的 session 条目重试一次（side 条不淘汰
 *  ——标题列表是断连时最后的家底） */
export function writeCached(key: string, data: unknown): void {
	const entry = JSON.stringify({ t: Date.now(), d: data });
	try {
		localStorage.setItem(CACHE_PREFIX + key, entry);
	} catch {
		const keys: Array<[string, number]> = [];
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i);
			if (k?.startsWith(`${CACHE_PREFIX}session:`)) {
				try {
					keys.push([k, (JSON.parse(localStorage.getItem(k) ?? "{}") as CacheEntry<unknown>).t ?? 0]);
				} catch { /* 坏条目一并列入淘汰 */ }
			}
		}
		keys.sort((a, b) => a[1] - b[1]);
		for (const [k] of keys.slice(0, Math.ceil(keys.length / 2))) localStorage.removeItem(k);
		try {
			localStorage.setItem(CACHE_PREFIX + key, entry);
		} catch {
			/* 还溢出就放弃本条（下次成功再试） */
		}
	}
	// session 条目超出 LRU 上限：淘汰最旧的
	if (key.startsWith("session:")) {
		const all: Array<[string, number]> = [];
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i);
			if (k?.startsWith(`${CACHE_PREFIX}session:`) && k !== CACHE_PREFIX + key) {
				try {
					all.push([k, (JSON.parse(localStorage.getItem(k) ?? "{}") as CacheEntry<unknown>).t ?? 0]);
				} catch { all.push([k, 0]); }
			}
		}
		if (all.length >= SESSION_CACHE_MAX) {
			all.sort((a, b) => a[1] - b[1]);
			for (const [k] of all.slice(0, all.length - SESSION_CACHE_MAX + 1)) localStorage.removeItem(k);
		}
	}
}
