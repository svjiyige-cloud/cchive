import { AgentLogo } from "./AgentLogo";
import { ExecutionFields } from "./ExecutionFields";
import { Cloud, Laptop, Box } from "lucide-react";
import { useEffect, useState } from "react";
import { ComposerPicker } from "./ComposerPicker";
import { useT } from "@/i18n";
import { call } from "@/lib/ipc";
import { BrandLogo, brandFor, cleanId } from "@/components/ModelTag";
import type { ActiveView } from "@/lib/types";

interface ComposerSelectorsProps {
	view: ActiveView;
	/** 在线设备（App 的 onlineDevices，经 ChatView 透传） */
	devices?: { id: string; name: string }[];
	/** 新会话目标设备写回（App.setView：null＝本机） */
	onDeviceChange?: (device: string | null) => void;
	onExecutionChange?: (v: ActiveView["execution"]) => void;
	/** 本会话当前渠道（proc status 的 provider；null＝默认渠道，本机即 GLM） */
	activeExecution?: ActiveView["execution"];
	activeProvider?: string | null;
	/** 本会话最近一条 assistant 消息的实际模型 id（message.model，如
	 *  "glm-5.3"/"deepseek-flash[1m]"）：默认渠道（provider=null）时徽章按它
	 *  显示实际品牌——默认渠道的模型由 settings.json 套餐/环境决定，云端
	 *  会话（cchive-agent 起的判定/执行会话全是默认渠道）实测会混跑
	 *  GLM/DeepSeek，硬编码 GLM 就是「显示与实际不一致」（2026-11-21
	 *  collector_22e26ebf 用户实锤）。无消息（新会话）时仍回 GLM 兜底。 */
	lastModel?: string | null;
	/** 渠道选定：ChatComposer 以「/provider <名>」沿 onSend 上抛（协议层拦截切换） */
	onProviderSelect: (name: string) => void;
}

export default function ComposerSelectors({
	view,
	devices,
	onDeviceChange,
	onExecutionChange,
	activeExecution,
	activeProvider,
	lastModel,
	onProviderSelect,
}: ComposerSelectorsProps) {
	const isNew = !view.sessionId && !view.file;
	const showDevice = isNew && !!onDeviceChange;
	const run = activeExecution ?? view.execution;
	const codex = !isNew && (run?.agent === "codex" || (!run && /^(codex|gpt-)/i.test(lastModel ?? "")));
	const showModel = !isNew && !codex;
	const { t } = useT();
	// 渠道表（cchive-providers.json）：GLM＋DeepSeek，设置弹窗增删后重新拉取
	const [provs, setProvs] = useState<{ name: string; model?: string }[] | null>(null);
	useEffect(() => {
		if (!showModel) return;
		call<{ providers?: { name: string; model?: string }[] }>("providers_get")
			.then((c) => setProvs(c?.providers ?? []))
			.catch(() => setProvs([]));
	}, [showModel]);
	// 当前渠道：provider=null 即默认渠道（继承 settings.json，本机配置为 GLM）
	const cur = activeProvider ?? "GLM";
	// 徽章显示（2026-11-21 collector_22e26ebf「显示的必须和实际的保持一致」）：
	// 溢出渠道 > **最近一条消息的实际模型** > GLM 兜底（新会话/无消息）。
	// cur 保持渠道名语义不动（列表高亮与 pickProvider 短路靠它）
	const shown = activeProvider ?? (lastModel ? cleanId(lastModel) : cur);
	const curBrand = brandFor(shown);
	// 设备当前项：id 不在在线列表（离线/列表滞后）时兜底显示原值
	const devSel = view.device ?? "";
	const devHit = devices?.find((d) => d.id === devSel);

	return (
		<>
			{showDevice && (
				<ComposerPicker kind="device" label={t("composer.device")} value={devSel}
					items={[
						{ value: "", label: t("composer.local"), icon: <Laptop className="size-4 shrink-0" /> },
						...(devices ?? []).map(d => ({ value: d.id, label: d.name, detail: "Claude Code", icon: <Cloud className="size-4 shrink-0" /> })),
					]}
					trigger={devSel && !devHit ? <><Cloud className="size-4 shrink-0" /><span className="choice-text truncate">{devSel}</span></> : undefined}
					onPick={device => onDeviceChange(device || null)} />
			)}
			{isNew && onExecutionChange && <ExecutionFields remote={!!devSel} value={view.execution} onChange={onExecutionChange} />}
			{codex && (
				<span className="inline-flex min-w-0 items-center gap-2 px-2 text-xs text-muted-foreground">
					<AgentLogo agent="codex" className="size-4 shrink-0" />
					<span className="truncate">{["Codex", run?.model || (lastModel !== "codex" && lastModel), run?.effort].filter(Boolean).join(" · ")}</span>
				</span>
			)}
			{showModel && (
				<ComposerPicker kind="provider" label={t("composer.provider")} value={cur}
					title={(lastModel ? cleanId(lastModel) + " · " : "") + t("composer.switchProvider")}
					trigger={<>
						{curBrand ? <BrandLogo brand={curBrand} className="size-4 shrink-0" /> : <Box className="size-4 shrink-0" />}
						<span className="truncate">{curBrand?.label ?? shown}</span>
					</>}
					items={(provs ?? []).map(p => {
						const brand = brandFor(p.name);
						return { value: p.name, label: p.name, detail: p.model && cleanId(p.model),
							icon: brand ? <BrandLogo brand={brand} className="size-4 shrink-0" /> : <Box className="size-4 shrink-0" /> };
					})}
					empty={provs ? t("composer.noProviders") : "…"} onPick={onProviderSelect} />
			)}
		</>
	);
}
