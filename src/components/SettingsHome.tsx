/**
 * 设置目录层（collector 同款单壳两级视图的第一级，2026-10-14）：
 * 分组列表（图标＋名称＋简述）→ 点进分组页（SettingsDialog 内切换）。
 * 有可用更新时顶部常驻更新横幅（点击直达更新弹窗——自动弹窗被「稍后」
 * 拒绝后的常驻提醒通道，与设置图标红点同源）。
 */
import { Activity, Bot, ChevronRight, Eye, FolderPlus, Keyboard, Languages, Link2, PanelTop, Plug, RefreshCw, Server, Smartphone, Sparkles, Terminal, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useT } from "@/i18n";

export interface SettingsGroupDef {
	id: string;
	/** i18n key（渲染处经 t() 翻译，zh 字典为基准原文） */
	label: string;
	/** i18n key */
	desc: string;
	icon: LucideIcon;
	/** 端过滤（与 SettingsDialog 分组内容渲染条件一致） */
	show: () => boolean;
	/** 有可用更新时该行亮红点（应用更新组） */
	updHint?: boolean;
}

export function settingsGroups(ctx: {
	desktop: boolean;
	isRemote: boolean;
}): SettingsGroupDef[] {
	return [
		{ id: "lang", label: "settings.group.lang", desc: "settings.group.lang.desc", icon: Languages, show: () => true },
		{ id: "look", label: "settings.group.look", desc: "settings.group.look.desc", icon: Eye, show: () => true },
		{ id: "conn", label: "settings.group.conn", desc: "settings.group.conn.desc", icon: Link2, show: () => ctx.isRemote },
		{ id: "upd", label: "settings.group.upd", desc: "settings.group.upd.desc", icon: RefreshCw, show: () => true, updHint: true },
		{ id: "input", label: "settings.group.input", desc: "settings.group.input.desc", icon: Keyboard, show: () => ctx.desktop },
		{ id: "win", label: "settings.group.win", desc: "settings.group.win.desc", icon: PanelTop, show: () => ctx.desktop },
		{ id: "term", label: "settings.group.term", desc: "settings.group.term.desc", icon: Terminal, show: () => ctx.desktop },
		{ id: "newproj", label: "settings.group.newproj", desc: "settings.group.newproj.desc", icon: FolderPlus, show: () => ctx.desktop },
		{ id: "prov", label: "settings.group.prov", desc: "settings.group.prov.desc", icon: Server, show: () => ctx.desktop },
		{ id: "behavior", label: "settings.group.behavior", desc: "settings.group.behavior.desc", icon: Zap, show: () => ctx.desktop },
		{ id: "remote", label: "settings.group.remote", desc: "settings.group.remote.desc", icon: Smartphone, show: () => ctx.desktop },
		{ id: "cc", label: "settings.group.cc", desc: "settings.group.cc.desc", icon: Bot, show: () => !ctx.isRemote },
		{ id: "mcp", label: "settings.group.mcp", desc: "settings.group.mcp.desc", icon: Plug, show: () => ctx.desktop && !ctx.isRemote },
		{ id: "activity", label: "settings.group.activity", desc: "settings.group.activity.desc", icon: Activity, show: () => !ctx.isRemote },
	];
}

export function SettingsHome({
	groups,
	onGoGroup,
	upd,
	onViewUpdate,
}: {
	groups: SettingsGroupDef[];
	onGoGroup: (id: string) => void;
	/** 有可用更新时的版本号；""＝有更新但版本未知（桌面 Rust 源）；null＝无 */
	upd: string | null;
	onViewUpdate: () => void;
}) {
	const { t } = useT();
	return (
		<>
			{upd !== null && (
				<button
					type="button"
					onClick={onViewUpdate}
					className="flex shrink-0 items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-left text-sm text-primary transition-colors hover:bg-primary/10"
				>
					<Sparkles className="size-4 shrink-0" />
					<span className="truncate">{t("settings.newVersion", { v: upd ? ` v${upd}` : "" })}</span>
					<span className="ml-auto shrink-0 text-xs opacity-80">{t("settings.viewUpdate")}</span>
				</button>
			)}
			<div className="min-h-0 flex-1 overflow-y-auto">
				{groups.map((g) => (
					<button
						key={g.id}
						type="button"
						onClick={() => onGoGroup(g.id)}
						className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-muted/60"
					>
						<span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
							<g.icon className="size-4" />
						</span>
						<span className="min-w-0 flex-1">
							<span className="relative flex items-center gap-1.5 text-[13.5px] font-medium">
								{t(g.label)}
								{g.updHint && upd !== null && (
									<span className="size-1.5 rounded-full bg-red-500" />
								)}
							</span>
							<span className="block truncate text-[11.5px] text-muted-foreground">{t(g.desc)}</span>
						</span>
						<ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />
					</button>
				))}
			</div>
		</>
	);
}
