import { LoadingImage } from "./LoadingImage";
/**
 * assistant 消息的品牌徽标：按 message.model 前缀映射品牌（图标/字母块 +
 * 品牌名 + 模型 id）。多渠道会话（GLM 套餐满载溢出到 DeepSeek API 等）里
 * 一眼看出每段回复是谁生成的。旧消息无 model 字段时退回纯文字「Claude」。
 */
import { AgentLogo } from "./AgentLogo";
import { useState } from "react";
import { cn } from "@/lib/utils";

export interface Brand {
	label: string;
	/** 品牌图标 URL（GLM 用 bigmodel 官方 favicon）；加载失败退字母块 */
	logoUrl?: string;
	/** 品牌色块（字母块兜底/无图标品牌） */
	blockClass?: string;
	letter?: string;
	icon?: "claude" | "codex";
}

const BRANDS: { match: RegExp; brand: Brand }[] = [
	{
		match: /^(glm|zhipu)/i,
		brand: { label: "GLM", logoUrl: "https://bigmodel.cn/static/images/favicon.png", blockClass: "bg-[#3352FA]", letter: "Z" },
	},
	{ match: /^deepseek/i, brand: { label: "DeepSeek", logoUrl: "https://fe-static.deepseek.com/chat/favicon.svg", blockClass: "bg-[#4D6BFE]", letter: "D" } },
	{ match: /^(claude|anthropic|sonnet|opus|haiku)/i, brand: { label: "Claude", icon: "claude" } },
	{ match: /^(codex|gpt-|openai\/gpt-)/i, brand: { label: "Codex", icon: "codex" } },
];

/** 上下文窗口后缀（glm-5.3[1M] / deepseek-flash[1m]）——显示层去掉 */
export const cleanId = (m: string) => m.replace(/\[\d+[kKmM]?]$/, "");

/** 品牌匹配（模型 id／渠道名同前缀口径，如 "GLM"、"deepseek-flash[1m]"）：
 * 输入框上方渠道选择条也走这里，品牌呈现单一来源 */
export function brandFor(key: string | null | undefined): Brand | undefined {
	const id = key?.trim();
	const hit = id ? BRANDS.find((b) => b.match.test(id)) : undefined;
	return hit?.brand;
}

/** 品牌图标渲染（三形态：favicon 图 → 失败退品牌色字母块；本地矢量图标）。
 * 加载失败态组件内自持——多实例互不影响 */
export function BrandLogo({ brand, className }: { brand: Brand; className?: string }) {
	const [failedUrl, setFailedUrl] = useState<string>();
	const logoFail = brand.logoUrl === failedUrl;
	if (brand.logoUrl && !logoFail)
		return (
			<LoadingImage
				src={brand.logoUrl}
				className={cn("size-3 rounded-[2px] object-contain", className)}
				onError={() => setFailedUrl(brand.logoUrl)}
			/>
		);
	if (brand.logoUrl && logoFail)
		return (
			<span
				className={cn(
					"flex size-3 items-center justify-center rounded-[3px] text-[8px] font-bold leading-none text-white",
					brand.blockClass,
					className,
				)}
			>
				{brand.letter}
			</span>
		);
	if (brand.icon) return <AgentLogo agent={brand.icon} className={cn("size-3.5 shrink-0", className)} />;
	return (
		<span
			className={cn(
				"flex size-3 items-center justify-center rounded-[3px] text-[8px] font-bold leading-none text-white",
				brand.blockClass,
				className,
			)}
		>
			{brand.letter}
		</span>
	);
}

export default function ModelTag({ model }: { model?: string | null }) {
	const id = model?.trim();
	const brand = brandFor(id);
	if (!id || !brand) {
		// 无模型信息（旧消息/错误条）：保持原有角色名形态
		return <span className="font-medium">Claude</span>;
	}
	return (
		<span className="inline-flex items-center gap-1 font-medium">
			<BrandLogo brand={brand} />
			{brand.label}
			{brand.label.toLowerCase() !== id.toLowerCase() && <span className="font-mono text-[10px] font-normal opacity-60">{cleanId(id)}</span>}
		</span>
	);
}
