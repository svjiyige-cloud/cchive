import {
	ChevronsRight,
	CircleStop,
	Pencil,
	RefreshCw,
	ArrowUp,
	Paperclip,
	Sparkles,
	X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import ComposerSelectors from "@/components/ComposerSelectors";
import ComposerAttachments from "@/components/ComposerAttachments";
import { imageFilesFromClipboard, readImageFile } from "@/lib/imageAttach";
import { Button } from "@/components/ui/button";
import { Popover } from "@base-ui/react/popover";
import "./composer.css";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { call, ipcRuntime } from "@/lib/ipc";
import { useT } from "@/i18n";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";
import type { ActiveView, ImageAttach, OrphanStatus, ProcStatus, QueueItem, SendMode } from "@/lib/types";
import { SLASH_COMMANDS, type SkillItem, type SlashEntry } from "@/lib/slashCommands";

interface ChatComposerProps {
	view: ActiveView;
	generating: boolean;
	/** jsonl 活跃（外部终端的 cc 正在写入该会话） */
	active: boolean;
	/** app 重启前拉起的进程还在跑（凭注册表找回） */
	orphan?: OrphanStatus | null;
	status: ProcStatus | null;
	/** 本会话最近一条 assistant 消息的实际模型 id（ChatView 从 messages 倒序
	 *  取出，透传 ComposerSelectors 的渠道徽章——默认渠道不再硬编码 GLM，
	 *  2026-11-21 collector_22e26ebf「显示的必须和实际的保持一致」） */
	lastModel?: string | null;
	/** 待发队列（生成中直插 stdin 失败/进程退出后的遗留，下次发送自动合并；
	 *  条目可带粘贴图） */
	queue?: QueueItem[];
	onQueueRemove?: (i: number) => void;
	/** 一键插入全部待发消息（合并成一条，唤醒进程发送） */
	onQueueSendAll?: () => void;
	sendMode: SendMode;
	/** 在线设备（新会话目标设备选择条；ChatView 透传 App 的 onlineDevices） */
	devices?: { id: string; name: string }[];
	/** 新会话目标设备写回（App.setView：null＝本机） */
	onDeviceChange?: (device: string | null) => void;
	onExecutionChange?: (v: ActiveView["execution"]) => void;
	/** 编辑态目标（最后一条 user 消息）；null = 普通输入。编辑入口在消息流里，状态提升到 ChatView */
	editTarget: { uuid: string; text: string } | null;
	/** 队列召回/发送失败的回填信号（seq 变化触发）：预填原文并聚焦——与编辑
	 *  态无关，不暂存草稿不隐藏消息，纯「把内容送回输入框」；images 可选，
	 *  发送失败回填时把粘贴的附件图一并恢复 */
	recallPrefill?: { seq: number; text: string; images?: ImageAttach[] } | null;
	onEditSubmit: (uuid: string, originalText: string, newText: string) => void;
	onEditCancel: () => void;
	onKillOrphan?: (pid: number) => void;
	/** images＝粘贴附件图（可空：纯文本消息）；text 可为空串（纯图发送） */
	onSend: (text: string, images?: ImageAttach[]) => void;
	onStop: () => void;
}

/** 输入域：编辑重发态、排队浮条、孤儿/外部活跃提示条、自增高 textarea、发送按钮 */
export default function ChatComposer({
	view,
	generating,
	active,
	orphan,
	status,
	lastModel,
	queue,
	onQueueRemove,
	onQueueSendAll,
	sendMode,
	devices,
	onDeviceChange,
	onExecutionChange,
	editTarget,
	recallPrefill,
	onEditSubmit,
	onEditCancel,
	onKillOrphan,
	onSend,
	onStop,
}: ChatComposerProps) {
	const { t } = useT();
	const [input, setInput] = useState("");
	// 粘贴附件图：随下一条消息发送（stdin image block，2026-11-01 实证）。
	// 不进草稿体系（切会话/进编辑即清空）——跨会话残留的图极易误发
	const [attachments, setAttachments] = useState<ImageAttach[]>([]);
	const fileRef = useRef<HTMLInputElement>(null);
	const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		// 编辑重发不支持改图（截断重发是文本语义），编辑态忽略图片粘贴
		if (editTarget) return;
		const files = imageFilesFromClipboard(e);
		if (!files.length) return; // 纯文本粘贴走默认行为
		e.preventDefault();
		await attach(files);
	};
	const attach = async (files: File[]) => {
		const imgs = (await Promise.all(files.map(readImageFile))).filter(
			(v): v is ImageAttach => !!v,
		);
		// 全部读失败/超限（巨图）时不动剪贴板行为——没缩略图即是可见反馈
		if (imgs.length && prevKeyRef.current === view.key && !editRef.current) setAttachments((a) => [...a, ...imgs]);
	};
	// 窄屏（手机）提示条短文案：胶囊文案长了折行难看，且 Esc／快捷键是桌面概念
	const narrow = useIsNarrow();
	const draftRef = useRef(""); // 进入编辑时暂存原草稿，Esc 无损恢复
	const inputRef = useRef<HTMLTextAreaElement>(null);
	// WebKit(WKWebView/Safari)里 IME 组合结束的那次 keydown 在 compositionend 之后才派发，
	// isComposing 已是 false 且 keyCode 为真实键值，拦不住——只能按「与 compositionend
	// 时间戳几乎重合」识别；同一次物理按键的两事件相差几 ms，人手下一次按键远超 100ms
	const imeEndedAt = useRef(0);
	const isImeTailKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) =>
		e.timeStamp - imeEndedAt.current < 100;
	// 读最新 editTarget 供 view.key effect 用（effect 顺序：子组件先于父组件跑，
	// 此时 ChatView 还没来得及清掉旧编辑态，这里能感知到「编辑中切换」）
	const editRef = useRef(editTarget);
	editRef.current = editTarget;

	// ── 斜杠补全（命令＋skill）──
	// 内置命令走静态清单（SLASH_COMMANDS，弹层「命令」分组排前——此前只列
	// skill，敲命令看不到会误以为不支持；/model 已上移输入框工具栏，
	// 2026-10-25 移出清单）；skill 数据复用
	// project_resources（项目 .claude/skills + 全局 ~/.claude/skills，只读清
	// 单）。选中后仅把输入框里的「/前缀」补全成「/名 」——执行由 cc 侧按
	// slash 消息处理，前端不特殊发送
	const [skills, setSkills] = useState<SkillItem[]>([]);
	const [slash, setSlash] = useState<{ start: number; caret: number; query: string } | null>(null);
	const [sel, setSel] = useState(0);
	const slashList = useRef<HTMLDivElement>(null);
	useEffect(() => {
		slashList.current?.querySelectorAll("button")[sel]?.scrollIntoView({ block: "nearest" });
	}, [sel]);
	useEffect(() => {
		let alive = true;
		call<{ skills: SkillItem[] }>("project_resources", { cwd: view.cwd })
			.then((r) => {
				if (alive) setSkills(r.skills ?? []);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [view.cwd]);
	const matches = useMemo<SlashEntry[]>(() => {
		if (!slash) return [];
		const q = slash.query.toLowerCase();
		// 命令组在前、skill 组在后，前缀匹配口径一致（startsWith）
		const cmds: SlashEntry[] = SLASH_COMMANDS.filter((c) =>
			c.name.toLowerCase().startsWith(q),
		).map((c) => ({ kind: "cmd", name: c.name, desc: c.desc, scope: null }));
		const skls: SlashEntry[] = skills
			.filter((s) => s.name.toLowerCase().startsWith(q))
			.slice(0, 8)
			.map((s) => ({
				kind: "skill",
				name: s.name,
				desc: s.desc ?? "",
				scope: s.scope,
				path: s.path,
			}));
		return [...cmds, ...skls];
	}, [slash, skills]);
	// 光标前的行首「/前缀」即补全目标；匹配不到（含中文组合中）即关弹层
	const detectSlash = (text: string, caret: number) => {
		const m = text.slice(0, caret).match(/(?:^|\n)\/([A-Za-z0-9_-]*)$/);
		if (m) {
			const start = caret - m[1].length - 1; // 「/」所在下标
			setSlash({ start, caret, query: m[1] });
			setSel(0);
		} else {
			setSlash(null);
		}
	};
	const complete = (name: string) => {
		if (!slash) return;
		const next = `${input.slice(0, slash.start)}/${name} ${input.slice(slash.caret)}`;
		const caret = slash.start + name.length + 2;
		setInput(next);
		setSlash(null);
		requestAnimationFrame(() => inputRef.current?.setSelectionRange(caret, caret));
	};

	// 切换/新建会话后光标直接落在输入框（autoFocus 只在挂载时生效，view 不会重挂载）。
	// 触摸设备（hover:none 手机/平板）跳过自动聚焦——程序化 focus 会唤起软键盘，
	// 打开会话就弹键盘挡半屏（2026-10-14 用户反馈）；要打字时自己点输入框。
	// 草稿跟会话走（2026-10-12，原「跨会话共用一份草稿」行为用户否决）：切走时把
	// 当前输入存回旧会话、载入新会话各自的草稿，切回来原样恢复；编辑中切走，
	// 旧会话存回「编辑前暂存的草稿」（draftRef），编辑预填文本作废
	const draftsRef = useRef(new Map<string, string>());
	const prevKeyRef = useRef(view.key);
	useEffect(() => {
		if (prevKeyRef.current !== view.key) {
			setSlash(null);
			const editing = !!editRef.current;
			draftsRef.current.set(prevKeyRef.current, editing ? draftRef.current : input);
			setInput(draftsRef.current.get(view.key) ?? "");
			prevKeyRef.current = view.key;
			draftRef.current = "";
			// 附件不跟草稿跨会话：残留的图换会话极易误发
			setAttachments([]);
		}
		if (window.matchMedia("(hover: hover)").matches) inputRef.current?.focus();
		if (editRef.current) {
			setInput("");
			draftRef.current = "";
			setAttachments([]);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [view.key]);

	// 进入编辑态：预填原文；退出（提交/取消）由外部清 editTarget
	useEffect(() => {
		if (editTarget) {
			draftRef.current = input;
			setInput(editTarget.text);
			setAttachments([]);
			inputRef.current?.focus();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [editTarget]);

	// 队列召回/发送失败回填：把内容送回输入框继续编辑（seq 保证同文本重触发
	// 也命中；编辑态在跑时不抢——撤回/失败的消息不在编辑目标里，无冲突）。
	// 输入框已有新内容时拼在后面——失败是异步回来的，用户可能已开始重打，
	// 直接覆盖会二次丢字。带 images（发送失败回填）时附件一并恢复
	useEffect(() => {
		if (recallPrefill && !editTarget) {
			setInput((cur) => (cur ? `${cur}\n${recallPrefill.text}` : recallPrefill.text));
			if (recallPrefill.images) setAttachments(recallPrefill.images);
			inputRef.current?.focus();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [recallPrefill?.seq]);

	// 高度自增优先交给 CSS field-sizing（见 textarea className）：JS 方案须先重置 auto 再量
	// scrollHeight，多行态下每敲一个字都塌缩-恢复一次，Virtuoso 的 ResizeObserver 会看到
	// viewport 高度先增后减（VIEWPORT_HEIGHT_DECREASING）而逐键强制滚底——表现为上方记录抖动。
	// 这里只做旧 WebView（不支持 field-sizing 的 Android 等）的 JS 兜底
	useEffect(() => {
		const el = inputRef.current;
		if (!el || CSS.supports("field-sizing", "content")) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight}px`;
	}, [input]);

	const cancelEdit = () => {
		setInput(draftRef.current);
		onEditCancel();
	};

	const submit = () => {
		if (view.device && attachments.length) return;
		setSlash(null);
		const t = input.trim();
		// 纯图可发（text 空串）；编辑态无附件（粘贴已被忽略）
		if (!t && (!attachments.length || editTarget)) return;
		if (editTarget) {
			// 编辑重发：App 侧负责 stop → 截断 → 重启 resume → 发送
			setInput("");
			onEditSubmit(editTarget.uuid, editTarget.text, t);
			return;
		}
		// 生成中照常上抛——由 App 决定排队还是直发
		setInput("");
		const imgs = attachments.length ? attachments : undefined;
		setAttachments([]);
		onSend(t, imgs);
	};

	/** 孤儿进程或外部会话运行中的留言提示 */
	const noticeCls =
		"flex w-fit min-w-0 items-center gap-2 rounded-full border border-amber-500/40 bg-amber-500/5 px-3 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-400";
	const notice =
		orphan && !status?.running ? (
			<div className={noticeCls}>
				<span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
				{/* 「留言」加粗：文案按 lead/<b>留言</b>/tail 拆段组回，两种语言都不丢粗体 */}
				{narrow ? (
					<>
						{t("composer.orphanNarrowLead")} <b>{t("composer.leaveMsg")}</b>
					</>
				) : (
					<>
						{t("composer.orphanFullLead")} <b>{t("composer.leaveMsg")}</b>
						{t("composer.orphanFullTail")}
					</>
				)}
				<button
					type="button"
					className="shrink-0 font-medium underline underline-offset-2 hover:text-amber-900 dark:hover:text-amber-300"
					onClick={() => onKillOrphan?.(orphan.pid)}
				>
					{narrow ? t("composer.stop") : t("composer.stopBg")}
				</button>
			</div>
		) : !orphan && active && !status?.running ? (
			<div className={noticeCls}>
				<span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
				{narrow ? (
					<>
						{t("composer.activeNarrowLead")} <b>{t("composer.leaveMsg")}</b>
					</>
				) : (
					<>
						{t("composer.activeFullLead")} <b>{t("composer.leaveMsg")}</b>
						{t("composer.activeFullTail")}
					</>
				)}
			</div>
		) : null;

	return (
		<div className="mx-auto max-w-3xl">

			{notice && <div className="mb-2">{notice}</div>}
			{queue && queue.length > 0 && (
				<div className="mb-2 flex flex-col items-start gap-1.5">
					<button
						type="button"
						title={t("composer.sendAllTitle")}
						className="flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/5 px-3 py-1 text-[11px] font-medium text-primary hover:bg-primary/10"
						onClick={() => onQueueSendAll?.()}
					>
						<ChevronsRight className="size-3.5" />
						{t("composer.sendAll", { n: queue.length })}
					</button>
					{queue.map((q, i) => (
						<div
							key={`${i}-${q.text.slice(0, 8)}`}
							className="flex w-fit max-w-full items-center gap-2 rounded-full border border-border bg-muted/60 px-3 py-1.5 text-[11.5px]"
						>
							<span className="shrink-0 text-muted-foreground">{t("composer.queued")}</span>
							<span className="max-w-64 truncate text-foreground/80">
								{q.text || (q.images?.length ? t("composer.imageOnly") : "")}
								{!!q.text && !!q.images?.length && ` +${q.images.length}🖼`}
							</span>
							<button
								type="button"
								title={t("composer.removeQueued")}
								className="shrink-0 text-muted-foreground hover:text-foreground"
								onClick={() => onQueueRemove?.(i)}
							>
								<X className="size-3" />
							</button>
						</div>
					))}
				</div>
			)}
			{editTarget && (
				<div className="mb-1.5 flex items-center gap-2 px-2 text-[11px] text-amber-600 dark:text-amber-400">
					<Pencil className="size-3" />
					{narrow ? (
						<>
							{t("composer.editingNarrow")}
							{generating && <span className="text-amber-600/70">{t("composer.editingInterrupt")}</span>}
						</>
					) : (
						<>
							{t("composer.editing")}
							{generating && (
								<span className="text-amber-600/70">{t("composer.editingInterruptFull")}</span>
							)}
						</>
					)}
				</div>
			)}
			<div className={cn("task-composer", editTarget && "is-editing")}>
				{/* 附件缩略条：输入框正上方，逐张可删（编辑态隐藏） */}
				{!editTarget && (
					<ComposerAttachments
						attachments={attachments}
						onRemove={(i) => setAttachments((arr) => arr.filter((_, j) => j !== i))}
					/>
				)}
				{view.device && attachments.length > 0 && <p role="status" className="px-2 pb-1 text-xs text-amber-600 dark:text-amber-400">{t("app.dispatchNoImage")}</p>}
				<div className="relative min-w-0">
					{/* 斜杠补全弹层（命令＋skill 双分组）：贴输入框上方（WKWebView 指针事件驱动选中，不用 :hover） */}
					{slash && matches.length > 0 && (
						<Popover.Root open onOpenChange={next => { if (!next) setSlash(null); }}>
							<Popover.Portal>
								<Popover.Positioner anchor={inputRef} side="top" align="start" sideOffset={8} collisionPadding={9} className="z-[89]">
									<Popover.Popup aria-label={t("composer.commands")} initialFocus={false} finalFocus={false} className="composer-menu w-[400px]" onMouseDown={e => e.preventDefault()}>
										<div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-1.5 text-[10.5px] text-muted-foreground">
											<Sparkles className="size-3" />
											{t("composer.slashHeader")}
										</div>
										<div ref={slashList} className="min-h-0 max-h-56 overflow-y-auto p-1">
											{matches.map((s, i) => (
												<Fragment key={`${s.kind}:${s.path ?? s.name}`}>
													{/* 组首条目插分组标题（命令组排前） */}
													{(i === 0 || matches[i - 1].kind !== s.kind) && (
														<div className="px-2.5 pb-0.5 pt-1.5 text-[10px] font-medium tracking-wider text-muted-foreground/80">
															{s.kind === "cmd" ? t("composer.slashCmdGroup") : t("composer.slashSkillGroup")}
														</div>
													)}
													<button
														type="button"
														onPointerMove={() => setSel(i)}
														onClick={() => complete(s.name)}
														className={cn(
															"flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] outline-none",
															i === sel && "bg-blue-500/15 text-foreground",
														)}
													>
														<span className="shrink-0 font-mono text-primary/90">/{s.name}</span>
														<span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] text-muted-foreground">
															{s.kind === "cmd"
																? t("composer.slashBuiltin")
																: s.scope === "project"
																	? t("composer.slashProject")
																	: t("composer.slashGlobal")}
														</span>
														<span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
															{/* cmd 的 desc 存 key；skill 的 desc 是清单原文，直显 */}
															{s.kind === "cmd" ? t(s.desc) : s.desc}
														</span>
													</button>
												</Fragment>
											))}
										</div>
									</Popover.Popup>
								</Popover.Positioner>
							</Popover.Portal>
						</Popover.Root>
					)}
					<textarea
						ref={inputRef}
						value={input}
						onChange={(e) => {
							setInput(e.target.value);
							detectSlash(e.target.value, e.target.selectionStart ?? 0);
						}}
						onClick={(e) => detectSlash(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
						autoComplete="off"
						autoCorrect="off"
						autoCapitalize="off"
						spellCheck={false}
						onPaste={onPaste}
						onCompositionEnd={(e) => {
							imeEndedAt.current = e.timeStamp;
						}}
						onKeyDown={(e) => {
							// IME 尾随 keydown（WebKit 派发顺序问题）两种键都要挡：
							// commit 的 Enter 会被当发送、取消组合的 Esc 会误触取消编辑
							if (isImeTailKeyDown(e)) return;
							// 补全弹层开着时：↑↓ 换选、Tab／↵ 补全（截住发送）、Esc 只关弹层
							if (matches.length > 0) {
								if (e.key === "ArrowDown" || e.key === "ArrowUp") {
									e.preventDefault();
									setSel((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
									return;
								}
								if (e.key === "Tab" || e.key === "Enter") {
									e.preventDefault();
									complete(matches[sel].name);
									return;
								}
								if (e.key === "Escape") {
									e.preventDefault();
									setSlash(null);
									return;
								}
							}
							if (e.key === "Escape" && editTarget && !e.nativeEvent.isComposing) {
								e.preventDefault();
								cancelEdit();
								return;
							}
							if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
							// send 模式：⏎ 发送（⇧⏎ 换行走默认）；newline 模式：仅 ⌘/⌃+⏎ 发送，⏎ 换行走默认。
							// 移动端固定 send：软键盘没有可靠 ⇧/⌘ 组合，newline 模式会变成无法发送
							const effMode = ipcRuntime() === "mobile" ? "send" : sendMode;
							const wantSend = effMode === "send" ? !e.shiftKey : e.metaKey || e.ctrlKey;
							if (wantSend) {
								e.preventDefault();
								submit();
							}
						}}
						placeholder={
							editTarget
								? t("composer.phEdit")
								: generating
									? t("composer.phGenerating")
									: !view.sessionId && !view.file
										? t("composer.phNew")
										: t("composer.phSend", { title: view.title.slice(0, 24) })
						}
						rows={1}
						className="block max-h-48 min-h-16 w-full resize-none bg-transparent px-2 pt-1 text-[14px] leading-relaxed outline-none placeholder:text-muted-foreground [field-sizing:content]"
					/>
				</div>
				<div className="composer-tools">
					{!editTarget && !view.device && (
						<>
							<input ref={fileRef} type="file" hidden multiple accept="image/png,image/jpeg,image/webp,image/gif"
								onChange={e => {
									const files = Array.from(e.target.files ?? []);
									e.target.value = "";
									void attach(files.filter(file => file.type.startsWith("image/")));
									inputRef.current?.focus();
								}} />
							<button type="button" className="composer-attach" title={t("composer.attach")}
								aria-label={t("composer.attach")} onClick={() => fileRef.current?.click()}>
								<Paperclip className="size-[17px]" />
							</button>
						</>
					)}
					<ComposerSelectors key={view.key}
						view={view}
						devices={devices}
						onDeviceChange={onDeviceChange}
						onExecutionChange={onExecutionChange}
						activeExecution={status?.execution}
						activeProvider={status?.provider ?? null}
						lastModel={lastModel}
						onProviderSelect={(name) => onSend(`/provider ${name}`)}
					/>
					<div className="composer-action">
						{editTarget ? (
							<Tooltip>
								<TooltipTrigger
									render={(props) => (
										<Button {...props} size="icon-sm" disabled={!input.trim()} onClick={submit}>
											<RefreshCw className="size-4" />
										</Button>
									)}
								/>
								<TooltipContent>{generating ? t("composer.editResendInterrupt") : t("composer.editResend")}</TooltipContent>
							</Tooltip>
						) : generating ? (
							<Tooltip>
								<TooltipTrigger
									render={(props) => (
										<Button {...props} variant="destructive" size="icon-sm" onClick={onStop}>
											<CircleStop className="size-4" />
										</Button>
									)}
								/>
								<TooltipContent>{t("composer.stopBtn")}</TooltipContent>
							</Tooltip>
						) : (
							<Tooltip>
								<TooltipTrigger
									render={(props) => (
										<Button {...props} aria-label={t("composer.send")} className="composer-send" size="icon-sm" disabled={(!input.trim() && !attachments.length) || (!!view.device && !!attachments.length)} onClick={submit}>
											<ArrowUp className="size-[18px]" strokeWidth={2.5} />
										</Button>
									)}
								/>
								<TooltipContent>{t("composer.send")} {sendMode === "send" ? "↵" : "⌘↵"}</TooltipContent>
							</Tooltip>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
