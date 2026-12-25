import type { Dict } from "../../types";

/** 应用域：App.tsx 事件回调里的 toast 与少量界面文案（非组件代码，tCurrent 取用） */
const app: Dict = {
	"app.readFail": "⚠ 读取会话失败：{err}",
	"app.recalled": "消息已被模型处理，无法撤回（生成结束后可用编辑/回退）",
	"app.queueDeleted": "队列消息已删除",
	"app.sendFail": "发送失败: {err}",
	"app.cmdQueued": "命令已排队，本轮结束后执行",
	"app.imgQueued": "图片已排队，本轮结束后自动发送",
	"app.injectFail": "注入失败，已转为待发：{err}",
	"app.orphanNoteBg": "已作为留言插入（后台进程结束后 resume 生效）",
	"app.orphanNoteNo": "已作为留言插入（未开进程）",
	"app.insertFail": "插入失败: {err}",
	"app.dispatched": "已派发到 {dev}（会话同步回来后侧栏可见）",
	"app.dispatchFail": "派发失败: {err}",
	"app.dispatchNoImage": "远端派发是纯文本任务书，暂不支持图片；请在本机会话里发送",
	// 异机会话（远端设备上的会话）直接插话：消息经远端协议直达
	"app.remoteSent": "已发往 {dev}（回复随会话同步回来后可见）",
	"app.remoteNoted": "{dev} 上该会话正被其他进程写入，已作为留言插入",
	"app.remoteSendFail": "远端发送失败: {err}",
	// 编辑重发前置校验与结果
	"app.notSavedEdit": "会话尚未落盘，无法编辑",
	"app.externalRunningEdit": "外部会话运行中，不能编辑重发",
	"app.orphanRunningEdit": "后台遗留进程运行中，请先停止它再编辑",
	"app.editFail": "编辑失败: {err}",
	"app.interruptTimeoutEdit": "中断超时，已放弃编辑",
	"app.interruptFailEdit": "中断失败，已放弃编辑",
	// 回退前置校验与结果
	"app.notSavedRewind": "会话尚未落盘，无法回退",
	"app.externalRunningRewind": "外部会话运行中，不能回退",
	"app.orphanRunningRewind": "后台遗留进程运行中，请先停止它再回退",
	"app.fileRolled": "文件已回滚",
	"app.rewindToPoint": "已回到此点重来{tail}",
	"app.rewindBefore": "已回退到该消息之前",
	"app.rewindFail": "回退失败: {err}",
	"app.interruptTimeoutRewind": "中断超时，已放弃回退",
	"app.interruptFailRewind": "中断失败，已放弃回退",
	// 父会话跳转
	"app.mainGone": "主会话 {id}… 已不在本机（可能已删除）",
	"app.jumpFail": "跳转失败: {err}",
	// 侧栏 ghost 占位
	"app.ghostSession": "(空会话)",
	// 目录视图操作
	"app.dirViewFail": "目录显示设置失败: {err}",
	"app.disbandFail": "解散失败: {err}",
	"app.aggregatedSiblings": "已聚合同级目录到父目录",
	"app.aggregateSiblingsFail": "聚合同级失败: {err}",
	"app.aggregated": "已聚合 {n} 个目录到「{name}」",
	"app.aggregateFail": "聚合失败: {err}",
	"app.moveOutFail": "移出失败: {err}",
	"app.recallFail": "召回失败: {err}",
	// 远程断连横幅
	"app.remoteDisconnected": "与桌面端连接中断，自动重连中…（点击重连）",
};
export default app;
