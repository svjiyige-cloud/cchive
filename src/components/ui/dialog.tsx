import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
	return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
	return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

/**
 * 弹层主体：Backdrop + 居中 Popup（标题行带关闭钮），内容区自带滚动。
 * 显隐动画走 data-open/data-closed 状态类（tw-animate-css）
 */
function DialogContent({
	className,
	children,
	title,
	...props
}: DialogPrimitive.Popup.Props & { title: string }) {
	return (
		<DialogPrimitive.Portal>
			<DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/55 data-closed:animate-out data-closed:fade-out-0 data-open:animate-in data-open:fade-in-0" />
			<DialogPrimitive.Popup
				className={cn(
					"fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[calc(100vw-2.5rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-2xl border border-border bg-background shadow-xl outline-none duration-150 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95",
					className,
				)}
				{...props}
			>
				<div className="flex shrink-0 items-center justify-between px-5 pt-4 pb-2">
					<DialogPrimitive.Title className="text-[13.5px] font-semibold">{title}</DialogPrimitive.Title>
					<DialogPrimitive.Close
						className="rounded-lg p-1 text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground"
						aria-label="关闭"
					>
						<X className="size-4" />
					</DialogPrimitive.Close>
				</div>
				{children}
			</DialogPrimitive.Popup>
		</DialogPrimitive.Portal>
	);
}

export { Dialog, DialogTrigger, DialogContent };
