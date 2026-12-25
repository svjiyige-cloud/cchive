import { useEffect, useRef, useState, type RefObject } from "react";
import { sub } from "@/lib/ipc";
import { chimeDone } from "@/lib/chime";
import type { SideGroup } from "@/components/Sidebar";

/** 一条完成提醒（completion-notify 消费产物）：meta 是触发时刻从侧栏
 *  拍平找到的会话快照——跳转按钮直接用，找不到（未订阅/已删）为 null */
export interface WatchNotice {
	id: string;
	sid: string;
	cwd: string;
	device: string;
	task: string | null;
	subtype: string | null;
	at: number;
	meta: { id: string; file: string; cwd: string; title: string } | null;
}

interface Opts {
	watchSessions: Set<string>;
	watchDirs: Set<string>;
	viewKeyRef: RefObject<string | null>;
	groups: SideGroup[];
}

/** 同时保留的通知条数上限（超出挤掉最旧） */
const MAX_NOTICES = 5;
/** 通知条存活时长（ms）：过期自动消失，跳转按钮在期间有效 */
const TTL_MS = 15_000;
/** 事件去重键上限（远端 flusher 幂等重推 / SSE 重连重放防重复响铃） */
const SEEN_MAX = 64;

function normDir(cwd: string): string {
	return cwd.replace(/\/+$/, "");
}

/** 目录命中（目录树语义）：watch 目录本身或其子目录下的会话都算——
 *  目录视图组头挂的是父目录，完成事件里的 cwd 是会话实际所在子目录，
 *  精确匹配会漏；「目录下任意一个会话」按前缀连带 */
function dirHit(cwd: string, watchDirs: Iterable<string>): boolean {
	if (!cwd) return false;
	for (const d of watchDirs) {
		const n = normDir(d);
		if (n && (cwd === n || cwd.startsWith(n + "/"))) return true;
	}
	return false;
}

/** 完成提醒消费层：Rust completion-notify 事件（本机 emit 与远端 accept_remote
 *  的统一通道）→ watch 集合命中 → 响铃 + 通知条。当前正在看的会话不提醒
 *  （盯着看时横幅纯噪音）；只认 kind=turn（「活干完了」；exit 是进程收场
 *  兜底，轮次边界必然先到过 turn） */
export function useWatchNotice(o: Opts) {
	const [notices, setNotices] = useState<WatchNotice[]>([]);
	// 事件去重：ts+kind+sid 组合键（与 Rust 事件文件名同口径，重推同名）
	const seenRef = useRef<Set<string>>(new Set());
	// 最新 watch 集/侧栏数据经 ref 进 sub 闭包（handler 只挂一次）
	const watchRef = useRef(o);
	watchRef.current = o;

	useEffect(() => {
		const un = sub<Record<string, unknown>>("completion-notify", (ev) => {
			if (!ev || ev.kind !== "turn") return;
			const sid = ev.sid as string;
			const ts = ev.ts as number;
			if (!sid || !ts) return;
			// 去重（重推/重放）：见过即弃
			const key = `${ts}-${ev.kind}-${sid}`;
			const seen = seenRef.current;
			if (seen.has(key)) return;
			seen.add(key);
			if (seen.size > SEEN_MAX) {
				// 旧键淘汰：Set 迭代序＝插入序，删最早的
				for (const k of seen) {
					seen.delete(k);
					break;
				}
			}
			const w = watchRef.current;
			const cwd = normDir(String(ev.cwd ?? ""));
			const hit = w.watchSessions.has(sid) || dirHit(cwd, w.watchDirs);
			if (!hit) return;
			// 正在看的会话不提醒：完成就发生在眼前
			if (sid === w.viewKeyRef.current) return;
			// 跳转快照：侧栏拍平找（远端会话也在 groups 混排里）
			let meta: WatchNotice["meta"] = null;
			for (const g of w.groups) {
				const s = g.sessions.find((x) => x.id === sid);
				if (s) {
					meta = { id: s.id, file: s.file, cwd: s.cwd, title: s.title };
					break;
				}
			}
			const notice: WatchNotice = {
				id: key,
				sid,
				cwd: String(ev.cwd ?? ""),
				device: String(ev.device ?? ""),
				task: (ev.task as string) ?? null,
				subtype: (ev.subtype as string) ?? null,
				at: Date.now(),
				meta,
			};
			chimeDone();
			setNotices((prev) => [...prev.slice(-(MAX_NOTICES - 1)), notice]);
			// 到期自动消失（per-notice 定时，dismiss/跳转提前清也无害）
			window.setTimeout(() => {
				setNotices((prev) => prev.filter((n) => n.id !== key));
			}, TTL_MS);
		});
		return () => {
			un.then((f) => f());
		};
	}, []);

	const dismiss = (id: string) => setNotices((prev) => prev.filter((n) => n.id !== id));
	return { notices, dismiss };
}
