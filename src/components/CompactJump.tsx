import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";

/** 消息流右侧「总结块跳转」浮钮对：跳到上一个／下一个 compact 压缩续接行
 *  （上下文总结块）。right-4 避开 8px 细滚动条；容器 absolute 贴 main
 *  （调用方保证 relative），垂直居中不与中央回顶／回底浮钮冲突。
 *  有总结块的会话才有意义，由调用方条件挂载；到头方向的点击由调用方
 *  静默不动作（不环绕） */
export default function CompactJump({
	onPrev,
	onNext,
}: {
	onPrev: () => void;
	onNext: () => void;
}) {
	return (
		<div className="absolute top-1/2 right-4 z-10 flex -translate-y-1/2 flex-col gap-1">
			<Button
				variant="outline"
				size="icon"
				className="size-8 rounded-full shadow-md"
				onClick={onPrev}
				title="上一个总结块"
			>
				<ChevronUp className="size-4" />
			</Button>
			<Button
				variant="outline"
				size="icon"
				className="size-8 rounded-full shadow-md"
				onClick={onNext}
				title="下一个总结块"
			>
				<ChevronDown className="size-4" />
			</Button>
		</div>
	);
}
