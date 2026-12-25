/** 弹窗共用外壳：遮罩 + 卡片容器 + 标题区 */
export function Shell({
	title,
	desc,
	children,
	onClose,
}: {
	title: string;
	desc?: string;
	children: React.ReactNode;
	onClose: () => void;
}) {
	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-6 backdrop-blur-[2px]"
			onClick={onClose}
		>
			<div
				className="flex max-h-[78vh] w-full max-w-lg flex-col overflow-hidden rounded-3xl border border-border/60 bg-card shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="px-5 pt-5 pb-3">
					<div className="text-[15px] font-semibold tracking-tight">{title}</div>
					{desc && <div className="mt-1 text-[12px] text-muted-foreground">{desc}</div>}
				</div>
				{children}
			</div>
		</div>
	);
}
