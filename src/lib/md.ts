// markdown 渲染的共享 URL 变换：react-markdown 默认（defaultUrlTransform）
// 只放行 http(s)/mailto/irc/xmpp 等公网协议，其余剥成空串——应用内深链
// （cchive://session/<sid>，Agent 帮找结果里的会话直达链接）必须在这里
// 显式放行，否则 href 被剥、链接点不动。各 Markdown 渲染点统一传
// urlTransform={mdUrlTransform}，新增协议在此一处收口
import { defaultUrlTransform } from "react-markdown";

export function mdUrlTransform(url: string): string {
	if (url.startsWith("cchive://")) return url;
	return defaultUrlTransform(url);
}
