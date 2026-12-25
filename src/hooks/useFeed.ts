import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type Dispatch,
	type SetStateAction,
} from "react";
import type { SideGroup } from "@/components/Sidebar";

/** Rust side_groups/side_groups_fast 的载荷形状：归档拆分在协议层完成，
 * 前端零过滤——启动快照同样拆好，归档会话不再闪现 */
export interface SideData {
	groups: SideGroup[];
	archived: SessionMeta[];
	delegated: Record<string, DelegatedInfo>;
	/** 分发关联（子 sid → 主会话快照）；旧载荷缺省回退空表 */
	lineage?: Record<string, ParentLink>;
	/** 完成提醒集合（Rust set_watch 单一数据源的只读镜像）；旧载荷缺省空 */
	watch_sessions?: string[];
	watch_dirs?: string[];
}
import type {
	ActiveView,
	CcEvent,
	DelegatedInfo,
	OrphanStatus,
	ParentLink,
	ProcStatus,
	ProjectGroup,
	SessionMeta,
} from "@/lib/types";
import { call, sub } from "@/lib/ipc";
import { readCached } from "@/lib/remote-cache";

/**
 * 数据供给层：会话/侧栏数据 + 进程状态、jsonl 活跃、孤儿三组状态全部事件驱动
 * （proc_changed / activity_changed / store_changed / orphans_changed，Rust 侧
 * 状态跃迁点与目录监听广播），轮询退化为 60s 低频兜底 + focus/visibility 触发。
 * kill_in_secs 倒计时由快照到达时刻按本地时钟自算递减（每秒 tick 仅在
 * 有运行中会话时启用，纯本地无 invoke）。App 只消费。
 */
