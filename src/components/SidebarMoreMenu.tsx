/**
 * 侧栏三点菜单（搜索行尾、活跃过滤按钮右侧）：承载列表级批量操作。
 * 动作以数据数组注入（handlers 由 Sidebar 组装，折叠态归它管），
 * 后续加操作只需在组装处添一项，菜单本体不动
 */
import { Ellipsis } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useT } from "@/i18n";

export interface SidebarAction {
	id: string;
	icon: LucideIcon;
	label: string;
	/** 第二行小字说明（同一菜单项内换行显示），如「外出工作台／云端直连」 */
	desc?: string;
	onSelect: () => void;
}

export default function SidebarMoreMenu({ actions }: { actions: SidebarAction[] }) {
	const { t } = useT();
	if (!actions.length) return null;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={(props) => (
					<button
						{...props}
						type="button"
						title={t("common.moreActions")}
						// 与同行活跃过滤按钮同款胶囊样式（items-stretch 拉齐高度）
						className="flex shrink-0 items-center justify-center rounded-xl border border-sidebar-border bg-sidebar-accent/40 px-2 text-muted-foreground transition-colors hover:text-foreground"
					>
						<Ellipsis className="size-[1.05em]" />
					</button>
				)}
			/>
			<DropdownMenuContent align="end">
				{actions.map((a) => {
					const Icon = a.icon;
					return (
						<DropdownMenuItem key={a.id} onClick={a.onSelect}>
							<Icon />
							<span className="flex min-w-0 flex-col">
								{a.label}
								{a.desc && (
									<span className="text-[11px] leading-tight text-muted-foreground/70">{a.desc}</span>
								)}
							</span>
						</DropdownMenuItem>
					);
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
