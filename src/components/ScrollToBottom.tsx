import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";

/** 消息流「回到底部」浮钮：零高 relative 锚在消息流与输入区之间，
 *  按钮上浮盖在消息区尾部；滚到底后由调用方条件卸载（atBottom 翻 true） */
export default function ScrollToBottom({ onClick }: { onClick: () => void }) {
	return (
		<div className="relative h-0">
			<Button
				variant="outline"
				size="icon"
				className="absolute -top-11 left-1/2 z-10 size-8 -translate-x-1/2 rounded-full shadow-md"
				onClick={onClick}
			>
				<ChevronDown className="size-4" />
			</Button>
		</div>
	);
}
