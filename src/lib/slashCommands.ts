/** 斜杠补全的静态数据（从 ChatComposer 抽出）：skill 清单项类型、弹层
 *  条目类型、内置命令清单。纯数据与类型，无 React 依赖 */

/** project_resources 返回的 skill 清单项（补全弹层用） */
export type SkillItem = { path: string; name: string; desc: string | null; scope: string };

/** 补全弹层条目：cmd＝内置命令（静态清单），skill＝project_resources 动态拉取 */
export type SlashEntry = {
	kind: "cmd" | "skill";
	name: string;
	desc: string;
	/** cmd 无来源徽标（null）；skill 为 project/global */
	scope: string | null;
	path?: string;
};

/** 内置常用 cc 斜杠命令（弹层「命令」分组，排在 skill 之前）——idle 直发
 * stdin 时 cc 按本地命令解析。/model／/provider 已上移输入框上方选择条，
 * 不再占命令位（2026-10-25 用户定案）。desc 存 i18n key（skill 的 desc 是
 * project_resources 原文非 key，渲染处按 kind 区分） */
export const SLASH_COMMANDS: { name: string; desc: string }[] = [
	{ name: "clear", desc: "composer.cmd.clear" },
	{ name: "compact", desc: "composer.cmd.compact" },
	{ name: "rewind", desc: "composer.cmd.rewind" },
	{ name: "cost", desc: "composer.cmd.cost" },
	{ name: "help", desc: "composer.cmd.help" },
];
