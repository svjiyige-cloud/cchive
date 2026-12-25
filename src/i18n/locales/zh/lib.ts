// lib 域：lib/hooks 层的用户可见文案（throw 错误串、toast、相对时间等——
// 非组件代码一律 tCurrent 取用）。permModes 的模式下拉文案归 chat 域（ChatView
// 渲染），不在本文件。
import type { Dict } from "../../types";

const lib: Dict = {
	// 相对时间（utils.ts relativeTime——侧栏/消息时间戳）
	"lib.justNow": "刚刚",
	"lib.minAgo": "{n} 分钟前",
	"lib.hourAgo": "{n} 小时前",
	"lib.dayAgo": "{n} 天前",

	// 远程连接（ipc.ts throw——catch 后进 toast/横幅）
	"lib.connFail": "连接桌面端失败（{host}）：{err}",
	"lib.reqTimeout": "请求超时",
	"lib.badToken": "配对 token 不正确（Mac 设置里可重置）",
	"lib.unsupported": "远程模式不支持：{cmd}",

	// 远程发现（remote-discover.ts）
	"lib.badTokenHint": "配对 token 不正确（Mac 设置→远程访问里核对，或重置后重新配对）",

	// 移动端更新（updaterMobile.ts）
	"lib.noAndroidAsset": "manifest 缺 android 产物",
	"lib.noUpdate": "无可用更新",

	// 渠道通知（useCcEvents.ts /provider 回显）
	"lib.defaultProvider": "默认渠道",
	"lib.providerInfo": "当前渠道: {cur}｜可用: {list}",
	"lib.providerSwitched": "已切换到 {p}",
	"lib.sleepNote": "⏸ 已休眠（5 分钟无活动，进程已结束）。再次发送消息会自动唤醒。",

	// 多设备委托（useDevices.ts）
	"lib.delegating": "委托中…（传输会话，远端续跑）",
	"lib.delegated": "已委托到 {dev}，本机已冻结",
	"lib.delegateFail": "委托失败：{err}",
	"lib.pulling": "回拉中…（远端导出覆盖本机）",
	"lib.pulled": "已拉回（{kb}KB），本机可继续",
	"lib.pullFail": "回拉失败：{err}",

	// 权限卡片提交（usePermActions.ts）
	"lib.submitFail": "提交失败: {err}",

	// 会话操作（useSubsActions.ts）
	"lib.trashed": "已移入回收站（7 天内可恢复）",
	"lib.trashFail": "删除失败",
	"lib.restarting": "正在重启会话…",
	"lib.resumed": "会话已唤醒（resume）",
	"lib.resumeFail": "唤醒失败: {err}",

	// 杂项（copy-btn 默认 title、shortcut 键名）
	"lib.copy": "复制",
	"lib.space": "空格",
};

export default lib;
