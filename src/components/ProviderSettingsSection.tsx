/**
 * 设置弹窗的「模型 Provider」区块：默认渠道（继承 ~/.claude/settings.json
 * 的套餐）并发满载后，新会话按序溢出到这里配置的 API provider。
 * 数据源全在 Rust（~/.claude/cchive-providers.json），注入走 cc 的
 * --settings 片段（Rust 侧生成，token 不落前端存储）。
 */
import { useEffect, useState } from "react";
import { call } from "@/lib/ipc";
import { Row, Section } from "@/components/SettingsDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronDown, ChevronRight, Plus, Trash2 } from "lucide-react";

interface Provider {
	name: string;
	baseUrl: string;
	token: string;
	model: string;
	opusModel: string;
	sonnetModel: string;
	haikuModel: string;
	subagentModel: string;
	maxConcurrent: number;
}

interface ProvsCfg {
	defaultMax: number;
	providers: Provider[];
}

/** 新增条目的骨架（模型映射预填 DeepSeek 统一 deepseek-flash[1m]，与 Rust 默认一致） */
function blank(): Provider {
	return {
		name: "",
		baseUrl: "https://api.deepseek.com/anthropic",
		token: "",
		model: "deepseek-flash[1m]",
		opusModel: "deepseek-flash[1m]",
		sonnetModel: "deepseek-flash[1m]",
		haikuModel: "deepseek-flash[1m]",
		subagentModel: "deepseek-flash[1m]",
		maxConcurrent: 50,
	};
}

export function ProviderSettingsSection({ onToast }: { onToast: (t: string) => void }) {
	const [cfg, setCfg] = useState<ProvsCfg>({ defaultMax: 3, providers: [] });
	// defaultMax 以 string 暂存：允许清空重输，onBlur 才提交（空/非法回落已存值）
	const [maxDraft, setMaxDraft] = useState("");
	const [advanced, setAdvanced] = useState<number | null>(null);

	useEffect(() => {
		call<ProvsCfg>("providers_get").then(setCfg).catch(() => {});
	}, []);
	useEffect(() => {
		setMaxDraft(String(cfg.defaultMax));
	}, [cfg.defaultMax]);

	const save = (next: ProvsCfg) => {
		setCfg(next);
		call<ProvsCfg>("providers_set", { defaultMax: next.defaultMax, providers: next.providers })
			.then(setCfg)
			.catch((err) => onToast(`Provider 保存失败：${String(err)}`));
	};
	const patch = (i: number, f: Partial<Provider>) =>
		save({ ...cfg, providers: cfg.providers.map((p, j) => (j === i ? { ...p, ...f } : p)) });
	const commitMax = () => {
		const n = parseInt(maxDraft, 10);
		if (Number.isNaN(n)) {
			setMaxDraft(String(cfg.defaultMax));
			return;
		}
		const v = Math.max(1, n);
		setMaxDraft(String(v));
		if (v !== cfg.defaultMax) save({ ...cfg, defaultMax: v });
	};

	return (
		<Section label="模型 Provider">
			<Row
				title="默认渠道并发上限"
				desc="继承 settings.json 的套餐渠道允许的同时会话数，满载后新会话溢出到下方 API provider"
			>
				<Input
					type="number"
					min={1}
					value={maxDraft}
					className="w-20"
					onChange={(e) => setMaxDraft(e.target.value)}
					onBlur={commitMax}
				/>
			</Row>
			{cfg.providers.map((p, i) => (
				<div key={i} className="rounded-lg border border-border/70 p-3 space-y-2.5">
					<div className="flex items-center gap-2">
						<Input
							value={p.name}
							placeholder="名称（如 DeepSeek）"
							className="h-8 flex-1"
							onChange={(e) => patch(i, { name: e.target.value })}
						/>
						<Button variant="ghost" size="icon" className="size-8 shrink-0" onClick={() => save({ ...cfg, providers: cfg.providers.filter((_, j) => j !== i) })}>
							<Trash2 className="size-4 text-muted-foreground" />
						</Button>
					</div>
					<Input
						value={p.baseUrl}
						placeholder="Anthropic 兼容端点"
						className="h-8 font-mono text-[12px]"
						onChange={(e) => patch(i, { baseUrl: e.target.value })}
					/>
					<Input
						type="password"
						value={p.token}
						placeholder="API Key（ANTHROPIC_AUTH_TOKEN）"
						className="h-8 font-mono text-[12px]"
						onChange={(e) => patch(i, { token: e.target.value })}
					/>
					<div className="flex items-center gap-2">
						<span className="shrink-0 text-xs text-muted-foreground">并发上限</span>
						<Input
							type="number"
							min={1}
							value={p.maxConcurrent}
							className="h-8 w-20"
							onChange={(e) => patch(i, { maxConcurrent: Math.max(1, Number(e.target.value) || 1) })}
						/>
						<Button
							variant="ghost"
							size="sm"
							className="ml-auto h-7 px-2 text-xs text-muted-foreground"
							onClick={() => setAdvanced(advanced === i ? null : i)}
						>
							{advanced === i ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
							模型映射
						</Button>
					</div>
					{advanced === i && (
						<div className="space-y-1.5 rounded-md bg-muted/50 p-2.5">
							{(
								[
									["主力（ANTHROPIC_MODEL）", "model"],
									["Opus 映射", "opusModel"],
									["Sonnet 映射", "sonnetModel"],
									["Haiku 映射", "haikuModel"],
									["子代理（Subagent）", "subagentModel"],
								] as const
							).map(([label, field]) => (
								<label key={field} className="flex items-center gap-2 text-xs text-muted-foreground">
									<span className="w-32 shrink-0 truncate">{label}</span>
									<Input
										value={p[field]}
										className="h-7 flex-1 font-mono text-[11px]"
										onChange={(e) => patch(i, { [field]: e.target.value })}
									/>
								</label>
							))}
							<p className="text-[11px] text-muted-foreground/70">留空＝不注入，交给端点自动映射</p>
						</div>
					)}
				</div>
			))}
			<Button variant="outline" size="sm" className="w-full" onClick={() => save({ ...cfg, providers: [...cfg.providers, blank()] })}>
				<Plus className="size-4" /> 添加 provider
			</Button>
		</Section>
	);
}
