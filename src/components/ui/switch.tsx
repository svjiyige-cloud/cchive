import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "@/lib/utils";

/** 开关（设置行右侧控件）：轨道＋滑块，data-checked 状态驱动配色与位移 */
function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
	return (
		<SwitchPrimitive.Root
			data-slot="switch"
			className={cn(
				"inline-flex h-5.5 w-9 shrink-0 items-center rounded-full border border-transparent bg-muted-foreground/25 p-0.5 transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-50 data-checked:bg-primary",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb className="block size-4.5 rounded-full bg-background shadow transition-transform duration-150 data-checked:translate-x-3.5" />
		</SwitchPrimitive.Root>
	);
}

export { Switch };
