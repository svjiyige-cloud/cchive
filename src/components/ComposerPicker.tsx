import { Popover } from "@base-ui/react/popover";
import { Check, ChevronDown, Plus, Search } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";

export interface PickerItem {
	value: string;
	label: string;
	icon?: ReactNode;
	detail?: string;
}

interface PickerProps {
	label: string;
	value: string;
	items: PickerItem[];
	onPick: (value: string) => void;
	trigger?: ReactNode;
	title?: string;
	kind: "device" | "agent" | "model" | "effort" | "provider";
	empty?: string;
}

// Keep focus in the search field while navigating. Only an explicit pick changes the task.
export function ComposerPicker({ label, value, items, onPick, trigger, title, kind, empty }: PickerProps) {
	const { t } = useT();
	const id = useId();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [cursor, setCursor] = useState<string | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const searchable = kind === "model";
	const selected = items.find(item => item.value === value);
	const term = query.trim();
	const needle = term.toLowerCase();
	const options = items.filter(item => !needle || [item.label, item.value].some(s => s.toLowerCase().includes(needle)));
	if (searchable && /^[a-zA-Z0-9][a-zA-Z0-9._:/+\[\]-]{0,127}$/.test(term) &&
		!items.some(item => item.value.toLowerCase() === needle)) {
		options.push({ value: term, label: term, detail: t("composer.custom"), icon: <Plus className="size-4" /> });
	}
	const index = Math.max(0, options.findIndex(item => item.value === (cursor ?? (term ? null : value))));
	const active = options[index];
	const activeId = active ? id + "-" + index : undefined;
	useEffect(() => {
		if (!open) return;
		const frame = requestAnimationFrame(() => {
			list.current?.children[index]?.scrollIntoView({ block: "nearest" });
		});
		return () => cancelAnimationFrame(frame);
	}, [index, open, term]);

	const pick = (item: PickerItem) => {
		setOpen(false);
		if (item.value !== value) onPick(item.value);
	};
	const current = selected?.label ?? value;
	return (
		<Popover.Root open={open} onOpenChange={next => {
			setOpen(next);
			if (next) {
				setQuery("");
				setCursor(null);
			}
		}}>
			<Popover.Trigger
				className={cn("composer-choice", "choice-" + kind)}
				title={title ?? current}
				aria-label={label + " · " + current}
				onKeyDown={e => {
					if (e.key === "ArrowDown" || e.key === "ArrowUp") {
						e.preventDefault();
						setCursor(null);
						setQuery("");
						setOpen(true);
					}
				}}
			>
				{trigger ?? <>{selected?.icon}<span className="choice-text truncate">{current}</span></>}
				<ChevronDown strokeWidth={2.2} className="choice-chevron size-3 shrink-0 opacity-55" />
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner side="bottom" align="start" collisionPadding={9} sideOffset={14} className="z-[90]">
					<Popover.Popup
						className={cn("composer-menu", searchable ? "w-[270px]" : "w-[226px]")}
						onKeyDown={e => {
							if (e.nativeEvent.isComposing || e.keyCode === 229 || !active) return;
							if (e.key === "ArrowDown" || e.key === "ArrowUp") {
								e.preventDefault();
								const step = e.key === "ArrowDown" ? 1 : -1;
								setCursor(options[(index + step + options.length) % options.length].value);
							} else if (e.key === "Enter" || (!searchable && e.key === " ")) {
								e.preventDefault();
								pick(active);
							}
						}}
					>
						<Popover.Title className={searchable ? "sr-only" : "px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-muted-foreground"}>
							{label}
						</Popover.Title>
						{searchable && (
							<div className="mx-1 mb-1 flex shrink-0 items-center gap-2 border-b border-foreground/10 px-1.5 pb-1.5 pt-1">
								<Search className="size-4 shrink-0 text-muted-foreground" />
								<input role="combobox" aria-controls={id} aria-expanded aria-label={label} aria-autocomplete="list"
									aria-activedescendant={activeId} value={query} placeholder={t("composer.searchModel")}
									spellCheck={false} autoComplete="off" autoCapitalize="none" maxLength={128}
									className="h-6 w-full bg-transparent outline-none placeholder:text-muted-foreground"
									onChange={e => { setQuery(e.target.value); setCursor(null); }} />
							</div>
						)}
						<div ref={list} id={id} role="listbox" aria-label={label} tabIndex={searchable ? -1 : 0}
							aria-activedescendant={searchable ? undefined : activeId}
							className="min-h-0 overflow-y-auto overscroll-contain outline-none">
							{options.map((item, i) => (
								<div role="option" aria-selected={item.value === value} key={item.value}
									id={id + "-" + i} title={item.value || item.label}
									className={cn("composer-option", index === i && "is-active")}
									onPointerMove={e => { if (e.pointerType !== "touch") setCursor(item.value); }}
									onMouseDown={e => e.preventDefault()} onClick={() => pick(item)}>
									{item.icon}
									<span className="truncate">{item.label}</span>
									{item.detail && <span className="truncate text-[11.5px] text-muted-foreground">{item.detail}</span>}
									{item.value === value && <Check strokeWidth={2.5} className="ml-auto size-4 shrink-0 text-blue-600 dark:text-blue-400" />}
								</div>
							))}
							{!active && <div className="px-2.5 py-2 text-xs text-muted-foreground">{empty ?? t("composer.invalidModel")}</div>}
						</div>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}
