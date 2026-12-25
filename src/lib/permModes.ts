import { Compass, FilePen, ShieldQuestion, Zap } from "lucide-react";
import type { PermissionMode } from "@/lib/types";

/** 权限模式清单（ChatView 的模式下拉与 SettingsMenu 共用口径）。label/desc
 * 存 i18n key（chat 域），渲染处包 t()——语言切换实时跟随 */
export const MODES: {
	value: PermissionMode;
	label: string;
	desc: string;
	Icon: typeof Zap;
}[] = [
	{
		value: "bypassPermissions",
		label: "chat.perm.bypass",
		desc: "chat.perm.bypass.desc",
		Icon: Zap,
	},
	{
		value: "acceptEdits",
		label: "chat.perm.acceptEdits",
		desc: "chat.perm.acceptEdits.desc",
		Icon: FilePen,
	},
	{
		value: "default",
		label: "chat.perm.default",
		desc: "chat.perm.default.desc",
		Icon: ShieldQuestion,
	},
	{
		value: "plan",
		label: "chat.perm.plan",
		desc: "chat.perm.plan.desc",
		Icon: Compass,
	},
];
