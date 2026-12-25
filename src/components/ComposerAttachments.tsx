import { LoadingImage } from "./LoadingImage";
import { X } from "lucide-react";
import { useT } from "@/i18n";
import type { ImageAttach } from "@/lib/types";

/** 输入框上方的粘贴附件缩略条：逐张预览、逐张可删 */
export default function ComposerAttachments({
	attachments,
	onRemove,
}: {
	attachments: ImageAttach[];
	onRemove: (i: number) => void;
}) {
	const { t } = useT();
	if (!attachments.length) return null;
	return (
		<div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1">
			{attachments.map((a, i) => (
				<div key={i} className="group/att relative">
					<LoadingImage
						src={`data:${a.media};base64,${a.data}`}
						className="h-16 w-16 rounded-lg border border-border/60 object-cover"
					/>
					<button
						type="button"
						title={t("composer.removeImage")}
						className="absolute -right-1.5 -top-1.5 rounded-full bg-background p-0.5 text-muted-foreground shadow-sm hover:text-foreground touch-keep"
						onClick={() => onRemove(i)}
					>
						<X className="size-3.5" />
					</button>
				</div>
			))}
		</div>
	);
}
