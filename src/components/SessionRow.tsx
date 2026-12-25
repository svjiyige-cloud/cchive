/**
 * 侧栏会话行（从 Sidebar 拆出）：标题＋设备图标＋运行绿点＋委托徽标＋hover 快捷归档。
 * 路由判定会话（s.judge）在活跃绿点之后带路由指示——绿点永远紧跟设备图标，跨行对齐；
 * 路由派发会话（s.dispatch）同位置用 Send 图标，与判定会话的 Route 明确区分。
 * hover 显隐走指针事件驱动（规避 WKWebView :hover 粘滞），触摸端时间常显。
 * 行首图标按设备归属：本机 Laptop、异机同步 Cloud（设备段/平铺态由调用方判定传入）。
 */
import { Archive, Bell, Cloud, Laptop, Route, Send } from "lucide-react";
import { useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import { cn, relativeTime } from "@/lib/utils";
import type { SessionMeta } from "@/lib/types";

interface Props {
	s: SessionMeta;
	active: boolean;
	running: boolean;
	hovered: boolean;
	/** 上下文菜单预选中态（搜索跳转等） */
	selected: boolean;
	delegated: boolean;
	/** 完成提醒已挂（右键菜单设置的 watch 会话）：行尾小铃铛常驻提示 */
	watched?: boolean;
	/** 设备归属："local"＝本机，其他＝异机设备名（缺省按本机渲染） */
	device?: string;
	onHover: Dispatch<SetStateAction<string | null>>;
	onSelect: (m: { id: string; file: string; cwd: string; title: string }) => void;
	onCtx: (x: number, y: number, s: SessionMeta, running: boolean) => void;
	onArchive: (id: string) => void;
}

export default function SessionRow({
	s,
	active,
	running,
	hovered,
	selected,
	delegated,
	watched,
	device = "local",
	onHover,
	onSelect,
	onCtx,
	onArchive,
}: Props) {
	const local = device === "local";
	const pick = () => onSelect({ id: s.id, file: s.file, cwd: s.cwd, title: s.title });
	// 鼠标按下即切换（触摸/键盘仍走 click）：侧栏按活跃度实时重排，行在两个
	// 指针事件之间被移走/换位时，浏览器把 click 改派到共同祖先——行上的
	// onClick 收不到，表现为「点了没反应」（2026-12-13 用户反馈）。按下即选
	// 不受后续重排影响，与原生列表（Finder）一致；mousedown 后的 click 由
	// 标记吞掉防重复调用。触摸端不能在 pointerdown 选——那会把滚动手势
	// 误当点击。
	const mousePicked = useRef(false);
	return (
		<div
			data-ses-id={s.id}
			className={cn(
				"relative",
				active
					? "bg-sidebar-accent text-sidebar-accent-foreground"
					: selected
						? "bg-sidebar-accent/80"
						: "hover:bg-sidebar-accent/60",
				"rounded-lg transition-colors",
			)}
			onMouseEnter={() => onHover(s.id)}
			onMouseLeave={() => onHover((h) => (h === s.id ? null : h))}
		>
			<button
				type="button"
				// 异机行 hover 出设备名 tooltip（本机行不加，避免整列常驻悬停文本）
				title={local ? undefined : `${s.title}（${device} · 异机同步）`}
				onPointerDown={(e) => {
					if (e.pointerType !== "mouse" || e.button !== 0) return;
					mousePicked.current = true;
					pick();
				}}
				onClick={() => {
					// 鼠标路径已在 pointerdown 选中：吞掉紧随的 click 防重复；
					// 触摸／键盘（Enter 触发 click）没有 pointerdown 标记，照常选
					if (mousePicked.current) {
						mousePicked.current = false;
						return;
					}
					pick();
				}}
				onContextMenu={(e) => {
					e.preventDefault();
					onCtx(e.clientX, e.clientY, s, running);
				}}
				className="flex w-full items-center gap-2 rounded-lg py-1.5 pr-2 pl-7 text-left"
			>
				{local ? (
					<Laptop
						className={cn(
							// 与路由指示/活跃点同一套光学对齐（行盒中心 ≠ 文字墨迹中心）
							"size-[0.95em] shrink-0 translate-y-[0.045em]",
							active ? "text-foreground" : "text-muted-foreground/70",
						)}
					/>
				) : (
					<Cloud
						className={cn(
							"size-[0.95em] shrink-0 translate-y-[0.045em]",
							active ? "text-foreground" : "text-muted-foreground/70",
						)}
						aria-label={`${device}（异机同步会话）`}
					/>
				)}
				{running && (
					// 光学对齐：flex 居中对的是行盒中心，文字的墨迹中心比行盒中心低
					// 约 0.5–0.7px（中文更明显）——圆点类小元素下移 0.045em 补偿，
					// em 单位随字号/缩放同步，不飘
					<span className="relative flex size-1.5 shrink-0 translate-y-[0.045em]">
						<span className="cc-ping absolute inline-flex size-1.5 rounded-full bg-emerald-500" />
						<span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
					</span>
				)}
				{s.judge && (
					// 路由判定会话指示：排在活跃绿点之后（绿点永远紧跟设备图标，
					// 与其他会话行对齐），图标轻量不挤标题
					<span
						title="路由判定会话（collector-router 每批判定）"
						className="flex shrink-0 translate-y-[0.045em] items-center"
					>
						<Route
							className="size-[0.95em] text-violet-600 dark:text-violet-400"
							aria-label="路由判定会话"
						/>
					</span>
				)}
				{s.dispatch && (
					// 路由派发会话指示：与判定会话同槽位、不同图标与配色
					// （Route 紫 / Send 天蓝），一眼分得清「统筹判定」和「派出去干活」
					<span
						title="路由派发会话（collector-router 派发的执行任务）"
						className="flex shrink-0 translate-y-[0.045em] items-center"
					>
						<Send
							className="size-[0.95em] text-sky-600 dark:text-sky-400"
							aria-label="路由派发会话"
						/>
					</span>
				)}
				<span
					className={cn(
						"flex-1 truncate text-[1em]",
						active ? "font-medium" : "text-sidebar-foreground",
					)}
				>
					{s.title}
				</span>
				{delegated && (
					<Cloud
						className="size-3 shrink-0 text-muted-foreground/70"
						aria-label="已委托到远端设备"
					/>
				)}
				{watched && (
					// 完成提醒（右键菜单挂的 watch）：amber 小铃铛，完成响铃前常驻可见
					<Bell
						className="size-3 shrink-0 text-amber-600/80 dark:text-amber-400/80"
						aria-label="完成时提醒"
					/>
				)}
				<span
					className={cn(
						"shrink-0 pr-4 text-[0.88em] text-muted-foreground/80 tabular-nums",
						// 不能用 opacity-0 淡出：WKWebView 的 opacity 走合成层，重绘随机不生效
						// （图标条件渲染可靠而时间未隐 → 重叠）。visibility 走标准 paint，
						// 稳定且保布局占位，标题截断位置不跳
						hovered && "invisible",
						// 触摸端无 hover：常显时间（touch-keep 盖掉上面的 invisible）
						"touch-keep",
					)}
				>
					{relativeTime(s.last_active * 1000)}
				</span>
			</button>
			{hovered && (
				<button
					type="button"
					title="归档（侧栏隐藏，记录保留）"
					onClick={(e) => {
						e.stopPropagation();
						onArchive(s.id);
					}}
					className="absolute top-1/2 right-[30px] -translate-y-1/2 rounded-md p-0.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
				>
					<Archive className="size-[0.85em]" />
				</button>
			)}
		</div>
	);
}