export function useFeed(
	view: ActiveView | null,
	setView: Dispatch<SetStateAction<ActiveView | null>>,
) {
	const [projects, setProjects] = useState<ProjectGroup[]>([]);
	const [groups, setGroups] = useState<SideGroup[]>([]);
	// 归档区数据源（Rust side_groups 拆好带回，与分组同一载荷同样新鲜）
	const [archivedSessions, setArchivedSessions] = useState<SessionMeta[]>([]);
	// 委托标记（sid → 设备）：随同一载荷带出，会话行徽标/入口态用
	const [delegatedSessions, setDelegatedSessions] = useState<
		Record<string, DelegatedInfo>
	>({});
	// 分发关联（子 sid → 主会话快照）：子会话顶部「来自主会话」跳转条用
	const [lineage, setLineage] = useState<Record<string, ParentLink>>({});
	// 完成提醒集合（会话级 sid / 目录级 cwd）：completion-notify 消费判定源
	const [watchSessions, setWatchSessions] = useState<Set<string>>(new Set());
	const [watchDirs, setWatchDirs] = useState<Set<string>>(new Set());
	const [statuses, setStatuses] = useState<ProcStatus[]>([]);
	// 崩溃/强退遗留的进程（凭 Rust 注册表 pid 找回）：跑完当前轮自然退出，
	// UI 回落「已休眠」后正常 resume
	const [orphans, setOrphans] = useState<OrphanStatus[]>([]);
	const [activeIds, setActiveIds] = useState<Set<string>>(new Set());
	// 各会话状态快照的到达时刻（本地时钟）：倒计时据此递减
	const snapAtRef = useRef(new Map<string, number>());
	// 本 hook 挂载时刻（冷启动竞态窗判据，见 refreshAll 的 setView 清洗）
	const bootedAtRef = useRef(Date.now());

	const refreshAll = useCallback(async () => {
		try {
			// 侧栏数据（白名单扫描 + meta 缓存 + 归档拆分）先到先渲染；全量 projects
			// 只喂目录选择弹窗，不阻塞侧栏——当前会话存在性判断同样只需订阅口径
			const d = await call<SideData>("side_groups");
			setGroups(d.groups);
			setArchivedSessions(d.archived);
			setDelegatedSessions(d.delegated ?? {});
			setLineage(d.lineage ?? {});
			setWatchSessions(new Set(d.watch_sessions ?? []));
			setWatchDirs(new Set(d.watch_dirs ?? []));
			setView((v) => {
				if (!v?.file) return v; // 新会话占位不受影响
				// 冷启动竞态窗：首 3s 内 side_groups 首返可能还是部分数据（白名单
				// 校准/磁盘扫描未完），此刻把 last-view 恢复中的 view 清掉＝消息流
				// 整树卸载重挂、滚动位置归零。真被删/移出的会话由 3s 后的下一轮
				// 刷新（60s 兜底/事件驱动）照常清洗
				if (Date.now() - bootedAtRef.current < 3000) return v;
				// 归档区打开的会话同样算存活：只看 groups 会把「点开归档会话」
				// 在下一轮刷新时清成空态（2026-12-13 修，侧栏归档行点击后
				// 数秒内右侧莫名回空）
				const alive =
					d.groups.some((g) => g.sessions.some((s) => s.file === v.file)) ||
					(d.archived ?? []).some((s) => s.file === v.file);
				return alive ? v : null;
			});
			call<ProjectGroup[]>("list_projects")
				.then((p) => setProjects(p ?? []))
				.catch((e) => console.error("projects scan failed", e));
		} catch (e) {
			console.error("scan failed", e);
		}
	}, [setView]);

	const refreshStatuses = useCallback(async () => {
		try {
			// ?? []：远程 op 名不匹配等场景可能 resolve undefined——下游
			// useMemo .find 直接炸（移动端首屏崩实录），数据层统一归一
			const ss = (await call<ProcStatus[]>("session_statuses")) ?? [];
			const now = Date.now();
			for (const s of ss) snapAtRef.current.set(s.key, now);
			setStatuses(ss);
		} catch {
			/* 兜底路径失败静默 */
		}
	}, []);

	const refreshOrphans = useCallback(() => {
		call<OrphanStatus[]>("orphan_statuses")
			.then((o) => setOrphans(o ?? []))
			.catch(() => {});
	}, []);

	// 初始快照 + 事件维护（事件丢失/错乱由 60s 兜底校正）
	useEffect(() => {
		// 断网重启秒出侧栏：上次 side_groups 缓存先铺（remote 断连降级缓存；
		// 桌面端无此键读取为 null 零开销）。不等网络——Mac 不可达时 fetch
		// 挂到 8s 超时才降级读缓存，这几秒侧栏不该空白（2026-10-14 诉求：
		// 离线也要立即看到会话树）。网络成功后 writeCached 更新、下次拉到覆盖
		const cached = readCached<SideData>("side");
		if (cached && (cached.groups?.length || cached.archived?.length)) {
			setGroups(cached.groups ?? []);
			setArchivedSessions(cached.archived ?? []);
			setDelegatedSessions(cached.delegated ?? {});
			setLineage(cached.lineage ?? {});
			setWatchSessions(new Set(cached.watch_sessions ?? []));
			setWatchDirs(new Set(cached.watch_dirs ?? []));
		}
		// 首屏秒渲染：磁盘 meta 快照（零文件 IO，归档已拆好）先把侧栏铺出来，
		// 新鲜数据由下方 refreshAll 白名单扫描跟上并替换；空快照（首启）跳过
		call<SideData>("side_groups_fast")
			.then((d) => {
				// 字段防御：远程/桌面载荷差异不下崩（undefined.length 同款崩法）
				if (d.groups?.length || d.archived?.length) {
					setGroups(d.groups ?? []);
					setArchivedSessions(d.archived ?? []);
					setDelegatedSessions(d.delegated ?? {});
					setLineage(d.lineage ?? {});
					setWatchSessions(new Set(d.watch_sessions ?? []));
					setWatchDirs(new Set(d.watch_dirs ?? []));
				}
			})
			.catch(() => {});
		refreshStatuses();
		refreshOrphans();
		const un = [
			sub<{ key: string; status: ProcStatus | null }>("proc_changed", ({ key, status }) => {
				if (status) {
					snapAtRef.current.set(key, Date.now());
					setStatuses((prev) => {
						// 同一进程换键（uuid→session_id）时顺带清掉旧键条目
						// （live_sid 为 null 的新进程不参与按 sid 去重）
						const live = status.live_sid;
						return [
							...prev.filter(
								(s) => s.key !== key && (live === null || s.live_sid !== live),
							),
							status,
						];
					});
				} else {
					snapAtRef.current.delete(key);
					setStatuses((prev) => prev.filter((s) => s.key !== key));
				}
			}),
			sub<{ stem: string; active: boolean }>("activity_changed", ({ stem, active }) => {
				setActiveIds((prev) => {
					if (prev.has(stem) === active) return prev;
					const next = new Set(prev);
					if (active) next.add(stem);
					else next.delete(stem);
					return next;
				});
			}),
			sub<OrphanStatus[]>("orphans_changed", (p) => setOrphans(p ?? [])),
			// jsonl 结构变化（新会话/删除/清理）：可见时立即重扫侧栏，
			// 不可见时留给 60s 兜底与 focus 触发（后台不烧全量扫描）
			sub("store_changed", () => {
				if (document.visibilityState === "visible") refreshAll();
			}),
			// 归档集合变更（UI/mcp 双入口统一 emit）：拆分口径在 Rust，重拉即同步；
			// 操作方另有乐观挪动，这里做校准（含不可见时的后台归档）
			sub("archived_changed", () => refreshAll()),
			// 完成提醒集合被外部通道（MCP/手机端 watch_set）改动：载荷直带新
			// 集合，本地即时校准（桌面菜单 toggle 时也收到，幂等无害）
			sub<{ sessions?: string[]; dirs?: string[] }>("watch_changed", (d) => {
				if (!d) return;
				setWatchSessions(new Set(d.sessions ?? []));
				setWatchDirs(new Set(d.dirs ?? []));
			}),
			// 委托标记变更（delegate/recall/delegated_set 统一 emit）：同款重拉校准
			sub("delegated_changed", () => refreshAll()),
			// respond_ask（ask.rs 属另一会话地盘）不后端广播挂起数变化：
			// 借它已有的 permission_cleared 事件拉一次全量快照兜住
			sub<CcEvent>("cc://evt", (p) => {
				if (p?.kind === "permission_cleared") refreshStatuses();
			}),
		];
		return () => un.forEach((f) => f.then((x) => x()));
	}, [refreshAll, refreshStatuses, refreshOrphans]);

	// 侧栏低频兜底：实时性由 store_changed 事件承担（focus/visibility 保留）
	useEffect(() => {
		const tick = () => {
			if (document.visibilityState === "visible") refreshAll();
		};
		const onFocus = () => refreshAll();
		const t = setInterval(tick, 60000);
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", tick);
		return () => {
			clearInterval(t);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [refreshAll]);

	// 进程状态 + 孤儿复查低频兜底（孤儿复查顺带清死进程出注册表）。
	// 隐藏窗不烧：可见才兜底，恢复可见/focus 立即补一次（写法同侧栏兜底）
	useEffect(() => {
		const tick = () => {
			if (document.visibilityState !== "visible") return;
			refreshStatuses();
			refreshOrphans();
		};
		const onFocus = () => {
			refreshStatuses();
			refreshOrphans();
		};
		const t = setInterval(tick, 60000);
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", tick);
		return () => {
			clearInterval(t);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [refreshStatuses, refreshOrphans]);

	// 活跃检测（Rust 侧滞回：15s 写入判活 + 60s 保持，覆盖长工具执行间隙）。
	// 实时点亮/熄灭由 activity_changed 事件维护，这里只做 60s 兜底校正；
	// 隐藏窗不查（绿点不可见，白 invoke），恢复可见/focus 立即补一次
	const groupFiles = useMemo(
		() => groups.flatMap((g) => g.sessions.map((s) => s.file)),
		[groups],
	);
	useEffect(() => {
		if (!groupFiles.length) return;
		const pull = () => {
			if (document.visibilityState !== "visible") return;
			call<string[]>("active_sessions", { files: groupFiles })
				.then((ids) => setActiveIds(new Set(ids)))
				.catch(() => {});
		};
		pull();
		const onFocus = () => pull();
		const t = setInterval(pull, 60000);
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", pull);
		return () => {
			clearInterval(t);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", pull);
		};
	}, [groupFiles]);

	// 倒计时滴答：仅存在运行中会话时启用（本地时钟，无 invoke）
	const [nowMs, setNowMs] = useState(() => Date.now());
	useEffect(() => {
		if (!statuses.some((s) => s.running && s.pending_perms === 0)) return;
		const t = setInterval(() => setNowMs(Date.now()), 1000);
		return () => clearInterval(t);
	}, [statuses]);

	// 侧栏绿点：本 UI 进程 ∪ jsonl 活跃（覆盖外部终端与孤儿）
	const runningKeys = useMemo(
		() =>
			new Set([
				...statuses.filter((s) => s.running).map((s) => s.key),
				...activeIds,
			]),
		[statuses, activeIds],
	);
	// kill_in_secs 按快照时刻流逝自算（快照不再每 3s 刷新，倒计时仍要流动）
	const currentStatus = useMemo(() => {
		const raw = statuses.find((s) => s.key === view?.key && s.running) ?? null;
		if (!raw || raw.kill_in_secs < 0) return raw; // 等待确认无倒计时
		const elapsed = Math.floor((nowMs - (snapAtRef.current.get(raw.key) ?? nowMs)) / 1000);
		return { ...raw, kill_in_secs: raw.kill_in_secs - elapsed };
	}, [statuses, view, nowMs]);
	const currentOrphan = useMemo(
		() => orphans.find((o) => o.sid && o.sid === (view?.sessionId ?? view?.key)) ?? null,
		[orphans, view],
	);

	/** 完成提醒打/清（协议层 set_watch：返回新集合校准本地态，单一数据源在 Rust） */
	const toggleWatch = useCallback(
		(kind: "session" | "dir", value: string, on: boolean) => {
			call<{ sessions?: string[]; dirs?: string[] }>("set_watch", { kind, value, on })
				.then((d) => {
					setWatchSessions(new Set(d.sessions ?? []));
					setWatchDirs(new Set(d.dirs ?? []));
				})
				.catch(() => {}); // 失败静默：本地态保持原样，下次载荷校准
		},
		[],
	);

	return {
		projects,
		groups,
		archivedSessions,
		delegatedSessions,
		lineage,
		watchSessions,
		watchDirs,
		toggleWatch,
		// 归档乐观挪动用（useArchived 写侧直改，事件重扫随后校准）
		setGroups,
		setArchivedSessions,
		refreshAll,
		statuses,
		orphans,
		activeIds,
		runningKeys,
		currentStatus,
		currentOrphan,
	};
}
