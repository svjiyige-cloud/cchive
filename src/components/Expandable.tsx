import { ChevronDown } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** 超长消息体的收起态限高：超过阈值折叠＋「展开全部」——超长文本（粘贴的
 * 日志等）不再把气泡／正文撑满视口。溢出判定 useLayoutEffect 首测同步跑在
 * 绘制前（若首帧全高、下一帧才塌缩，Virtuoso 首次渲染该行会先按全高布局
 * 再骤缩，触发 scrollTop 反向修正＝上翻「闪一下」）；ResizeObserver 只负责
 * 后续跟随内容尺寸变化（流式追加、图片加载、markdown 重排）。避免 opacity
 * 过渡：WKWebView 合成层重绘随机不生效，按钮直接条件渲染。切勿把
 * overflow-hidden／maxHeight 改成收起态常驻：全行常驻裁剪上下文会让
 * WKWebView 每次滚动都重绘出残影（实测「重影」）。
 * tool_use／tool_result 已有各自的折叠组件（ToolBlock），不经过这里。
 * boxed：Agent 完整报告形态——超阈值时长文框起（边框卡片），默认只露上
 * 半段、底部渐隐，短回复保持无框直读 */
export function Expandable({
	children,
	max = 460,
	boxed = false,
}: {
	children: ReactNode;
	max?: number;
	boxed?: boolean;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const [overflow, setOverflow] = useState(false);
	const [open, setOpen] = useState(false);
	const clipped = !open && overflow;

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => setOverflow(el.scrollHeight > max + 20);
		// 首测同步跑在绘制前：超长行当帧即塌缩，浏览器永远看不到全高帧
		measure();
		// 内容后续尺寸变化（流式追加、图片加载、markdown 重排）继续跟随
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [max]);

	return (
		<div
			className={cn(
				"relative min-w-0",
				boxed && overflow && "rounded-xl border border-border/70 bg-muted/20",
			)}
		>
			<div
				ref={ref}
				className={cn(clipped && "overflow-hidden", boxed && overflow && "px-3.5 py-2.5")}
				style={clipped ? { maxHeight: max } : undefined}
			>
				{children}
			</div>
			{/* 收起态报告框底部渐隐：从截断线（内容区限高处）一直延到框底，按钮
			    浮在渐变上（DOM 在后，绘制在上）。两层叠加（background＋muted/20
			    各自渐变）合成后不透明端=框底色（background 上叠 muted/20），与框面
			    零色差、与按钮零空隙——固定 bottom-9 的写法会在渐隐带与按钮之间
			    露出一条没盖住的框底（按钮高度非精确值） */}
			{boxed && clipped && (
				<>
					<div
						className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-background to-transparent"
						style={{ top: max }}
					/>
					<div
						className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-muted/20 to-transparent"
						style={{ top: max }}
					/>
				</>
			)}
			{overflow && (
				<button
					type="button"
					onClick={() => setOpen((v) => !v)}
					className={cn(
						"flex items-center gap-1 text-[11.5px] text-muted-foreground underline underline-offset-2 hover:text-foreground",
						boxed ? "px-3.5 pt-1.5 pb-2" : "mt-1",
					)}
				>
					<ChevronDown className={cn("size-3 transition-transform", open && "rotate-180")} />
					{open ? "收起" : "展开全部"}
				</button>
			)}
		</div>
	);
}
