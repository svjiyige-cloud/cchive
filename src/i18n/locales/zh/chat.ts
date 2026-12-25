import type { Dict } from "../../types";

/** 会话域：ChatView 内的交互文案（首批＝权限模式下拉；工具块/搜索等后续批次接入） */
const chat: Dict = {
	"chat.perm.label": "权限模式（对新唤醒的进程生效）",
	"chat.perm.bypass": "全自动",
	"chat.perm.bypass.desc": "跳过所有权限确认，直接执行",
	"chat.perm.acceptEdits": "自动接受编辑",
	"chat.perm.acceptEdits.desc": "文件编辑直接放行，其余询问",
	"chat.perm.default": "每次询问",
	"chat.perm.default.desc": "所有敏感操作都弹卡片确认",
	"chat.perm.plan": "计划模式",
	"chat.perm.plan.desc": "只读分析，不执行改动",
	"chat.nav.back": "后退（切换历史，{mod}[）",
	"chat.nav.forward": "前进（切换历史，{mod}]）",
};
export default chat;
