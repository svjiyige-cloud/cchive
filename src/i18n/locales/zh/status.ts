import type { Dict } from "../../types";

/** 状态域：会话状态徽章、终止确认、待处理横幅、空会话占位 */
const status: Dict = {
	"status.orphan": "后台运行（重启前遗留）",
	"status.external": "外部活跃",
	"status.idle": "已休眠",
	"status.running": "运行中",
	"status.providerTip": "满载溢出的 API 渠道（{p}）",
	"status.sleepIn": "{time} 后休眠",
	"status.waitConfirm": "· 等待确认",
	"status.generating": "· 生成中",
	"status.stopTip": "点击终止进程（先确认，不等自动休眠，聊天记录已持久化）",
	"status.confirmStopTitle": "终止会话进程？",
	"status.confirmStopBody":
		"立即终止该会话的 cc 进程。聊天记录已持久化（jsonl 无丢失），之后可随时唤醒继续；但正在进行的生成会被中断。",
	"status.emptySession": "空会话，发送第一条消息开始",
	"status.pendingOne": "{title} 等待你确认",
	"status.pendingMany": "{n} 个会话等待确认",
	"status.sessionFallback": "会话",
};
export default status;
