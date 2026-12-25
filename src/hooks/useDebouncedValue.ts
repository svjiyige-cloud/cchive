import { useEffect, useState } from "react";

/** 防抖值：输入框即时回显，重计算（过滤／全文搜索）吃防抖后的值——
 * 每次按键都全量重扫大字符串（长会话 tool_result 可达数 MB）会卡打字 */
export default function useDebouncedValue<T>(value: T, delay = 200): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setDebounced(value), delay);
		return () => clearTimeout(t);
	}, [value, delay]);
	return debounced;
}
