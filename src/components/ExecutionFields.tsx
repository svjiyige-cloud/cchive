import { useT } from "@/i18n";
import { AgentLogo } from "./AgentLogo";
import { ComposerPicker } from "./ComposerPicker";
import type { ActiveView } from "@/lib/types";

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

function Meter({ level }: { level: string }) {
	const count = efforts.indexOf(level) + 1;
	return (
		<span aria-hidden className="inline-flex h-4 shrink-0 items-end gap-[1.5px] pb-0.5 text-blue-600 dark:text-[#61acff]">
			{[1, 2, 3, 4].map(i => <span key={i} className="w-[2.5px] rounded-sm bg-current"
				style={{ height: i * 3, opacity: i <= count ? 1 : 0.28 }} />)}
		</span>
	);
}

export function ExecutionFields({ value, onChange, remote }: {
	remote: boolean;
	value: ActiveView["execution"];
	onChange: (v: ActiveView["execution"]) => void;
}) {
	const { t } = useT();
	const agent = value?.agent ?? "claude";
	const codex = agent === "codex";
	const models = codex ? ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.4"] : ["opus", "sonnet", "haiku"];
	const levels = (model?: string) => {
		const list = ["low", "medium", "high", "xhigh"];
		if (!codex || model !== "gpt-5.4") list.push("max");
		if (codex && model !== "gpt-6-luna" && model !== "gpt-5.4") list.push("ultra");
		if (codex && (!model || model === "gpt-6.3-astra" || !models.includes(model))) list.push("persistent");
		return list;
	};
	const ids = value?.model && !models.includes(value.model) ? [value.model, ...models] : models;
	const agentLabel = codex ? "Codex" : "Claude Code";
	return (
		<>
			{remote ? (
				<span className="composer-choice choice-agent" title="Claude Code">
					<AgentLogo agent="claude" className="size-[17px] shrink-0" />
					<span className="choice-text truncate">Claude Code</span>
				</span>
			) : <ComposerPicker kind="agent" label="Agent" value={agent}
				items={[
					{ value: "claude", label: "Claude Code", icon: <AgentLogo agent="claude" className="size-[17px] shrink-0" /> },
					{ value: "codex", label: "Codex", detail: "Mac", icon: <AgentLogo agent="codex" className="size-[17px] shrink-0" /> },
				]}
				onPick={id => onChange(id === "codex" ? { agent: "codex" } : undefined)} />}
			<ComposerPicker kind="model" label={agentLabel + " · " + t("composer.model")} value={value?.model ?? ""}
				items={[
					{ value: "", label: t("composer.defaultModel") },
					...ids.map(id => ({ value: id, label: id })),
				]}
				onPick={id => {
					const model = id || undefined;
					const effort = value?.effort && levels(model).includes(value.effort) ? value.effort : undefined;
					onChange({ agent, model, effort });
				}} />
			<ComposerPicker kind="effort" label={t("composer.effort")} value={value?.effort ?? ""}
				items={["", ...levels(value?.model)].map(level => {
					const label = level ? t("composer.level." + level) : t("composer.defaultEffort");
					return { value: level, label, icon: <Meter level={level} />, detail: label.toLowerCase() === level ? undefined : level };
				})}
				onPick={effort => onChange({ ...value, agent, effort: effort || undefined })} />
		</>
	);
}
