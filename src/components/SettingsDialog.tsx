import { useEffect, useState } from "react";
import { ChevronLeft, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { AppUpdateSection } from "@/components/AppUpdateSection";
import { NewProjSettingsSection } from "@/components/NewProjSettingsSection";
import { McpInstallSection } from "@/components/McpInstallSection";
import { TermSettingsSection } from "@/components/TermSettingsSection";
import { ProviderSettingsSection } from "@/components/ProviderSettingsSection";
import { RemoteSetup } from "@/components/RemoteSetup";
import { SettingsHome, settingsGroups } from "@/components/SettingsHome";
import { call, ipcMode, ipcRuntime, remoteConn } from "@/lib/ipc";
import { isMacDesktop, modPrefix } from "@/lib/platform";
import { setLinkSound } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { prefToolSummary, setPrefToolSummary } from "@/lib/prefs";
import { hasNewVersion, onUpdate } from "@/lib/updater";
import { mobileUpdateInfo, onMobileUpdate } from "@/lib/updaterMobile";
import { getStoredLocale, setUILang, tCurrent, useT } from "@/i18n";

interface SettingsDialogProps {
	sendMode: "send" | "newline";
	onSendMode: (m: "send" | "newline") => void;
	onToast: (t: string) => void;
}

export function Row({
	title,
	desc,
	onClick,
	children,
}: {
	title: string;
	desc?: string;
	onClick?: () => void;
	children?: React.ReactNode;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={cn(
				"flex items-center justify-between gap-4 py-2 text-left",
				onClick ? "cursor-pointer" : "cursor-default",
			)}
		>
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="text-[13.5px]">{title}</span>
				{desc && <span className="text-[11px] leading-relaxed text-muted-foreground">{desc}</span>}
			</div>
			{children}
		</button>
	);
}

export function Section({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex flex-col gap-0.5">
			<h3 className="text-[11px] font-medium text-muted-foreground">{label}</h3>
			{children}
		</div>
	);
}

/**
 * 设置弹窗（collector 同款单壳两级视图，2026-10-14：目录 → 分组页）。
 * 开关直接读写 ~/.claude/settings.json 或 localStorage（Rust 侧只动 cchive 自己
 * 的条目），状态以文件为真值，每次打开重查。
 */
export function SettingsDialog({ sendMode, onSendMode, onToast }: SettingsDialogProps) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	// 两级视图：null＝目录态；组 id＝分组页（关闭弹窗复位回目录）
	const [group, setGroup] = useState<string | null>(null);
	const [hookOn, setHookOn] = useState(false);
	const [autoPlan, setAutoPlan] = useState(false);
	const [autoTools, setAutoTools] = useState(true);
	const [hideDock, setHideDock] = useState(false);
	// 开机自启（桌面专属；真值在 Rust 侧 LaunchAgent＋偏好文件，打开弹窗重查）
	const [autostartOn, setAutostartOn] = useState(false);
	const [toolSummary, setToolSummary] = useState(prefToolSummary);
	// 远程访问（桌面端开关／信息）；远程客户端模式下的「修改连接」弹窗
	const [remoteInfo, setRemoteInfo] = useState<{
		enabled: boolean;
		token: string;
		port: number;
		ssePort?: number;
		lanIp: string;
	} | null>(null);
	// 配对二维码（扫码＝主渠道）：cchive://pair deep link，手机系统相机扫码
	// 唤起 app 自动配对——地址/端口/token 全量编码，无需任何手动输入
	const [pairQr, setPairQr] = useState<string | null>(null);
	useEffect(() => {
		if (ipcRuntime() !== "desktop" || !remoteInfo?.enabled || !remoteInfo.lanIp || !remoteInfo.token) {
			setPairQr(null);
			return;
		}
		let alive = true;
		import("qrcode").then(({ default: QRCode }) => {
			const link = `cchive://pair?h=${remoteInfo.lanIp}&p=${remoteInfo.port || 17883}&s=${remoteInfo.ssePort || (remoteInfo.port || 17883) + 1}&t=${remoteInfo.token}`;
			QRCode.toDataURL(link, { margin: 1, width: 240 }).then((url) => {
				if (alive) setPairQr(url);
			}).catch(() => {});
		}).catch(() => {});
		return () => {
			alive = false;
		};
	}, [remoteInfo]);
	const [showConnSetup, setShowConnSetup] = useState(false);
	const isRemote = ipcMode() === "remote";
	const desktop = ipcRuntime() === "desktop";
	const groups = settingsGroups({ desktop, isRemote }).filter((g) => g.show());
	// 断连提示音选择的本地重渲泵（读 localStorage 不触发渲染，选择后 bump）
	const [linkSoundRev, setLinkSoundRev] = useState(0);
	void linkSoundRev;
	// cc 版本：{ current, latest, upToDate }；打开弹窗自动查一次
	const [ccInfo, setCcInfo] = useState<{ current: string; latest: string; upToDate: boolean } | null>(null);
	const [ccChecking, setCcChecking] = useState(false);
	const [ccUpdating, setCcUpdating] = useState(false);
	// 更新提示（目录横幅＋设置图标红点）：桌面 Rust updater ∪ Android 自制链路
	const [updHint, setUpdHint] = useState(false);
	const [mUpdVer, setMUpdVer] = useState<string | null>(() => mobileUpdateInfo()?.version ?? null);
	useEffect(() => onUpdate((s) => setUpdHint(hasNewVersion(s))), []);
	useEffect(() => {
		if (ipcRuntime() !== "mobile") return;
		return onMobileUpdate((u) => setMUpdVer(u?.version ?? null));
	}, []);

	const checkCc = async () => {
		if (ccChecking) return;
		setCcChecking(true);
		try {
			setCcInfo(await call("cc_check_update"));
		} catch (e) {
			onToast(tCurrent("settings.toast.checkFail", { err: String(e) }));
		} finally {
			setCcChecking(false);
		}
	};

	useEffect(() => {
		if (open) {
			call<boolean>("hook_installed").then(setHookOn).catch(() => {});
			if (desktop) {
				call<typeof remoteInfo>("remote_access_status").then(setRemoteInfo).catch(() => {});
				call<boolean>("autostart_status").then(setAutostartOn).catch(() => {});
			}
			if (!ccInfo && !isRemote) checkCc();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open]);

	const doUpdate = async () => {
		if (ccUpdating) return;
		setCcUpdating(true);
		try {
			const out = await call<string>("cc_update");
			onToast(out.split("\n").pop()?.trim() || tCurrent("settings.toast.updated"));
			await checkCc(); // 重新查，确认新版本号
		} catch (e) {
			onToast(tCurrent("settings.toast.updateFail", { err: String(e) }));
		} finally {
			setCcUpdating(false);
		}
	};

	// 挂载即把本地偏好同步进 Rust 侧开关（Rust 重启后默认关，localStorage 为真值）
	useEffect(() => {
		const saved = localStorage.getItem("cchive-auto-exit-plan") === "1";
		setAutoPlan(saved);
		call("set_auto_exit_plan", { enabled: saved }).catch(() => {});
		// 全自动放行默认开：localStorage 显式存 "0" 才关
		const savedTools = localStorage.getItem("cchive-auto-tools") !== "0";
		setAutoTools(savedTools);
		call("set_auto_tools", { enabled: savedTools }).catch(() => {});
		const dock = localStorage.getItem("cchive-hide-dock") === "1";
		setHideDock(dock);
		call("set_dock_hidden", { hidden: dock }).catch(() => {});
	}, []);

	const toggleAutoTools = async () => {
		const next = !autoTools;
		localStorage.setItem("cchive-auto-tools", next ? "1" : "0");
		setAutoTools(next);
		await call("set_auto_tools", { enabled: next }).catch((e) => {
			onToast(tCurrent("settings.toast.setFail", { err: String(e) }));
		});
	};

	const toggleAutoPlan = async () => {
		const next = !autoPlan;
		localStorage.setItem("cchive-auto-exit-plan", next ? "1" : "0");
		setAutoPlan(next);
		await call("set_auto_exit_plan", { enabled: next }).catch((e) => {
			onToast(tCurrent("settings.toast.setFail", { err: String(e) }));
		});
	};

	const toggleHideDock = async () => {
		const next = !hideDock;
		localStorage.setItem("cchive-hide-dock", next ? "1" : "0");
		setHideDock(next);
		await call("set_dock_hidden", { hidden: next }).catch((e) => {
			onToast(tCurrent("settings.toast.setFail", { err: String(e) }));
		});
	};

	const toggleAutostart = async () => {
		const next = !autostartOn;
		try {
			await call("set_autostart", { enabled: next });
			setAutostartOn(next);
		} catch (e) {
			onToast(tCurrent("settings.toast.setFail", { err: String(e) }));
		}
	};

	const toggleRemote = async (reset = false) => {
		try {
			const r = await call<typeof remoteInfo>("remote_access_set", {
				enabled: reset ? true : !remoteInfo?.enabled,
				reset,
			});
			setRemoteInfo(r ?? null);
			onToast(
				reset
					? tCurrent("settings.toast.remoteReset")
					: r?.enabled
						? tCurrent("settings.toast.remoteOn")
						: tCurrent("settings.toast.remoteOff"),
			);
		} catch (e) {
			onToast(tCurrent("settings.toast.setFail", { err: String(e) }));
		}
	};
	const copyText = async (t: string) => {
		try {
			await navigator.clipboard.writeText(t);
			onToast(tCurrent("common.copied"));
		} catch {
			onToast(tCurrent("common.copyFail"));
		}
	};

	const toggleHook = async () => {
		const next = !hookOn;
		try {
			await call("hook_set", { install: next });
			setHookOn(next);
			onToast(next ? tCurrent("settings.toast.hookOn") : tCurrent("settings.toast.hookOff"));
		} catch (e) {
			onToast(tCurrent("settings.toast.hookFail", { err: String(e) }));
		}
	};

	const linkCls = "text-left text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground";
	// 目录横幅版本：桌面取 Rust updater 的 latest，Android 取自制链路版本
	const updVer = desktop ? (updHint ? "" : null) : mUpdVer;

	return (
		<Dialog
			open={open}
			onOpenChange={(o) => {
				setOpen(o);
				if (!o) setGroup(null); // 关闭复位回目录态
			}}
		>
			<DialogTrigger
				render={(props) => (
					<Button {...props} variant="ghost" size="icon-sm" title={t("common.settings")}>
						<span className="relative flex">
							<Settings className="size-4" />
							{(updHint || mUpdVer) && (
								<span className="absolute -right-1 -top-1 size-1.5 rounded-full bg-red-500" />
							)}
						</span>
					</Button>
				)}
			/>
			<DialogContent title={group ? (t(groups.find((g) => g.id === group)?.label ?? "common.settings")) : t("common.settings")}>
				{group === null ? (
					/* 目录态：更新横幅（拒绝自动弹窗后的常驻提醒）＋分组列表 */
					<div className="flex min-h-0 flex-1 flex-col px-5 pb-5">
						<SettingsHome
							groups={groups}
							onGoGroup={setGroup}
							upd={updVer}
							onViewUpdate={() => setGroup("upd")}
						/>
					</div>
				) : (
					/* 分组态：返回头＋该组设置项 */
					<div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pb-5">
						<button
							type="button"
							onClick={() => setGroup(null)}
							className="-ml-1 flex items-center gap-1 self-start text-xs text-muted-foreground transition-colors hover:text-foreground"
						>
							<ChevronLeft className="size-3.5" />
							{t("common.backSettings")}
						</button>
						{group === "lang" && (
							<Section label={t("settings.lang.title")}>
								<div className="flex w-fit gap-1 rounded-full border border-border bg-muted/50 p-1">
									{(
										[
											["sys", "settings.lang.followSystem"],
											["zh", "settings.lang.zh"],
											["en", "settings.lang.en"],
										] as const
									).map(([id, key]) => {
										// 选中态＝本机总线显式偏好；「跟随系统」＝总线为空
										const stored = getStoredLocale();
										const on = id === "sys" ? stored === null : stored === id;
										return (
											<button
												key={id}
												type="button"
												className={cn(
													"rounded-full px-3 py-1 text-[12px] font-medium transition-colors",
													on
														? "bg-background text-foreground shadow-sm"
														: "text-muted-foreground hover:text-foreground",
												)}
												onClick={() => setUILang(id === "sys" ? null : id)}
											>
												{t(key)}
											</button>
										);
									})}
								</div>
							</Section>
						)}
						{group === "input" && (
							<Section label={t("settings.group.input")}>
								<div className="flex w-fit gap-1 rounded-full border border-border bg-muted/50 p-1">
									{(
										[
											["send", "settings.input.enterSend"],
											["newline", "settings.input.enterNewline"],
										] as const
									).map(([m, key]) => (
										<button
											key={m}
											type="button"
											className={cn(
												"rounded-full px-3 py-1 text-[12px] font-medium transition-colors",
												sendMode === m
													? "bg-background text-foreground shadow-sm"
													: "text-muted-foreground hover:text-foreground",
											)}
											onClick={() => onSendMode(m)}
										>
											{t(key)}
										</button>
									))}
								</div>
								<span className="text-[11px] text-muted-foreground">
									{sendMode === "send"
										? t("settings.input.hintSend")
										: t("settings.input.hintNewline", { mod: modPrefix })}
								</span>
							</Section>
						)}
						{group === "look" && (
							<Section label={t("settings.group.look")}>
								<Row
									title={t("settings.look.toolSummary")}
									desc={t("settings.look.toolSummaryDesc")}
									onClick={() => {
										setPrefToolSummary(!toolSummary);
										setToolSummary(!toolSummary);
									}}
								>
									<Switch
										checked={toolSummary}
										onCheckedChange={() => {
											setPrefToolSummary(!toolSummary);
											setToolSummary(!toolSummary);
										}}
									/>
								</Row>
							</Section>
						)}
						{group === "win" && (
							<Section label={t("settings.group.win")}>
								<Row
									title={t("settings.win.autostart")}
									desc={t("settings.win.autostartDesc")}
									onClick={toggleAutostart}
								>
									<Switch checked={autostartOn} onCheckedChange={() => toggleAutostart()} />
								</Row>
								{/* Dock 是 macOS 概念（Windows 空壳命令，不渲染入口） */}
								{isMacDesktop && (
									<Row
										title={t("settings.win.hideDock")}
										desc={t("settings.win.hideDockDesc")}
										onClick={toggleHideDock}
									>
										<Switch checked={hideDock} onCheckedChange={() => toggleHideDock()} />
									</Row>
								)}
							</Section>
						)}
						{group === "term" && <TermSettingsSection onToast={onToast} />}
						{group === "prov" && <ProviderSettingsSection onToast={onToast} />}
						{group === "newproj" && <NewProjSettingsSection onToast={onToast} />}
						{group === "behavior" && (
							<Section label={t("settings.group.behavior")}>
								<Row
									title={t("settings.behavior.autoTools")}
									desc={t("settings.behavior.autoToolsDesc")}
									onClick={toggleAutoTools}
								>
									<Switch checked={autoTools} onCheckedChange={() => toggleAutoTools()} />
								</Row>
								<Row
									title={t("settings.behavior.autoPlan")}
									desc={t("settings.behavior.autoPlanDesc")}
									onClick={toggleAutoPlan}
								>
									<Switch checked={autoPlan} onCheckedChange={() => toggleAutoPlan()} />
								</Row>
							</Section>
						)}
						{group === "remote" && (
							<Section label={t("settings.remote.sectionTitle")}>
								{remoteInfo?.enabled ? (
									<div className="flex flex-col gap-1 py-1 text-xs text-muted-foreground">
										{pairQr && (
											<div className="flex flex-col items-center gap-1 py-2">
												<img src={pairQr} alt={t("settings.remote.pairQrAlt")} className="size-40 rounded-md border border-border bg-white p-1.5" />
												<span className="text-[11px] leading-relaxed">
													{t("settings.remote.pairQrHint")}
												</span>
											</div>
										)}
										<div className="flex items-center gap-1.5">
											<span>
												{remoteInfo.lanIp || t("settings.remote.noLanIp")}:{remoteInfo.port || "…"}
											</span>
											<button type="button" className={linkCls} onClick={() => copyText(`${remoteInfo.lanIp}:${remoteInfo.port}`)}>
												{t("settings.remote.copyAddr")}
											</button>
										</div>
										<div className="flex items-center gap-1.5">
											<span className="truncate font-mono text-[10px]">
												{remoteInfo.token.slice(0, 8)}…{remoteInfo.token.slice(-4)}
											</span>
											<button type="button" className={linkCls} onClick={() => copyText(remoteInfo.token)}>
												{t("settings.remote.copyToken")}
											</button>
										</div>
										<span className="text-[11px] leading-relaxed">
											{t("settings.remote.hint")}
										</span>
									</div>
								) : (
									<span className="py-1 text-xs text-muted-foreground">{t("settings.remote.off")}</span>
								)}
								<Row
									title={t("settings.remote.allow")}
									desc={t("settings.remote.allowDesc")}
									onClick={() => toggleRemote(false)}
								>
									<Switch
										checked={!!remoteInfo?.enabled}
										onCheckedChange={() => toggleRemote(false)}
									/>
								</Row>
								{remoteInfo?.enabled && (
									<Row title={t("settings.remote.resetToken")} desc={t("settings.remote.resetTokenDesc")}>
										<Button variant="outline" size="sm" onClick={() => toggleRemote(true)}>
											{t("settings.remote.reset")}
										</Button>
									</Row>
								)}
							</Section>
						)}
						{group === "cc" && (
							<Section label="Claude Code">
								<div className="flex items-center justify-between gap-4 py-2 text-xs text-muted-foreground">
									{ccChecking && !ccInfo ? (
										<span>{t("settings.cc.checking")}</span>
									) : ccInfo ? (
										<>
											<span>
												{t("settings.cc.current", { v: ccInfo.current })}
												{ccInfo.upToDate
													? t("settings.cc.upToDate")
													: t("settings.cc.latest", { v: ccInfo.latest })}
											</span>
											{!ccInfo.upToDate && (
												<Button variant="outline" size="sm" disabled={ccUpdating} onClick={doUpdate}>
													{ccUpdating ? t("settings.cc.updating") : t("settings.cc.update")}
												</Button>
											)}
										</>
									) : (
										<button type="button" className={linkCls} onClick={checkCc}>
											{t("settings.cc.checkUpdate")}
										</button>
									)}
								</div>
							</Section>
						)}
						{group === "mcp" && (
							<Section label={t("settings.group.mcp")}>
								<McpInstallSection onToast={onToast} />
							</Section>
						)}
						{group === "upd" && <AppUpdateSection onToast={onToast} />}
						{group === "conn" && (
							<Section label={t("settings.group.conn")}>
								<div className="flex flex-col gap-1 py-1 text-xs text-muted-foreground">
									<span className="truncate">
										{t("settings.conn.connected", {
											host: remoteConn()?.host,
											port: remoteConn()?.port,
										})}
									</span>
								</div>
								<Row
									title={t("settings.conn.changeTitle")}
									desc={t("settings.conn.changeDesc")}
									onClick={() => setShowConnSetup(true)}
								>
									<Button variant="outline" size="sm" onClick={() => setShowConnSetup(true)}>
										{t("settings.conn.change")}
									</Button>
								</Row>
							</Section>
						)}
						{group === "activity" && (
							<Section label={t("settings.group.activity")}>
								<Row
									title={t("settings.activity.live")}
									desc={t("settings.activity.liveDesc")}
									onClick={toggleHook}
								>
									<Switch checked={hookOn} onCheckedChange={() => toggleHook()} />
								</Row>
							</Section>
						)}
						{/* 【归档 2026-10-14】断连提示音设置区随原生看护一并暂停（Kotlin
						    侧 LINK_WATCH=false）；代码留档，恢复时把条件改为真并归入分组 */}
						{false && ipcRuntime() === "mobile" && group === "sound" && (
							<Section label="断连提示音">
								<div className="flex flex-wrap items-center gap-1.5 py-2">
									{(
										[
											["soft", "柔和"],
											["alert", "急促"],
											["chime", "铃音"],
											["low", "低沉"],
											["off", "关闭"],
										] as const
									).map(([id, label]) => {
										const cur = localStorage.getItem("cchive-link-sound") ?? "soft";
										const on = cur === id;
										return (
											<button
												key={id}
												type="button"
												className={
													"rounded-full border px-3 py-1 text-[11.5px] transition-colors " +
													(on
														? "border-primary bg-primary/10 text-primary"
														: "border-border text-muted-foreground hover:text-foreground")
												}
												onClick={() => {
													setLinkSound(id);
													setLinkSoundRev((r) => r + 1);
												}}
											>
												{label}
											</button>
										);
									})}
								</div>
							</Section>
						)}
					</div>
				)}
			</DialogContent>
			<RemoteSetup open={showConnSetup} onClose={() => setShowConnSetup(false)} />
		</Dialog>
	);
}
