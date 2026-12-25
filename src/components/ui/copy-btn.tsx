import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

/**
 * 通用复制按钮：点击写入剪贴板，成功后图标换成绿色勾 1.2s(与侧栏活跃绿点同系)。
 * 颜色 / 定位不内置，由调用方按所在表面用 className 覆盖；
 * 默认悬浮所在的 group 才现身(group-hover)，成功反馈期间强制常显。
 */
export function CopyBtn({
	text,
	size = "size-3.5",
	title,
	hover = "group-hover:opacity-100",
	className,
}: {
	/** 写入剪贴板的原始文本(预览场景也要传源码，不是渲染后的可见文字) */
	text: string;
	/** 图标尺寸 class，默认 size-3.5 */
	size?: string;
	title?: string;
	/** 现身变体类：默认依赖最近的匿名 group；挂在命名 group(如 group/msg)下时传 "group-hover/<name>:opacity-100" */
	hover?: string;
	className?: string;
}) {
	const [ok, setOk] = useState(false);
	const { t } = useT();
	return (
		<button
			type="button"
			title={title ?? t("lib.copy")}
			onClick={() => {
				navigator.clipboard.writeText(text).then(() => {
					setOk(true);
					setTimeout(() => setOk(false), 1200);
				});
			}}
			className={cn(
				"rounded-lg p-1.5 opacity-0 transition-opacity focus-visible:outline-none",
				hover,
				ok && "opacity-100",
				className,
			)}
		>
			{ok ? (
				<Check className={cn("text-emerald-600 dark:text-emerald-400", size)} />
			) : (
				<Copy className={size} />
			)}
		</button>
	);
}
