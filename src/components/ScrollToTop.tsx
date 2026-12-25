import { ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";

/** 消息流「回到顶部」浮钮：零高 relative 锚在搜索条与消息流之间，
 *  按钮下浮盖在消息区开头；回到顶部后由调用方条件卸载（showTopBtn 翻 false） */
export default function ScrollToTop({ onClick }: { onClick: () => void }) {
	return (
		<div className="relative h-0">
			<Button
				variant="outline"
				size="icon"
				className="absolute top-2 left-1/2 z-10 size-8 -translate-x-1/2 rounded-full shadow-md"
				onClick={onClick}
			>
				<ChevronUp className="size-4" />
			</Button>
		</div>
	);
}
