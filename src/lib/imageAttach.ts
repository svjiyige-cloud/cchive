import type { ImageAttach } from "@/lib/types";

/** 单图 base64 上限（字符）：截图粘贴常态几百 KB，巨图（>8MB）发不进
 *  API 上限且撑爆 jsonl，读入阶段直接拒绝 */
export const MAX_IMG_B64 = 8 * 1024 * 1024;

/** 图片 File → ImageAttach（media＋base64）；读失败/超限返回 null */
export function readImageFile(f: File): Promise<ImageAttach | null> {
	return new Promise((resolve) => {
		const r = new FileReader();
		r.onload = () => {
			// dataURL 形态 data:<media>;base64,<data>——剥前缀拿两段
			const m = String(r.result ?? "").match(/^data:([^;,]+);base64,(.*)$/s);
			if (!m || !m[2] || m[2].length > MAX_IMG_B64) return resolve(null);
			resolve({ media: m[1], data: m[2] });
		};
		r.onerror = () => resolve(null);
		r.readAsDataURL(f);
	});
}

/** paste 事件里的图片文件提取（kind=file 且 image/*）；无图返回空数组
 *  （纯文本粘贴走默认行为，不 preventDefault） */
export function imageFilesFromClipboard(
	e: React.ClipboardEvent<HTMLTextAreaElement>,
): File[] {
	return Array.from(e.clipboardData?.items ?? [])
		.filter((it) => it.kind === "file" && it.type.startsWith("image/"))
		.map((it) => it.getAsFile())
		.filter((f): f is File => !!f);
}
