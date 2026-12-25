import { useState } from "react";
import { cn } from "@/lib/utils";

export function LoadingImage({ src, className, onError }: {
	src: string;
	className: string;
	onError?: () => void;
}) {
	const [ready, setReady] = useState<string>();
	return <img alt="" src={src} onLoad={() => setReady(src)} onError={() => { setReady(src); onError?.(); }}
		className={cn(className, ready !== src && "image-loading")} />;
}
