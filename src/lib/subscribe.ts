/** 仅保留输入框的即时计数反馈（纯 UI）；真正的 ID 提取与订阅持久化都在 Rust 侧。 */

/** 从任意粘贴文本中提取 uuid 形态的会话 id（用于按钮计数显示） */
export function extractSessionIds(text: string): string[] {
	const re = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
	return [...new Set(text.match(re) ?? [])];
}
