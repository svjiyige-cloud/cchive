/**
 * 侧栏目录多选聚合（自定义目录）套件：
 * - AggregateEntry：搜索过滤态的一键入口（全选当前过滤到的目录，零跳转）
 * - SelectBar：多选底栏（计数／全选／命名／聚合／取消；同名＝并入成员目录）
 * - DirSelectBar：底栏接线封装（全选判定与勾选集合操作在内部）
 * 聚合单位是目录组：勾选集合存目录 cwd。
 */
import { Boxes, ListChecks, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SideGroup } from "@/components/Sidebar";

/** 当前列表（含搜索过滤）里可选的目录 cwd：订阅组与独立导入组都可选；
 *  目录视图组选其子目录；smart 组不可选。搜索态只选 **cwd 含搜索词** 的组
 *  （用户定案：聚合目录名命中搜索词的那些，不是会话标题碰巧命中的组） */
export function selectableCwdsOf(groups: SideGroup[], k: string): string[] {
	const q = k.trim().toLowerCase();
	return groups.flatMap((g) => {
		if (g.kind === "smart") return [];
		if (q && !g.cwd.toLowerCase().includes(q)) return [];
		return g.children?.length ? g.children.map((c) => c.cwd) : [g.cwd];
	});
}

/** 搜索过滤态聚合入口：结果区顶部一键全选进多选。
 *  目录名单直接亮出来（basename 小 chip）——「聚合这 3 个」是哪 3 个
 *  一眼可见，不用点了才知道（2026-10-20 用户定案） */
export function AggregateEntry({ cwds, onClick }: { cwds: string[]; onClick: () => void }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="mb-1 w-full rounded-xl bg-sidebar-accent/60 px-2.5 py-1.5 text-left hover:bg-sidebar-accent"
		>
			<span className="flex w-full items-center gap-2 text-[0.95em] text-muted-foreground">
				<Boxes className="size-[1.05em] shrink-0" />
				<span className="truncate">聚合这 {cwds.length} 个目录到自定义目录…</span>
			</span>
			<span className="mt-1 flex w-full flex-wrap gap-1">
				{cwds.map((c) => (
					<span
						key={c}
						className="max-w-full truncate rounded-md border border-sidebar-border bg-background/50 px-1.5 py-0.5 text-[0.82em] text-muted-foreground/70"
						title={c}
					>
						{c.split("/").pop() || c}
					</span>
				))}
			</span>
		</button>
	);
}

function SelectBar({
	count,
	allPicked,
	name,
	onName,
	onToggleAll,
	onAggregate,
	onCancel,
}: {
	count: number;
	/** 当前列表（含搜索过滤）的目录已全部勾选 */
	allPicked: boolean;
	name: string;
	onName: (v: string) => void;
	onToggleAll: () => void;
	onAggregate: () => void;
	onCancel: () => void;
}) {
	const ok = count > 0 && name.trim().length > 0;
	return (
		<div className="sticky bottom-0 z-10 mt-2 flex items-center gap-1.5 rounded-xl bg-card p-1.5 shadow-lg ring-1 ring-border/70">
			<button
				type="button"
				title="全选当前列表（搜索态＝聚合全部搜到的目录）"
				onClick={onToggleAll}
				className={cn(
					"flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 text-[0.9em] hover:bg-muted",
					allPicked ? "text-primary" : "text-muted-foreground",
				)}
			>
				<ListChecks className="size-[1em]" />
				全选
			</button>
			<span className="shrink-0 text-[0.88em] text-muted-foreground tabular-nums">
				{count > 0 ? `已选 ${count}` : "未选"}
			</span>
			<input
				value={name}
				onChange={(e) => onName(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && ok) onAggregate();
				}}
				placeholder="自定义目录名"
				className="h-7 min-w-0 flex-1 rounded-lg bg-background px-2 text-[0.92em] outline-none ring-1 ring-border focus:ring-primary/60"
			/>
			<button
				type="button"
				disabled={!ok}
				onClick={onAggregate}
				className="shrink-0 rounded-lg bg-primary px-2 py-1 text-[0.9em] font-medium text-primary-foreground disabled:opacity-40"
			>
				聚合
			</button>
			<button
				type="button"
				title="退出多选"
				onClick={onCancel}
				className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted"
			>
				<X className="size-[0.95em]" />
			</button>
		</div>
	);
}

/** 聚合坞（Sidebar 挂载）：搜索过滤态的入口按钮＋多选态底栏一体。
 *  入口＝一键全选当前过滤到的目录（cwd 含搜索词）进多选，零跳转搜完即聚合 */
export function AggregateDock({
	k,
	initialName,
	cwds,
	selMode,
	selIds,
	setSelIds,
	name,
	onName,
	enterSel,
	onAggregate,
	onCancel,
}: {
	/** 搜索关键词（空＝非搜索态，不出入口按钮） */
	k: string;
	/** 目录名预填（原始搜索词——大小写保留，k 已小写化） */
	initialName: string;
	/** 当前可选目录（含过滤口径；入口计数与勾选集合同源） */
	cwds: string[];
	selMode: boolean;
	selIds: ReadonlySet<string>;
	setSelIds: (s: Set<string>) => void;
	name: string;
	onName: (v: string) => void;
	/** 进多选（入口按钮与三点菜单共用；可选预置勾选集） */
	enterSel: (preset?: Set<string>) => void;
	onAggregate: (name: string, dirs: string[]) => void;
	onCancel: () => void;
}) {
	return (
		<>
			{k && !selMode && cwds.length > 0 && (
				<AggregateEntry
					cwds={cwds}
					onClick={() => {
						// 先 enterSel（内部会清空命名），再预填搜索词压住——
						// 搜 hugeicons → 命名框默认 hugeicons，直接回车即成
						enterSel(new Set(cwds));
						if (initialName.trim()) onName(initialName.trim());
					}}
				/>
			)}
			{selMode && (
				<DirSelectBar
					selIds={selIds}
					setSelIds={setSelIds}
					name={name}
					onName={onName}
					cwds={cwds}
					onAggregate={onAggregate}
					onCancel={onCancel}
				/>
			)}
		</>
	);
}

/** 底栏接线封装：全选判定／集合操作内聚，Sidebar 只传状态与收尾 */
export function DirSelectBar({
	selIds,
	setSelIds,
	name,
	onName,
	cwds,
	onAggregate,
	onCancel,
}: {
	selIds: ReadonlySet<string>;
	setSelIds: (s: Set<string>) => void;
	name: string;
	onName: (v: string) => void;
	cwds: string[];
	/** 命名聚合收尾（Sidebar 负责 toast 与退出多选态） */
	onAggregate: (name: string, dirs: string[]) => void;
	onCancel: () => void;
}) {
	const all = cwds.length > 0 && cwds.every((c) => selIds.has(c));
	return (
		<SelectBar
			count={selIds.size}
			allPicked={all}
			name={name}
			onName={onName}
			onToggleAll={() => setSelIds(all ? new Set() : new Set(cwds))}
			onAggregate={() => onAggregate(name.trim(), [...selIds])}
			onCancel={onCancel}
		/>
	);
}
