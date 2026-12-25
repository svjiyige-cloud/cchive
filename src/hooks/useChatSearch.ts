import { useEffect, useMemo, useRef, useState } from "react";
import useDebouncedValue from "@/hooks/useDebouncedValue";
import type { ChatMessage } from "@/lib/types";

/** 单条消息命中：正文／思考／工具输出（text）+ 工具名／入参（name/input），
 * 大小写不敏感——与侧栏可见内容的口径一致（tool_result 已被 Rust 截到 8000 字符） */
function msgMatches(m: ChatMessage, k: string): boolean {
	return m.blocks.some(
		(b) =>
			(b.text ?? "").toLowerCase().includes(k) ||
			(b.name ?? "").toLowerCase().includes(k) ||
			(b.input ?? "").toLowerCase().includes(k),
	);
}

export interface ChatSearchState {
	open: boolean;
	query: string;
	/** 命中总数 */
	hits: number;
	/** 当前命中序号（-1 = 无选中：未输入或消息流把当前命中挤没了） */
	idx: number;
	/** 当前命中消息 uuid（定位滚动 + 高亮的锚点） */
	curUuid: string | null;
	setOpen: (v: boolean) => void;
	setQuery: (q: string) => void;
	next: () => void;
	prev: () => void;
}

/** 会话内搜索状态机：关键词 → 命中 uuid 列表 + 当前序号轮转。
 * 关键词防抖后匹配（长会话 tool_result 文本可达数 MB，逐键重扫卡打字）；
 * 关键词变化跳第一个命中；消息流更新只夹紧序号（不抢导航）；
 * 切会话（resetKey 变化）整体重置。 */
export default function useChatSearch(
	messages: ChatMessage[],
	resetKey: string | undefined,
): ChatSearchState {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [idx, setIdx] = useState(-1);
	const k = useDebouncedValue(query.trim().toLowerCase(), 200);

	const hitUuids = useMemo(
		() => (k ? messages.filter((m) => msgMatches(m, k)).map((m) => m.uuid) : []),
		[messages, k],
	);

	const lastK = useRef("");
	useEffect(() => {
		if (lastK.current !== k) {
			// 新关键词：直接落在第一个命中
			lastK.current = k;
			setIdx(hitUuids.length ? 0 : -1);
		} else if (hitUuids.length) {
			// 同关键词下命中集变化（消息流刷新）：夹紧，保持 -1 不抢跳
			setIdx((i) => (i < 0 ? i : Math.min(i, hitUuids.length - 1)));
		} else setIdx(-1);
	}, [k, hitUuids.length]);

	// 切会话：上个会话的搜索词与结果作废
	useEffect(() => {
		setOpen(false);
		setQuery("");
		setIdx(-1);
		lastK.current = "";
	}, [resetKey]);

	// 关闭面板：关键词与命中清空——curUuid 是高亮锚点，不清会让命中块
	// 在搜索关闭后一直亮着（用户实测残留）
	useEffect(() => {
		if (!open) {
			setQuery("");
			setIdx(-1);
		}
	}, [open]);

	const curUuid = idx >= 0 && idx < hitUuids.length ? hitUuids[idx] : null;
	const next = () => setIdx((i) => (hitUuids.length ? (i + 1) % hitUuids.length : i));
	const prev = () =>
		setIdx((i) => (hitUuids.length ? (i <= 0 ? hitUuids.length - 1 : i - 1) : i));

	return { open, query, hits: hitUuids.length, idx, curUuid, setOpen, setQuery, next, prev };
}
